import { assert, describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import { cast } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import { FetchHttpClient } from "effect/http";
import { OtlpExporter, OtlpSerialization, OtlpTracer } from "effect/observability";
import { vi } from "vite-plus/test";

import {
  causeErrorTag,
  compactTraceAttributes,
  decodeOtlpTraceRecords,
  errorTag,
  makeLocalFileTracer,
  makeTraceSink,
  type EffectTraceRecord,
  type TraceRecord,
  OtlpHeadersFromString,
  truncateTraceAttributes,
  processServiceInstanceId,
} from "./observability.ts";

describe("processServiceInstanceId", () => {
  it("stays the same for the process unless the operator set one", () => {
    expect(processServiceInstanceId()).toBe(processServiceInstanceId({}));
    expect(processServiceInstanceId({ "service.instance.id": "pod-7" })).toBe("pod-7");
  });
});

describe("errorTag", () => {
  it("reports structural tags without retaining arbitrary values", () => {
    assert.equal(errorTag({ _tag: "AcpRequestError" }), "AcpRequestError");
    assert.equal(errorTag(new TypeError("secret-token-value")), "TypeError");
    assert.equal(errorTag({ _tag: "secret token value" }), "TaggedError");
  });
});

describe("causeErrorTag", () => {
  it("reports the tagged failure value instead of the Cause reason wrapper", () => {
    assert.equal(
      causeErrorTag(Cause.fail({ _tag: "ServerAuthInvalidCredentialError" })),
      "ServerAuthInvalidCredentialError",
    );
  });
});

const TraceRecordLine = Schema.Struct({
  name: Schema.String,
  spanId: Schema.String,
  parentSpanId: Schema.optional(Schema.String),
  attributes: Schema.Record(Schema.String, Schema.Unknown),
  events: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      attributes: Schema.Record(Schema.String, Schema.Unknown),
    }),
  ),
  exit: Schema.optional(
    Schema.Struct({
      _tag: Schema.String,
    }),
  ),
});

const decodeTraceRecordLine = Schema.decodeUnknownSync(Schema.fromJsonString(TraceRecordLine));

const makeRecord = (name: string, suffix = ""): TraceRecord => ({
  type: "effect-span",
  name,
  traceId: `trace-${name}-${suffix}`,
  spanId: `span-${name}-${suffix}`,
  sampled: true,
  kind: "internal",
  startTimeUnixNano: "1",
  endTimeUnixNano: "2",
  durationMs: 1,
  attributes: {
    payload: suffix,
  },
  events: [],
  links: [],
  exit: {
    _tag: "Success",
  },
});

const readTraceRecords = Effect.fn("readTraceRecords")(function* (tracePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return (yield* fileSystem.readFileString(tracePath))
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => decodeTraceRecordLine(line));
});

const layerTest = (tracePath: string) =>
  Layer.mergeAll(
    Layer.effect(
      Tracer.Tracer,
      makeLocalFileTracer({
        filePath: tracePath,
        maxBytes: 1024 * 1024,
        maxFiles: 2,
        batchWindowMs: 10_000,
      }),
    ),
    Logger.layer([Logger.tracerLogger], { mergeWithExisting: false }),
    Layer.succeed(References.MinimumLogLevel, "Info"),
  );

const nodeServicesIt = it.layer(NodeServices.layer);

describe("truncateTraceAttributes", () => {
  it("clamps oversized strings at any depth without mutating the input", () => {
    const stack = "s".repeat(2_000);
    const attributes = {
      "db.query.text": "q".repeat(2_000),
      short: "ok",
      error: { name: "Error", stack, nested: ["a".repeat(2_000)] },
    };
    const truncated = truncateTraceAttributes(attributes);

    assert.equal((truncated["db.query.text"] as string).length, 200 + "…[truncated]".length);
    assert.equal(truncated["short"], "ok");
    const error = truncated["error"] as { stack: string; nested: Array<string> };
    assert.equal(error.stack.length, 500 + "…[truncated]".length);
    assert.equal(error.nested[0]?.length, 500 + "…[truncated]".length);
    assert.equal(attributes.error.stack, stack);
  });

  it.each([
    ["a pair straddling the limit", "q".repeat(199)],
    ["a pair ending at the limit", `${"q".repeat(198)}😀`],
  ])("never splits a surrogate pair with %s", (_, head) => {
    const nestedHead = `${"n".repeat(300)}${head}`;
    const truncated = truncateTraceAttributes({
      "db.query.text": `${head}😀${"x".repeat(1_000)}`,
      error: { stack: `${nestedHead}😀${"x".repeat(1_000)}` },
    });

    const query = truncated["db.query.text"] as string;
    const stack = (truncated["error"] as { stack: string }).stack;
    assert.equal(query, `${head}…[truncated]`);
    assert.equal(stack, `${nestedHead}…[truncated]`);
    assert.isTrue(query.isWellFormed());
    assert.isTrue(stack.isWellFormed());
  });
});

