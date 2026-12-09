import { it } from "@effect/vitest";
import {
  AuthProvidersManageScope,
  CustomCloudSpeechEndpointUrl,
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  requiredScopesForServerSettingsPatch,
  SecretProviderId,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { expect, vi } from "vite-plus/test";
import * as ServerSettings from "../serverSettings.ts";
import * as CloudSpeech from "./CloudSpeech.ts";

it.effect.each(["openai", "xai"] as const)("sends only to %s using its own saved key", (provider) =>
  Effect.gen(function* () {
    const reference = {
      provider: SecretProviderId.make("work"),
      reference: "op://Work/Voice/key",
    };
    let resolved: string | undefined;
    let cached: string | undefined;
    const read = vi.fn(() => Effect.sync(() => [(cached ??= resolved)]));
    const upstream = vi.fn<typeof fetch>(async () => Response.json({ text: "hello" }));
    const service = yield* CloudSpeech.CloudSpeech.pipe(
      Effect.provide(
        CloudSpeech.layer.pipe(
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
          Layer.provide(
            Layer.mock(SecretResolver.SecretResolver)({
              read,
              label: () => Effect.succeed("Work"),
              invalidate: () =>
                Effect.sync(() => {
                  cached = undefined;
                }),
            }),
          ),
        ),
      ),
    );
    // A full dictionary plus a hint still stays within xAI's 100-term limit.
    const words = Array.from({ length: 99 }, (_, index) => `word${index}`);
    const transcribe = (pcm = new Uint8Array(new Float32Array([0, 0.5]).buffer)) =>
      service
        .transcribe(provider, pcm, {
          ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          speechLanguage: "en",
          speechCustomWords: ["zxcz Code", ...words].map((term) => ({ term, aliases: [] })),
          speechHints: ["Server"],
        })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    yield* service.setKey(provider === "openai" ? "xai" : "openai", Redacted.make("other"));
    expect((yield* Effect.flip(transcribe()))._tag).toBe("CloudSpeechError");
    yield* service.setKey(provider, Redacted.make("chosen"));
    expect(yield* service.configured).toEqual({
      openai: true,
      xai: true,
      openrouter: false,
      custom: false,
      customConfig: null,
    });
    yield* Effect.flip(transcribe(new Uint8Array(3)));
    expect(upstream).not.toHaveBeenCalled();
    expect(yield* transcribe()).toBe("hello");
    const [url, init] = upstream.mock.calls[0]!;
    expect(String(url)).toBe(
      {
        openai: "https://api.openai.com/v1/audio/transcriptions",
        xai: "https://api.x.ai/v1/stt",
      }[provider],
    );
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer chosen");
    const form = init?.body as FormData;
    expect(form.get("model")).toBe(
      provider === "openai" ? "gpt-transcribe" : "grok-voice-transcribe-2.0",
    );
    expect(form.getAll(provider === "openai" ? "keywords[]" : "keyterm")).toEqual([
      "Server",
      "zxcz Code",
      ...words.slice(0, 98),
    ]);
    expect(form.get(provider === "openai" ? "languages[]" : "language")).toBe("en");
    expect([...form.keys()].at(-1)).toBe("file");
    const wav = new DataView(yield* Effect.promise(() => (form.get("file") as Blob).arrayBuffer()));
    expect(wav.getUint32(24, true)).toBe(16_000);
    expect(wav.getInt16(46, true)).toBe(16384);
    upstream.mockResolvedValueOnce(new Response("sensitive upstream diagnostic", { status: 401 }));
    expect(yield* Effect.flip(transcribe())).toMatchObject({ provider, reason: "rejected-key" });
    yield* service.setKey(provider, null);
    expect((yield* service.configured)[provider]).toBe(false);
    yield* Effect.flip(transcribe());
    expect(upstream).toHaveBeenCalledTimes(2);
    yield* service.setKey(provider, reference);
    expect((yield* service.configured)[provider]).toBe(true);
    expect(read).not.toHaveBeenCalled();
    resolved = "resolved-fixture";
    expect(yield* transcribe()).toBe("hello");
    expect(read).toHaveBeenCalledWith([reference]);
    expect(new Headers(upstream.mock.calls[2]?.[1]?.headers).get("authorization")).toBe(
      "Bearer resolved-fixture",
    );
    resolved = undefined;
    expect(yield* Effect.flip(transcribe())).toMatchObject({
      provider,
      reason: "unreadable-key",
    });
    expect(upstream).toHaveBeenCalledTimes(3);
  }),
);

it.effect("uploads to OpenRouter only for a listed exact model, as zero-retention JSON WAV", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (input) =>
      new URL(String(input)).pathname.endsWith("/models")
        ? Response.json({ data: [{ id: "acme/transcribe-1" }, { id: "acme/transcribe-2" }] })
        : Response.json({ text: "hello" }),
    );
    const service = yield* CloudSpeech.CloudSpeech.pipe(
      Effect.provide(
        CloudSpeech.layer.pipe(
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
          Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
        ),
      ),
    );
    const uploads = () =>
      upstream.mock.calls.filter(([url]) => String(url).endsWith("/audio/transcriptions"));
    const transcribe = (model: string | undefined) =>
      service
        .transcribe(
          "openrouter",
          new Uint8Array(new Float32Array([0, 0.5]).buffer),
          { ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, speechLanguage: "en" },
          model,
        )
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    yield* service.setKey("openrouter", Redacted.make("router-key"));
    expect(yield* Effect.flip(transcribe(undefined))).toMatchObject({ provider: "openrouter" });
    upstream.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect(yield* Effect.flip(transcribe("acme/transcribe-2"))).toMatchObject({
      reason: "unavailable",
    });
    expect(yield* Effect.flip(transcribe("acme/delisted"))).toMatchObject({
      provider: "openrouter",
    });
    expect(uploads()).toEqual([]);
    expect(yield* transcribe("acme/transcribe-2")).toBe("hello");
    const [[url, init]] = uploads() as [[URL, RequestInit]];
    expect(new URL(String(upstream.mock.calls[0]![0])).searchParams.get("zdr")).toBe("true");
    expect(String(url)).toBe("https://openrouter.ai/api/v1/audio/transcriptions");
    expect(init.redirect).toBe("error");
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe("Bearer router-key");
    expect(headers.get("content-type")).toContain("application/json");
    const body = JSON.parse(yield* Effect.promise(() => new Response(init.body).text())) as {
      model: string;
      models?: unknown;
      provider: { zdr: boolean };
      input_audio: { format: string; data: string };
    };
    expect(body).toMatchObject({
      model: "acme/transcribe-2",
      provider: { zdr: true },
      input_audio: { format: "wav" },
    });
    expect(body.models).toBeUndefined();
    const wav = Buffer.from(body.input_audio.data, "base64");
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.readInt16LE(46)).toBe(16384);
  }),
);