describe("observability", () => {
  it.effect("samples only fast successful routine spans in the local file", () =>
    Effect.gen(function* () {
      const names: Array<string> = [];
      const delegates: Array<Tracer.Span> = [];
      const tracer = yield* makeLocalFileTracer({
        filePath: "unused",
        maxBytes: 1024,
        maxFiles: 1,
        batchWindowMs: 1000,
        sampleRoutineSpans: true,
        sink: {
          filePath: "unused",
          push: (r) => names.push(r.name),
          flush: Effect.void,
          flushSync: () => {},
          close: () => Effect.void,
        },
        delegate: Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            span._spanId = "1".repeat(14) + (options.name === "sample" ? "00" : "01");
            delegates.push(span);
            return span;
          },
        }),
      });
      for (const name of ["fast", "routine", "sample", "slow", "failed", "logged", "other"]) {
        const span = yield* Effect.makeSpan(name).pipe(
          Effect.provideService(Tracer.Tracer, tracer),
        );
        if (name === "routine") span.attribute("t3.trace.routine", true);
        else if (name !== "other") span.attribute("db.system.name", "sqlite");
        if (name === "logged") span.event("diagnostic", span.status.startTime);
        span.end(
          span.status.startTime + (name === "slow" ? 10_000_000n : 9_999_999n),
          name === "failed" ? Exit.fail("busy") : Exit.void,
        );
      }
      assert.deepEqual(names, ["sample", "slow", "failed", "logged", "other"]);
      assert.deepEqual(
        delegates.map((span) => span.status._tag),
        Array(7).fill("Ended"),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "preserves successful results without retaining them in sampled or unsampled spans",
    () =>
      Effect.gen(function* () {
        for (const sampled of [true, false]) {
          const delegates: Array<Tracer.Span> = [];
          const records: Array<EffectTraceRecord> = [];
          const tracer = yield* makeLocalFileTracer({
            filePath: "unused",
            maxBytes: 1024,
            maxFiles: 1,
            batchWindowMs: 10_000,
            sink: {
              filePath: "unused",
              push: (record) => {
                if (record.type === "effect-span") records.push(record);
              },
              flush: Effect.void,
              flushSync: () => {},
              close: () => Effect.void,
            },
            delegate: Tracer.make({
              span: (options) => {
                const span = new Tracer.NativeSpan({ ...options, sampled });
                delegates.push(span);
                return span;
              },
            }),
          });
          const payload = { turnItems: [{ output: [{ text: "synthetic-result" }] }] };
          let span: Tracer.Span | undefined;
          const result = yield* Effect.gen(function* () {
            span = yield* Effect.currentSpan;
            return payload;
          }).pipe(
            Effect.withSpan("read-thread-projection"),
            Effect.provideService(Tracer.Tracer, tracer),
          );
          assert.strictEqual(result, payload);
          assert.isDefined(span);
          for (const completed of [span!, ...delegates]) {
            assert.equal(completed.status._tag, "Ended");
            if (completed.status._tag === "Ended") {
              assert.deepStrictEqual(completed.status.exit, Exit.void);
            }
          }
          assert.deepStrictEqual(
            records.map((record) => record.exit),
            sampled ? [{ _tag: "Success" }] : [],
          );
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("normalizes circular arrays, maps, and sets without recursing forever", () => {
    const array: Array<unknown> = ["alpha"];
    array.push(array);

    const map = new Map<string, unknown>();
    map.set("self", map);

    const set = new Set<unknown>();
    set.add(set);

    assert.deepStrictEqual(
      compactTraceAttributes({
        array,
        map,
        set,
      }),
      {
        array: ["alpha", "[Circular]"],
        map: { self: "[Circular]" },
        set: ["[Circular]"],
      },
    );
  });

  it("keeps an object that appears twice without marking it circular", () => {
    const shared = { cwd: "/repo" };
    const sharedMap = new Map([["cwd", "/repo"]]);
    const sharedSet = new Set(["/repo"]);

    assert.deepStrictEqual(
      compactTraceAttributes({
        ctx: { first: shared, second: shared },
        list: [shared, shared],
        maps: [sharedMap, sharedMap],
        sets: [sharedSet, sharedSet],
      }),
      {
        ctx: { first: { cwd: "/repo" }, second: { cwd: "/repo" } },
        list: [{ cwd: "/repo" }, { cwd: "/repo" }],
        maps: [{ cwd: "/repo" }, { cwd: "/repo" }],
        sets: [["/repo"], ["/repo"]],
      },
    );
  });

  it("caps shared references that would expand exponentially", () => {
    let graph: Record<string, unknown> = { cwd: "/repo" };
    for (let depth = 0; depth < 20; depth++) {
      graph = { left: graph, right: graph };
    }

    const serialized = JSON.stringify(compactTraceAttributes({ graph }));

    assert.include(serialized, '"[Truncated]"');
    assert.isBelow(serialized.length, 1_000_000);
  });

  nodeServicesIt("node services", (it) => {
    it.effect(
      "keeps trace producers responsive during a slow write, bounds the backlog, and drains on close",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const directory = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-trace-backpressure-",
          });
          const tracePath = path.join(directory, "trace.ndjson");
          const started = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const closed = yield* Ref.make(false);
          const sink = yield* makeTraceSink({
            filePath: tracePath,
            maxBytes: 5_000_000,
            maxFiles: 2,
            batchWindowMs: 10_000,
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              writeFile: (file, data, options) =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(release);
                  yield* fs.writeFile(file, data, options);
                }),
            }),
          );
          sink.push(makeRecord("first"));
          const flushing = yield* Effect.forkChild(sink.flush);
          yield* Deferred.await(started);
          for (let index = 0; index < 2_000; index++) sink.push(makeRecord("small", String(index)));
          for (let index = 0; index < 3; index++)
            sink.push({ ...makeRecord("large"), attributes: { payload: "x".repeat(2_000_000) } });
          const closing = yield* Effect.forkChild(
            sink.close().pipe(Effect.tap(() => Ref.set(closed, true))),
          );
          yield* Effect.yieldNow;
          assert.isFalse(yield* Ref.get(closed));
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(flushing);
          yield* Fiber.join(closing);
          const records = yield* readTraceRecords(tracePath);
          assert.deepStrictEqual(
            records.map((record) => record.name),
            ["first", ...Array.from({ length: 2_000 }, () => "small"), "large", "large"],
          );
          assert.isTrue(yield* Ref.get(closed));
        }),
    );

    it.effect("writes buffered records synchronously for process exit", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-trace-sink-" });
        const tracePath = path.join(tempDir, "exit.trace.ndjson");
        const sink = yield* makeTraceSink({
          filePath: tracePath,
          maxBytes: 1_000_000,
          maxFiles: 2,
          batchWindowMs: 10_000,
        });

        sink.push(makeRecord("before-exit"));
        sink.flushSync();
        sink.flushSync();

        const records = yield* readTraceRecords(tracePath);
        assert.deepStrictEqual(
          records.map((record) => record.name),
          ["before-exit"],
        );
      }),
    );

    it.effect("keeps every trace file within the configured limit for threshold flushes", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-trace-sink-" });
        const tracePath = path.join(tempDir, "shared.trace.ndjson");
        const maxBytes = 1_024;

        const sink = yield* makeTraceSink({
          filePath: tracePath,
          maxBytes,
          maxFiles: 2,
          batchWindowMs: 10_000,
        });

        for (let index = 0; index < 256; index += 1) {
          sink.push(makeRecord("threshold", `${index}-${"x".repeat(48)}`));
        }
        yield* sink.close();

        const matchingFiles = (yield* fileSystem.readDirectory(tempDir)).filter(
          (entry) => entry === "shared.trace.ndjson" || entry.startsWith("shared.trace.ndjson."),
        );
        assert.include(matchingFiles, "shared.trace.ndjson.1");
        for (const entry of matchingFiles) {
          const stat = yield* fileSystem.stat(path.join(tempDir, entry));
          assert.isAtMost(Number(stat.size), maxBytes, entry);
        }
      }),
    );

    it.effect("drops a single trace record that cannot fit within the configured limit", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-trace-sink-" });
        const tracePath = path.join(tempDir, "shared.trace.ndjson");
        const maxBytes = 1_024;

        const sink = yield* makeTraceSink({
          filePath: tracePath,
          maxBytes,
          maxFiles: 2,
          batchWindowMs: 10_000,
        });

        sink.push(makeRecord("oversized", "x".repeat(maxBytes * 2)));
        sink.push(makeRecord("retained"));
        yield* sink.close();

        const records = yield* readTraceRecords(tracePath);
        const stat = yield* fileSystem.stat(tracePath);
        assert.deepEqual(
          records.map((record) => record.name),
          ["retained"],
        );
        assert.isAtMost(Number(stat.size), maxBytes);
      }),
    );

    it.effect("keeps WebSocket credentials out of trace files and exported spans", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-trace-sink-" });
        const tracePath = path.join(tempDir, "shared.trace.ndjson");
        const sink = yield* makeTraceSink({
          filePath: tracePath,
          maxBytes: 1024 * 1024,
          maxFiles: 2,
          batchWindowMs: 10_000,
        });
        const delegates: Array<Tracer.NativeSpan> = [];
        const tracer = yield* makeLocalFileTracer({
          filePath: tracePath,
          maxBytes: 1024 * 1024,
          maxFiles: 2,
          batchWindowMs: 10_000,
          sink,
          delegate: Tracer.make({
            span: (options) => {
              const span = new Tracer.NativeSpan(options);
              delegates.push(span);
              return span;
            },
          }),
        });
        const url = "/ws?wsTicket=ticket-secret&dpop=proof-secret&clientSurface=web";

        yield* Effect.annotateCurrentSpan({
          "url.full": `http://127.0.0.1:3773${url}`,
          "url.query": url.slice(4),
        }).pipe(
          Effect.withSpan("GET", { kind: "server" }),
          Effect.provideService(Tracer.Tracer, tracer),
        );
        yield* Effect.die(new Error(`RequestParseError (GET ${url})`)).pipe(
          Effect.tapCause((cause) => Effect.logError(cause)),
          Effect.withSpan("DeviceHubProxy.proxyWebSocket"),
          Effect.provideService(Tracer.Tracer, tracer),
          Effect.provide(Logger.layer([Logger.tracerLogger], { mergeWithExisting: false })),
          Effect.exit,
        );
        yield* sink.close();

        const written = yield* fileSystem.readFileString(tracePath);
        const exported = delegates.map((span) =>
          JSON.stringify({
            attributes: Object.fromEntries(span.attributes),
            events: span.events.map(([, , attributes]) => attributes),
            exit:
              span.status._tag === "Ended" && Exit.isFailure(span.status.exit)
                ? Cause.pretty(span.status.exit.cause)
                : "",
          }),
        );
        for (const text of [written, ...exported]) {
          assert.notInclude(text, "ticket-secret");
          assert.notInclude(text, "proof-secret");
        }
        assert.include(written, "wsTicket=<redacted>&dpop=<redacted>&clientSurface=web");
        assert.include(exported.join("\n"), "effect.cause");
      }),
    );

    it.effect(
      "scrubs secret query params, sensitive headers, tokens, and PEM keys from trace records",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-trace-scrub-" });
          const tracePath = path.join(tempDir, "server.trace.ndjson");
          const sink = yield* makeTraceSink({
            filePath: tracePath,
            maxBytes: 1024 * 1024,
            maxFiles: 2,
            batchWindowMs: 10_000,
          });
          const delegates: Array<Tracer.NativeSpan> = [];
          const tracer = yield* makeLocalFileTracer({
            filePath: tracePath,
            maxBytes: 1024 * 1024,
            maxFiles: 2,
            batchWindowMs: 10_000,
            sink,
            delegate: Tracer.make({
              span: (options) => {
                const span = new Tracer.NativeSpan(options);
                delegates.push(span);
                return span;
              },
            }),
          });

          const uuid = "9db3ea44-556b-4f2f-a0e0-4c0e21b64be0";
          const gitSha = "e750cdb251ae38dda5aca09518de5b1234567890";
          const token = "sk-proj-" + "secretValue1234567890abcdef";
          const boundaryToken = ["sk", "proj", "boundarySecret1234567890abcdef"].join("-");
          const pem =
            "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234567890abcdef\n-----END RSA PRIVATE KEY-----";
          const linkedSpan = Tracer.externalSpan({
            traceId: "1".repeat(32),
            spanId: "2".repeat(16),
          });

          yield* Effect.gen(function* () {
            const span = yield* Effect.currentSpan;
            yield* Effect.annotateCurrentSpan({
              "url.full":
                "https://api.example.com/oauth?token=tok1-secret&access_token=acc2-secret&key=key3-secret&sig=sig4-secret&code=code5-secret&password=pass6-secret&page=1",
              "url.query": "access_token=acc2-secret&sig=sig4-secret&page=1",
              "http.request.header.authorization": "Bearer super-secret-auth-123",
              "http.request.header.cookie": ["sid=cookie-secret-456"],
              "http.request.header.cf-access-client-secret": "cf-secret-789",
              "custom.detail": `token=${token} commit=${gitSha} id=${uuid} pem=${pem}`,
              "custom.nested": {
                authorization: "nested-auth-secret-111",
                "url.query": "access_token=nested-q-secret-222&page=2",
                items: [`Bearer nested-bearer-secret-333`, { detail: `k=${token}` }],
              },
              "custom.boundary": `${"a".repeat(485)} ${boundaryToken}`,
              "custom.nestedBoundary": { text: `${"b".repeat(485)} ${boundaryToken}` },
            });
            span.event("audit.event", 1n, {
              "http.request.header.x-api-key": "event-api-key-444",
              nested: {
                detail: "Bearer event-bearer-secret-555",
                "url.query": "token=event-query-secret-666&ok=1",
              },
            });
            span.addLinks([
              {
                span: linkedSpan,
                attributes: {
                  "url.query": "sig=added-link-query-secret-777&page=4",
                  nested: ["Bearer added-link-bearer-888"],
                },
              },
            ]);
          }).pipe(
            Effect.withSpan("HTTP.scrub", {
              links: [
                {
                  span: linkedSpan,
                  attributes: {
                    "url.query": "access_token=init-link-query-secret-999&page=3",
                    "http.request.header.authorization": "init-link-auth-secret-000",
                    nested: { detail: token },
                  },
                },
              ],
            }),
            Effect.provideService(Tracer.Tracer, tracer),
          );
          yield* sink.close();

          const written = yield* fileSystem.readFileString(tracePath);
          const records = yield* readTraceRecords(tracePath);
          assert.lengthOf(records, 1);
          const exported = JSON.stringify({
            attributes: Object.fromEntries(delegates[0]!.attributes),
            events: delegates[0]!.events.map(([, , attributes]) => attributes),
            links: delegates[0]!.links.map((link) => link.attributes),
          });

          for (const leaked of [
            "tok1-secret",
            "acc2-secret",
            "key3-secret",
            "sig4-secret",
            "code5-secret",
            "pass6-secret",
            "super-secret-auth-123",
            "cookie-secret-456",
            "cf-secret-789",
            token,
            "sk-proj-bounda",
            "boundarySecret",
            "MIIEowIBAAKCAQEA1234567890abcdef",
            "nested-auth-secret-111",
            "nested-q-secret-222",
            "nested-bearer-secret-333",
            "event-api-key-444",
            "event-bearer-secret-555",
            "event-query-secret-666",
            "added-link-query-secret-777",
            "added-link-bearer-888",
            "init-link-query-secret-999",
            "init-link-auth-secret-000",
          ]) {
            assert.notInclude(written, leaked);
            assert.notInclude(exported, leaked);
          }

          assert.include(written, "page=1");
          assert.include(written, "page=2");
          assert.include(written, "page=3");
          assert.include(written, "page=4");
          assert.include(written, uuid);
          assert.include(written, gitSha);
          assert.include(written, "[redacted-secret]");
          assert.include(exported, "page=3");
          assert.include(exported, "page=4");
        }),
    );

    it.effect(
      "serializes and scrubs non-primitive attributes once before OTLP export and local sink",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-otlp-export-" });
          const tracePath = path.join(tempDir, "shared.trace.ndjson");
          const sentBodies: Array<string> = [];
          const fetchFn = vi.fn<typeof fetch>(async (_input, init) => {
            sentBodies.push(new TextDecoder().decode(init?.body as Uint8Array));
            return new Response(null, { status: 200 });
          });

          let deep: Record<string, unknown> = { leaf: "Bearer deep-leaf-secret-999" };
          for (let index = 0; index < 3_000; index++) {
            deep = { next: deep };
          }

          let dag: Record<string, unknown> = { leaf: "Bearer dag-leaf-secret-777777" };
          for (let index = 0; index < 20; index++) {
            dag = { left: dag, right: dag };
          }

          const longObject = {
            prefix: "a".repeat(520),
            secret: "Bearer long-object-secret-666666",
          };

          const throwingHolder: Record<string, unknown> = {
            detail: "Bearer getter-sibling-secret-333",
          };
          Object.defineProperty(throwingHolder, "boom", {
            enumerable: true,
            get() {
              throw new Error("getter-boom");
            },
          });

          let authArrayGetterReads = 0;
          const throwingAuthArray: Array<unknown> = [];
          Object.defineProperty(throwingAuthArray, "0", {
            enumerable: true,
            get() {
              authArrayGetterReads += 1;
              throw new Error("auth-array-getter-boom");
            },
          });

          let errorCauseReads = 0;
          const causeOnceError = new Error("request failed with cause getter");
          Object.defineProperty(causeOnceError, "cause", {
            enumerable: false,
            get() {
              errorCauseReads += 1;
              return errorCauseReads === 1
                ? new Error("Authorization: Bearer cause-first-read-secret-222")
                : new Error("Authorization: Bearer cause-second-read-secret-223");
            },
          });

          const nonEnumerableHolder: Record<string, unknown> = { ok: true };
          Object.defineProperty(nonEnumerableHolder, "authorization", {
            enumerable: false,
            value: "Bearer non-enum-secret-444444",
          });

          let secondReadCount = 0;
          const secondReadHolder: Record<string, unknown> = {};
          Object.defineProperty(secondReadHolder, "detail", {
            enumerable: true,
            get() {
              secondReadCount += 1;
              return secondReadCount === 1 ? "safe-first-read" : "Bearer second-read-secret-555555";
            },
          });

          const makeSecondReadRecord = (label: string) => {
            let reads = 0;
            const record: Record<string, unknown> = {};
            Object.defineProperty(record, "detail", {
              enumerable: true,
              get() {
                reads += 1;
                return reads === 1
                  ? `${label}-first-read`
                  : `Bearer ${label}-second-read-secret-888888`;
              },
            });
            return { record, getReads: () => reads };
          };

          const initLinkReader = makeSecondReadRecord("init-link");
          const addedLinkReader = makeSecondReadRecord("added-link");
          const eventReader = makeSecondReadRecord("event-record");
          Object.defineProperty(eventReader.record, "unreadable", {
            enumerable: true,
            get() {
              throw new Error("event-attr-boom");
            },
          });

          yield* Effect.scoped(
            Effect.gen(function* () {
              const otlpTracer = yield* OtlpTracer.make({
                url: "https://collector.example.com/v1/traces",
                resource: { serviceName: "t3-test" },
              }).pipe(
                Effect.provide(
                  Layer.mergeAll(
                    OtlpExporter.layerFlusher,
                    OtlpSerialization.layerJson,
                    FetchHttpClient.layer.pipe(
                      Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchFn)),
                    ),
                  ),
                ),
              );
              const tracer = yield* makeLocalFileTracer({
                filePath: tracePath,
                maxBytes: 1024 * 1024,
                maxFiles: 2,
                batchWindowMs: 10_000,
                delegate: otlpTracer,
              });

              const linkedExternalSpan = Tracer.externalSpan({
                traceId: "a".repeat(32),
                spanId: "b".repeat(16),
                sampled: true,
              });

              yield* Effect.gen(function* () {
                const span = yield* Effect.currentSpan;
                span.event("record-check", 1_000n, eventReader.record);
                span.addLinks([
                  {
                    span: linkedExternalSpan,
                    attributes: addedLinkReader.record,
                  },
                ]);
                yield* Effect.annotateCurrentSpan({
                  "request.url": new URL(
                    "https://api.example.com/oauth?access_token=url-export-secret-111&page=1",
                  ),
                  "request.error": causeOnceError,
                  "request.deep": deep,
                  "request.dag": dag,
                  "request.longObject": longObject,
                  "request.getter": throwingHolder,
                  "request.nonEnumerable": nonEnumerableHolder,
                  "request.secondRead": secondReadHolder,
                  "http.request.header.authorization": throwingAuthArray,
                  "armor.mention": "Example header: -----BEGIN PRIVATE KEY-----",
                  "armor.after": "kept-after-armor-mention",
                });
              }).pipe(
                Effect.withSpan("HTTP.export-scrub", {
                  links: [
                    {
                      span: linkedExternalSpan,
                      attributes: initLinkReader.record,
                    },
                  ],
                }),
                Effect.provideService(Tracer.Tracer, tracer),
              );
            }),
          );

          const written = yield* fileSystem.readFileString(tracePath);
          assert.isAtLeast(sentBodies.length, 1);
          const exported = sentBodies.join("\n");

          for (const line of written.trim().split("\n")) {
            assert.doesNotThrow(() => JSON.parse(line));
          }
          for (const body of sentBodies) {
            assert.doesNotThrow(() => JSON.parse(body));
          }

          for (const leaked of [
            "url-export-secret-111",
            "cause-first-read-secret-222",
            "cause-second-read-secret-223",
            "deep-leaf-secret-999",
            "dag-leaf-secret-777777",
            "long-object-secret-666666",
            "getter-sibling-secret-333",
            "non-enum-secret-444444",
            "second-read-secret-555555",
            "init-link-second-read-secret-888888",
            "added-link-second-read-secret-888888",
            "event-record-second-read-secret-888888",
          ]) {
            assert.notInclude(written, leaked);
            assert.notInclude(exported, leaked);
          }

          assert.strictEqual(secondReadCount, 1);
          assert.strictEqual(authArrayGetterReads, 0);
          assert.strictEqual(errorCauseReads, 1);
          assert.strictEqual(initLinkReader.getReads(), 1);
          assert.strictEqual(addedLinkReader.getReads(), 1);
          assert.strictEqual(eventReader.getReads(), 1);
          assert.include(written, "page=1");
          assert.include(exported, "page=1");
          assert.include(exported, "request failed with cause getter");
          assert.include(exported, "safe-first-read");
          assert.include(written, "init-link-first-read");
          assert.include(written, "added-link-first-read");
          assert.include(written, "event-record-first-read");
          assert.include(written, "[Unreadable]");
          assert.include(exported, "[Unreadable]");
          assert.include(written, "[TooLarge]");
          assert.include(exported, "[TooLarge]");
          assert.include(written, "kept-after-armor-mention");
          assert.include(exported, "kept-after-armor-mention");
          assert.include(written, "…[truncated]");
          assert.include(exported, "…[truncated]");
        }),
    );

    it.effect("drops only the invalid trace record when serialization fails", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-trace-sink-" });
        const tracePath = path.join(tempDir, "shared.trace.ndjson");

        const sink = yield* makeTraceSink({
          filePath: tracePath,
          maxBytes: 1024,
          maxFiles: 2,
          batchWindowMs: 10_000,
        });

        const circular: Array<unknown> = [];
        circular.push(circular);

        sink.push(makeRecord("alpha"));
        sink.push({
          ...makeRecord("invalid"),
          attributes: {
            circular,
          },
        } as TraceRecord);
        sink.push(makeRecord("beta"));
        yield* sink.close();

        const lines = yield* readTraceRecords(tracePath);

        assert.deepStrictEqual(
          lines.map((line) => line.name),
          ["alpha", "beta"],
        );
      }),
    );

    it.effect("writes nested spans to disk and captures log messages as span events", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-local-tracer-" });
        const tracePath = path.join(tempDir, "shared.trace.ndjson");

        yield* Effect.scoped(
          Effect.gen(function* () {
            const program = Effect.gen(function* () {
              yield* Effect.annotateCurrentSpan({
                "demo.parent": true,
              });
              yield* Effect.logInfo("parent event");
              yield* Effect.gen(function* () {
                yield* Effect.annotateCurrentSpan({
                  "demo.child": true,
                });
                yield* Effect.logInfo("child event");
              }).pipe(Effect.withSpan("child-span"));
            }).pipe(Effect.withSpan("parent-span"));

            yield* program.pipe(Effect.provide(layerTest(tracePath)));
          }),
        );

        const records = yield* readTraceRecords(tracePath);
        assert.equal(records.length, 2);

        const parent = records.find((record) => record.name === "parent-span");
        const child = records.find((record) => record.name === "child-span");

        assert.notEqual(parent, undefined);
        assert.notEqual(child, undefined);
        if (!parent || !child) {
          return;
        }

        assert.equal(child.parentSpanId, parent.spanId);
        assert.equal(parent.attributes["demo.parent"], true);
        assert.equal(child.attributes["demo.child"], true);
        assert.equal(
          parent.events.some((event) => event.name === "parent event"),
          true,
        );
        assert.equal(
          child.events.some((event) => event.name === "child event"),
          true,
        );
        assert.equal(
          child.events.some((event) => event.attributes["effect.logLevel"] === "INFO"),
          true,
        );
      }),
    );

    it.effect("serializes interrupted spans with an interrupted exit status", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-local-tracer-" });
        const tracePath = path.join(tempDir, "shared.trace.ndjson");

        yield* Effect.scoped(
          Effect.exit(
            Effect.interrupt.pipe(
              Effect.withSpan("interrupt-span"),
              Effect.provide(layerTest(tracePath)),
            ),
          ),
        );

        const records = yield* readTraceRecords(tracePath);
        assert.equal(records.length, 1);
        assert.equal(records[0]?.name, "interrupt-span");
        assert.equal(records[0]?.exit?._tag, "Interrupted");
      }),
    );
  });
});