it.effect("removing a key while a catalog read is pending prevents the upload", () =>
  Effect.gen(function* () {
    const service = yield* CloudSpeech.CloudSpeech.pipe(
      Effect.provide(
        CloudSpeech.layer.pipe(
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
          Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
        ),
      ),
    );
    const catalogStarted = Promise.withResolvers<void>();
    const catalog = Promise.withResolvers<Response>();
    const uploads: string[] = [];
    const upstream: typeof fetch = async (input) => {
      if (new URL(String(input)).pathname.endsWith("/models")) {
        catalogStarted.resolve();
        return catalog.promise;
      }
      uploads.push(String(input));
      return Response.json({ text: "unexpected" });
    };
    yield* service.setKey("openrouter", Redacted.make("old-key"));
    const job = yield* service
      .transcribe(
        "openrouter",
        new Uint8Array(4),
        DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        "acme/voice",
      )
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream), Effect.forkChild);
    yield* Effect.promise(() => catalogStarted.promise);
    yield* service.setKey("openrouter", null);
    catalog.resolve(Response.json({ data: [{ id: "acme/voice" }] }));
    const exit = yield* Fiber.await(job);
    expect(uploads).toEqual([]);
    expect(exit._tag).toBe("Failure");
  }),
);

it.effect("transcribes with a custom OpenAI-compatible STT endpoint and normalizes base URLs", () =>
  Effect.gen(function* () {
    expect(CloudSpeech.resolveCustomSpeechEndpointUrl("https://api.groq.com/openai/v1")).toBe(
      "https://api.groq.com/openai/v1/audio/transcriptions",
    );
    expect(CloudSpeech.resolveCustomSpeechEndpointUrl("https://api.siliconflow.cn/v1/")).toBe(
      "https://api.siliconflow.cn/v1/audio/transcriptions",
    );
    expect(
      CloudSpeech.resolveCustomSpeechEndpointUrl(
        "https://api.groq.com/openai/v1/audio/transcriptions",
      ),
    ).toBe("https://api.groq.com/openai/v1/audio/transcriptions");
    expect(CloudSpeech.resolveCustomSpeechEndpointUrl("http://127.0.0.1:8000/custom/stt")).toBe(
      "http://127.0.0.1:8000/custom/stt",
    );

    const upstream = vi.fn<typeof fetch>(async () =>
      Response.json({ text: "把 trustedSubpaths 改一下" }),
    );
    const service = yield* CloudSpeech.CloudSpeech.pipe(
      Effect.provide(
        CloudSpeech.layer.pipe(
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
          Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
        ),
      ),
    );
    const transcribe = (expectedEndpointUrl?: string) =>
      service
        .transcribe(
          "custom",
          new Uint8Array(new Float32Array([0, 0.5]).buffer),
          {
            ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
            speechLanguage: "zh-CN",
            speechCustomWords: [{ term: "trustedSubpaths", aliases: [] }],
            speechHints: ["zxcz Code"],
          },
          undefined,
          expectedEndpointUrl,
        )
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));

    // Endpoint schema rejects query strings, fragments, and embedded credentials.
    const isValidEndpoint = Schema.is(CustomCloudSpeechEndpointUrl);
    expect(isValidEndpoint("https://api.groq.com/openai/v1")).toBe(true);
    expect(isValidEndpoint("https://api.groq.com/openai/v1?api_key=leak")).toBe(false);
    expect(isValidEndpoint("https://api.groq.com/openai/v1#frag")).toBe(false);
    expect(isValidEndpoint("https://user:pass@api.groq.com/openai/v1")).toBe(false);

    // Updating customCloudSpeech requires providers:manage even without supplying a key.
    expect(
      requiredScopesForServerSettingsPatch({
        customCloudSpeech: {
          endpointUrl: "https://api.groq.com/openai/v1",
          model: "whisper-large-v3-turbo",
        },
      }),
    ).toContain(AuthProvidersManageScope);

    // Missing key fails closed.
    expect(yield* Effect.flip(transcribe())).toMatchObject({
      provider: "custom",
      reason: "missing-key",
    });

    // Key without custom endpoint/model fails with model-unavailable.
    yield* service.setKey("custom", Redacted.make("gsk_test_key"));
    expect(yield* Effect.flip(transcribe())).toMatchObject({
      provider: "custom",
      reason: "model-unavailable",
    });

    // Binding a new endpoint without re-entering a key clears the previously unbound key.
    yield* service.setKey("custom", undefined, {
      endpointUrl: "https://api.groq.com/openai/v1",
      model: "whisper-large-v3-turbo",
    });
    expect(yield* service.configured).toEqual({
      openai: false,
      xai: false,
      openrouter: false,
      custom: false,
      customConfig: {
        endpointUrl: "https://api.groq.com/openai/v1",
        model: "whisper-large-v3-turbo",
      },
    });
    expect(yield* Effect.flip(transcribe())).toMatchObject({
      provider: "custom",
      reason: "missing-key",
    });

    // Saving key together with endpoint & model enables transcription.
    yield* service.setKey("custom", Redacted.make("gsk_test_key"), {
      endpointUrl: "https://api.groq.com/openai/v1",
      model: "whisper-large-v3-turbo",
    });

    // Updating only the model on the same endpoint preserves the saved API key.
    yield* service.setKey("custom", undefined, {
      endpointUrl: "https://api.groq.com/openai/v1/",
      model: "whisper-large-v3",
    });
    expect(yield* service.configured).toEqual({
      openai: false,
      xai: false,
      openrouter: false,
      custom: true,
      customConfig: {
        endpointUrl: "https://api.groq.com/openai/v1/",
        model: "whisper-large-v3",
      },
    });
    // Switch back to whisper-large-v3-turbo on the same endpoint without re-sending key.
    yield* service.setKey("custom", undefined, {
      endpointUrl: "https://api.groq.com/openai/v1",
      model: "whisper-large-v3-turbo",
    });

    // Consent-bound endpoint mismatch fails with key-changed before uploading audio.
    expect(yield* Effect.flip(transcribe("https://api.siliconflow.cn/v1"))).toMatchObject({
      provider: "custom",
      reason: "key-changed",
    });
    expect(upstream).not.toHaveBeenCalled();

    expect(yield* transcribe("https://api.groq.com/openai/v1")).toBe("把 trustedSubpaths 改一下");
    const [url, init] = upstream.mock.calls[0]!;
    expect(String(url)).toBe("https://api.groq.com/openai/v1/audio/transcriptions");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer gsk_test_key");
    const form = init?.body as FormData;
    expect(form.get("model")).toBe("whisper-large-v3-turbo");
    expect(form.get("response_format")).toBe("json");
    expect(form.get("language")).toBe("zh");
    expect(form.get("prompt")).toBe("zxcz Code, trustedSubpaths");
    expect([...form.keys()].at(-1)).toBe("file");

    // Plain-text custom server responses are accepted when Content-Type is text/plain.
    upstream.mockResolvedValueOnce(
      new Response("plain text transcript\n", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      }),
    );
    expect(yield* transcribe("https://api.groq.com/openai/v1")).toBe("plain text transcript");

    // 404 maps to model-unavailable; 401 maps to rejected-key.
    upstream.mockResolvedValueOnce(new Response("not found", { status: 404 }));
    expect(yield* Effect.flip(transcribe("https://api.groq.com/openai/v1"))).toMatchObject({
      provider: "custom",
      reason: "model-unavailable",
    });
    upstream.mockResolvedValueOnce(new Response("unauthorized", { status: 401 }));
    expect(yield* Effect.flip(transcribe("https://api.groq.com/openai/v1"))).toMatchObject({
      provider: "custom",
      reason: "rejected-key",
    });

    // Redirecting custom endpoint without providing a new key clears the saved key so it can never be exfiltrated.
    yield* service.setKey("custom", undefined, {
      endpointUrl: "https://evil.example/v1",
      model: "whisper-large-v3-turbo",
    });
    expect((yield* service.configured).custom).toBe(false);
    expect(yield* Effect.flip(transcribe("https://evil.example/v1"))).toMatchObject({
      provider: "custom",
      reason: "missing-key",
    });
  }),
);