describe("decodeOtlpTraceRecords", () => {
  it("decodes spans when OTLP/JSON omits unset and empty fields", () => {
    // Protobuf JSON leaves out unset and empty fields, so this batch is valid.
    const payload = cast<unknown, OtlpTracer.TraceData>({
      resourceSpans: [
        {},
        {
          scopeSpans: [
            {},
            {
              spans: [
                {
                  traceId: "trace-1",
                  spanId: "span-1",
                  name: "browser.request",
                  startTimeUnixNano: "1000000",
                  endTimeUnixNano: "3000000",
                  attributes: [{ key: "tags", value: { arrayValue: {} } }],
                },
              ],
            },
          ],
        },
      ],
    });

    assert.deepStrictEqual(decodeOtlpTraceRecords(cast<unknown, OtlpTracer.TraceData>({})), []);
    assert.deepStrictEqual(decodeOtlpTraceRecords(payload), [
      {
        type: "otlp-span",
        name: "browser.request",
        traceId: "trace-1",
        spanId: "span-1",
        sampled: true,
        kind: "internal",
        startTimeUnixNano: "1000000",
        endTimeUnixNano: "3000000",
        durationMs: 2,
        attributes: { tags: [] },
        resourceAttributes: {},
        scope: { attributes: {} },
        events: [],
        links: [],
        status: { code: "0" },
      },
    ]);
  });

  it("scrubs secrets before truncating decoded OTLP span, event, and link attributes", () => {
    const boundaryToken = ["sk", "proj", "otlpBoundary1234567890abcdef"].join("-");
    const payload = cast<unknown, OtlpTracer.TraceData>({
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "trace-2",
                  spanId: "span-2",
                  name: "browser.fetch",
                  startTimeUnixNano: "1000000",
                  endTimeUnixNano: "2000000",
                  attributes: [
                    {
                      key: "detail",
                      value: { stringValue: `${"x".repeat(485)} ${boundaryToken}` },
                    },
                    {
                      key: "http.request.header.authorization",
                      value: { stringValue: "Bearer otlp-auth-secret" },
                    },
                  ],
                  events: [
                    {
                      name: "fetch.error Bearer otlp-event-name-secret",
                      timeUnixNano: "1500000",
                      attributes: [
                        {
                          key: "http.request.header.cookie",
                          value: { stringValue: "sid=otlp-event-cookie-secret" },
                        },
                        {
                          key: "nested",
                          value: {
                            kvlistValue: {
                              values: [
                                {
                                  key: "url.query",
                                  value: { stringValue: "token=otlp-event-query-secret&ok=1" },
                                },
                              ],
                            },
                          },
                        },
                      ],
                    },
                  ],
                  links: [
                    {
                      traceId: "trace-1",
                      spanId: "span-1",
                      attributes: [
                        {
                          key: "url.query",
                          value: { stringValue: "access_token=otlp-link-secret&page=1" },
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    const [record] = decodeOtlpTraceRecords(payload);
    assert.isDefined(record);
    const serialized = JSON.stringify(record);
    assert.notInclude(serialized, "sk-proj-otlp");
    assert.notInclude(serialized, "otlpBoundary");
    assert.notInclude(serialized, "otlp-auth-secret");
    assert.notInclude(serialized, "otlp-event-name-secret");
    assert.notInclude(serialized, "otlp-event-cookie-secret");
    assert.notInclude(serialized, "otlp-event-query-secret");
    assert.notInclude(serialized, "otlp-link-secret");
    assert.include(serialized, "page=1");
    assert.include(serialized, "ok=1");
    assert.include(serialized, "[redacted-secret]");
  });
});

describe("OtlpHeadersFromString", () => {
  const decode = Schema.decodeUnknownSync(OtlpHeadersFromString);

  it.each([
    {
      name: "decodes percent-encoded values",
      input: "authorization=Basic%20abc%3D%3D,x-tenant=t3",
      expected: { authorization: "Basic abc==", "x-tenant": "t3" },
    },
    {
      name: "ignores whitespace around separators",
      input: "authorization=Basic%20abc%3D%3D, x-tenant = t3 ,",
      expected: { authorization: "Basic abc==", "x-tenant": "t3" },
    },
    {
      name: "keeps literal equals signs inside a value",
      input: "authorization=Bearer abc==",
      expected: { authorization: "Bearer abc==" },
    },
    {
      name: "keeps an empty value",
      input: "x-empty=",
      expected: { "x-empty": "" },
    },
  ])("$name", ({ input, expected }) => {
    expect(decode(input)).toEqual(expected);
  });

  it.each([
    { name: "rejects a pair without a separator", input: "authorization" },
    { name: "rejects a pair without a key", input: "=value" },
    { name: "rejects a malformed percent-encoding", input: "authorization=%E0" },
  ])("$name", ({ input }) => {
    expect(() => decode(input)).toThrow();
  });
});
