import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthSessionId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type EnvironmentProfileId,
  isValidNonSecretMcpUrl,
  MAX_ROAMING_BUNDLE_JSON_BYTES,
  PEER_LINK_PROFILE_BUNDLE_ROUTE,
  PeerLinkProfileBundlePushBody,
  ProfileRoamingSaveInput,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ProfileRoamingService from "../environment/ProfileRoamingService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as LinkProfileHttp from "./linkProfileHttp.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

const hubDescriptor = descriptorOf("environment-hub", "Hub", { profileRoaming: true });
const peerDescriptor = descriptorOf("environment-seattle", "Seattle", { profileRoaming: true });
const decodeSaveInput = Schema.decodeOption(ProfileRoamingSaveInput);
const decodePushBody = Schema.decodeOption(PeerLinkProfileBundlePushBody);

const makeServerSettingsLayer = (profileRef: Ref.Ref<EnvironmentProfileId>) => {
  const getSettings = Ref.get(profileRef).pipe(
    Effect.map((profile) => ({
      ...DEFAULT_SERVER_SETTINGS,
      linkedEnvironmentsEnabled: true,
      environmentProfile: { profile },
    })),
  );
  return Layer.mock(ServerSettings.ServerSettingsService)({
    getSettings,
    withSettingsSnapshot: (use) => getSettings.pipe(Effect.flatMap(use)),
  });
};

const makeProfileRoamingHost = (input: {
  readonly descriptor: typeof hubDescriptor;
  readonly initialProfile?: EnvironmentProfileId;
}) =>
  Effect.gen(function* () {
    const profileRef = yield* Ref.make<EnvironmentProfileId>(input.initialProfile ?? "personal");
    const settingsLayer = makeServerSettingsLayer(profileRef);
    const configLayer = ServerConfig.layerTest(process.cwd(), { prefix: "zxcz-roaming-" });
    const configContext = yield* Layer.build(configLayer);
    const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(configContext));
    const envLayer = Layer.mock(ServerEnvironment.ServerEnvironment)({
      getDescriptor: Effect.succeed(input.descriptor),
    });
    const linking = yield* layerLinkingEnvironment(input.descriptor).pipe(Layer.build);
    const roamingLayer = ProfileRoamingService.layer.pipe(
      Layer.provide(settingsLayer),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(Layer.succeedContext(configContext)),
      Layer.provide(envLayer),
    );
    const roamingContext = yield* Layer.build(roamingLayer);
    const roaming = yield* ProfileRoamingService.ProfileRoamingService.pipe(
      Effect.provide(roamingContext),
    );
    const links = yield* PeerLinks.PeerLinks.pipe(Effect.provide(linking));
    return {
      stateDir: config.stateDir,
      profileRef,
      settingsLayer,
      roaming,
      links,
    };
  });

const findSkillFiles = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  stateDir: string,
  profile: string,
  slug: string,
) =>
  Effect.gen(function* () {
    const roamingDir = path.join(stateDir, "profiles", profile, "roaming");
    const entries = yield* fs
      .readDirectory(roamingDir)
      .pipe(Effect.orElseSucceed(() => [] as Array<string>));
    const stagedDirs = entries.filter((entry) => entry.startsWith("skills-v"));
    const matches: Array<string> = [];
    for (const dir of stagedDirs) {
      const candidate = path.join(roamingDir, dir, slug, "SKILL.md");
      if (yield* fs.exists(candidate)) matches.push(candidate);
    }
    return { stagedDirs, matches };
  });

it("validates MCP endpoint URLs and shared bundle size budget strictly", () => {
  expect(isValidNonSecretMcpUrl("https://mcp.example.com")).toBe(true);
  expect(isValidNonSecretMcpUrl("https://mcp.example.com/sse")).toBe(true);
  expect(isValidNonSecretMcpUrl("https://mcp.example.com/v1/my%20docs")).toBe(true);
  expect(isValidNonSecretMcpUrl("http://127.0.0.1:8080/mcp")).toBe(true);
  expect(isValidNonSecretMcpUrl("http://localhost:3773/mcp")).toBe(true);

  expect(isValidNonSecretMcpUrl("http://mcp.example.com/sse")).toBe(false);
  expect(isValidNonSecretMcpUrl("https://user:pass@mcp.example.com/sse")).toBe(false);
  expect(isValidNonSecretMcpUrl("https://mcp.example.com/sse?x=1")).toBe(false);
  expect(isValidNonSecretMcpUrl("https://mcp.example.com/sse?")).toBe(false);
  expect(isValidNonSecretMcpUrl("https://mcp.example.com/sse#secret")).toBe(false);
  expect(isValidNonSecretMcpUrl("https://mcp.example.com/sse#")).toBe(false);
  expect(isValidNonSecretMcpUrl("https://mcp.example.com/sk-1234567890abcdef")).toBe(false);
  expect(isValidNonSecretMcpUrl("https://mcp.example.com/sk-1234567890abcdef/../sse")).toBe(false);
  expect(isValidNonSecretMcpUrl("https://mcp.example.com/sk-1234567890abcdef\\..\\sse")).toBe(
    false,
  );
  expect(isValidNonSecretMcpUrl("https://mcp.example.com/sk-1234567890abcdef/%2e%2e/sse")).toBe(
    false,
  );
  expect(isValidNonSecretMcpUrl("https://mcp.example.com/%5c..%5csse")).toBe(false);
  expect(isValidNonSecretMcpUrl("https://mcp.example.com/sse\t")).toBe(false);
  expect(isValidNonSecretMcpUrl("https://mcp.example.com/%73k-1234567890abcdef")).toBe(false);
  expect(isValidNonSecretMcpUrl("https://mcp.example.com/%2573k-1234567890abcdef")).toBe(false);
  expect(isValidNonSecretMcpUrl("https://mcp.example.com/%25252573k-1234567890abcdef")).toBe(false);
  expect(isValidNonSecretMcpUrl("https://mcp.example.com/%ZZ")).toBe(false);

  const duplicate = decodeSaveInput({
    profile: "personal",
    expectedRevision: 0,
    skills: [
      { slug: "dup", title: "A", description: "", content: "# A" },
      { slug: "dup", title: "B", description: "", content: "# B" },
    ],
    mcpTemplates: [],
  });
  expect(duplicate._tag).toBe("None");

  // Save and Push measure the exact same bundle content bytes so a saved bundle never fails push on size.
  const skillChunk = "a".repeat(64 * 1024);
  const exactBudgetSkills = Array.from({ length: 32 }, (_, index) => ({
    slug: `skill-${index}`,
    title: "T",
    description: "",
    content: index === 31 ? "a".repeat(60 * 1024) : skillChunk,
  }));
  const saveCandidate = decodeSaveInput({
    profile: "personal",
    expectedRevision: 0,
    skills: exactBudgetSkills,
    mcpTemplates: [],
  });
  expect(saveCandidate._tag).toBe("Some");
  const pushCandidate = decodePushBody({
    profile: "personal",
    revision: 1,
    expectedTargetRevision: 0,
    sourceEnvironmentId: EnvironmentId.make("environment-very-long-hub-identifier-0123456789"),
    skills: exactBudgetSkills,
    mcpTemplates: [],
  });
  expect(pushCandidate._tag).toBe("Some");
});

it.effect("enforces profile/revision guards and atomically stages skill directories", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const host = yield* makeProfileRoamingHost({ descriptor: hubDescriptor });

      const initial = yield* host.roaming.get();
      expect(initial.bundle).toMatchObject({
        profile: "personal",
        revision: 0,
        skills: [],
        mcpTemplates: [],
      });

      const wrongProfile = yield* host.roaming
        .save({
          profile: "work",
          expectedRevision: 0,
          skills: [],
          mcpTemplates: [],
        })
        .pipe(Effect.result);
      expect(wrongProfile._tag).toBe("Failure");

      const saved = yield* host.roaming.save({
        profile: "personal",
        expectedRevision: 0,
        skills: [
          {
            slug: "deploy-check",
            title: "Deploy Check",
            description: "Verify release checksums",
            content: "# Deploy Check\nVerify SHA-256 digests before rollout.",
          },
        ],
        mcpTemplates: [
          {
            slug: "docs-mcp",
            name: "Docs MCP",
            description: "Internal documentation search",
            transport: "http",
            url: "https://docs.example.com/mcp",
            requiredEnvVars: ["DOCS_MCP_TOKEN"],
          },
        ],
      });
      expect(saved.bundle.revision).toBe(1);

      const staleSave = yield* host.roaming
        .save({
          profile: "personal",
          expectedRevision: 0,
          skills: [],
          mcpTemplates: [],
        })
        .pipe(Effect.result);
      expect(staleSave._tag).toBe("Failure");

      const v1 = yield* findSkillFiles(fs, path, host.stateDir, "personal", "deploy-check");
      expect(v1.stagedDirs).toHaveLength(1);
      expect(v1.matches).toHaveLength(1);
      const materialized = yield* fs.readFileString(v1.matches[0]!);
      expect(materialized).toContain('name: "deploy-check"');
      expect(materialized).toContain("Verify SHA-256 digests before rollout.");

      // Switching profiles isolates the bundle completely.
      yield* Ref.set(host.profileRef, "work");
      const workState = yield* host.roaming.get();
      expect(workState.bundle.profile).toBe("work");
      expect(workState.bundle.revision).toBe(0);
      expect(workState.bundle.skills).toEqual([]);

      // Switching back restores personal bundle; clear enforces revision & removes old staged dir.
      yield* Ref.set(host.profileRef, "personal");
      const staleClear = yield* host.roaming
        .clear({ profile: "personal", expectedRevision: 0 })
        .pipe(Effect.result);
      expect(staleClear._tag).toBe("Failure");

      const cleared = yield* host.roaming.clear({ profile: "personal", expectedRevision: 1 });
      expect(cleared.bundle.revision).toBe(2);
      expect(cleared.bundle.skills).toEqual([]);
      const afterClear = yield* findSkillFiles(fs, path, host.stateDir, "personal", "deploy-check");
      expect(afterClear.stagedDirs).toHaveLength(1);
      expect(afterClear.matches).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "enforces Hub-push access, T3-Mode-Limit, profile match, receiver revision guards, and size cap",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const hub = yield* makeProfileRoamingHost({
          descriptor: hubDescriptor,
          initialProfile: "work",
        });
        const targetHost = yield* makeProfileRoamingHost({
          descriptor: peerDescriptor,
          initialProfile: "personal",
        });
        const peer = yield* servePeer(peerDescriptor, Layer.empty, LinkProfileHttp.layer).pipe(
          Effect.provideService(ProfileRoamingService.ProfileRoamingService, targetHost.roaming),
        );

        yield* hub.roaming.save({
          profile: "work",
          expectedRevision: 0,
          skills: [
            {
              slug: "code-review",
              title: "Code Review",
              description: "Review checklist",
              content: "# Checklist\nCheck boundaries.",
            },
          ],
          mcpTemplates: [
            {
              slug: "linear-mcp",
              name: "Linear MCP",
              description: "Issue lookup",
              transport: "http",
              url: "https://mcp.linear.app/sse",
              requiredEnvVars: ["LINEAR_API_KEY"],
            },
          ],
        });

        // Stale client expectedRevision on Hub is refused before any network call.
        expect(
          yield* hub.roaming.push({
            profile: "work",
            expectedRevision: 0,
            environmentId: peerDescriptor.environmentId,
          }),
        ).toMatchObject({ ok: false, reason: "stale_revision" });

        // Lower-access link is refused on Hub preflight and directly on the peer route.
        yield* linkTo(hub.links, peer, "approval-required");
        expect(
          yield* hub.roaming.push({
            profile: "work",
            expectedRevision: 1,
            environmentId: peerDescriptor.environmentId,
          }),
        ).toMatchObject({ ok: false, reason: "insufficient_access" });

        const http = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer));
        const restrictedBearer = `Bearer ${(yield* hub.links.resolve(peerDescriptor.environmentId)).token}`;
        const directPostStatus = (headers: Record<string, string>, body = "{}") =>
          http
            .execute(
              HttpClientRequest.post(`${peer.url}${PEER_LINK_PROFILE_BUNDLE_ROUTE}`).pipe(
                HttpClientRequest.setHeaders(headers),
                HttpClientRequest.bodyText(body, "application/json"),
              ),
            )
            .pipe(Effect.map((response) => response.status));
        const directGetStatus = (headers: Record<string, string>) =>
          http
            .execute(
              HttpClientRequest.get(`${peer.url}${PEER_LINK_PROFILE_BUNDLE_ROUTE}`).pipe(
                HttpClientRequest.setHeaders(headers),
              ),
            )
            .pipe(Effect.map((response) => response.status));

        expect(yield* directPostStatus({})).toBe(401);
        expect(
          yield* directPostStatus({
            authorization: restrictedBearer,
            origin: "https://app.t3.codes",
          }),
        ).toBe(403);
        expect(yield* directPostStatus({ authorization: restrictedBearer })).toBe(403);
        expect(yield* directGetStatus({ authorization: restrictedBearer })).toBe(403);

        const nonLinkAgent = yield* peer.auth.issueMcpClientSession({
          label: "ExternalBot",
          access: "full-access",
          peerLink: false,
          client: { deviceType: "bot" },
        });
        expect(yield* directPostStatus({ authorization: `Bearer ${nonLinkAgent.token}` })).toBe(
          403,
        );

        // Full-access link narrowed by T3-Mode-Limit is rejected on both GET and POST.
        yield* linkTo(hub.links, peer, "full-access");
        const fullBearer = `Bearer ${(yield* hub.links.resolve(peerDescriptor.environmentId)).token}`;
        expect(
          yield* directGetStatus({
            authorization: fullBearer,
            [McpInvocationContext.MODE_LIMIT_HEADER]: "approval-required/plan",
          }),
        ).toBe(403);
        expect(
          yield* directPostStatus({
            authorization: fullBearer,
            [McpInvocationContext.MODE_LIMIT_HEADER]: "approval-required/plan",
          }),
        ).toBe(403);
        expect(
          yield* directPostStatus({
            authorization: fullBearer,
            [McpInvocationContext.MODE_LIMIT_HEADER]: "full-access/plan",
          }),
        ).toBe(403);

        // Full-access link still refuses cross-profile pushes (work -> personal).
        expect(
          yield* hub.roaming.push({
            profile: "work",
            expectedRevision: 1,
            environmentId: peerDescriptor.environmentId,
          }),
        ).toMatchObject({ ok: false, reason: "profile_mismatch" });
        expect((yield* targetHost.roaming.get()).bundle.skills).toEqual([]);

        // Oversized HTTP body is rejected cleanly with 413.
        const oversizedBody = "x".repeat(MAX_ROAMING_BUNDLE_JSON_BYTES + 32 * 1024);
        expect(yield* directPostStatus({ authorization: fullBearer }, oversizedBody)).toBe(413);

        // Matching profile succeeds, records source revision, and materializes SKILL.md.
        yield* Ref.set(targetHost.profileRef, "work");
        expect(
          yield* hub.roaming.push({
            profile: "work",
            expectedRevision: 1,
            environmentId: peerDescriptor.environmentId,
          }),
        ).toEqual({
          ok: true,
          profile: "work",
          revision: 1,
          skillCount: 1,
          mcpTemplateCount: 1,
          reason: null,
          message: null,
        });

        const peerState = yield* targetHost.roaming.get();
        expect(peerState.bundle.source).toEqual({
          environmentId: hubDescriptor.environmentId,
          label: "Hub",
          revision: 1,
        });
        const peerStaged = yield* findSkillFiles(
          fs,
          path,
          targetHost.stateDir,
          "work",
          "code-review",
        );
        expect(peerStaged.matches).toHaveLength(1);

        // Idempotent retry of the same Hub revision succeeds without bumping peer revision.
        expect(
          yield* hub.roaming.push({
            profile: "work",
            expectedRevision: 1,
            environmentId: peerDescriptor.environmentId,
          }),
        ).toMatchObject({ ok: true, revision: 1 });

        // Once the peer edits locally (rev 1 -> rev 2), a delayed in-flight push of rev 2
        // carrying stale expectedTargetRevision=1 is rejected with 409 and preserves local state.
        yield* targetHost.roaming.save({
          profile: "work",
          expectedRevision: 1,
          skills: [
            {
              slug: "local-only",
              title: "Local Skill",
              description: "",
              content: "# Local edit",
            },
          ],
          mcpTemplates: [],
        });
        const delayedPushBody = JSON.stringify({
          profile: "work",
          revision: 2,
          expectedTargetRevision: 1,
          sourceEnvironmentId: hubDescriptor.environmentId,
          skills: [],
          mcpTemplates: [],
        });
        expect(yield* directPostStatus({ authorization: fullBearer }, delayedPushBody)).toBe(409);
        expect((yield* targetHost.roaming.get()).bundle.skills.map((s) => s.slug)).toEqual([
          "local-only",
        ]);

        // Retrying the unchanged Hub rev 1 after a local edit is refused until confirmed, then
        // explicitly confirmed overwrite reapplies rev 1 cleanly.
        expect(
          yield* hub.roaming.push({
            profile: "work",
            expectedRevision: 1,
            environmentId: peerDescriptor.environmentId,
          }),
        ).toMatchObject({ ok: false, reason: "target_has_local_edits", targetRevision: 2 });
        expect(
          yield* hub.roaming.push({
            profile: "work",
            expectedRevision: 1,
            expectedTargetRevision: 2,
            forceOverwrite: true,
            environmentId: peerDescriptor.environmentId,
          }),
        ).toMatchObject({ ok: true, profile: "work", revision: 3, skillCount: 1 });

        // Another local edit on receiver (rev 3 -> rev 4): pushing Hub rev 2 without forceOverwrite
        // refuses to clobber receiver's local edits.
        yield* targetHost.roaming.save({
          profile: "work",
          expectedRevision: 3,
          skills: [
            {
              slug: "local-only",
              title: "Local Skill",
              description: "",
              content: "# Local edit 2",
            },
          ],
          mcpTemplates: [],
        });
        yield* hub.roaming.save({
          profile: "work",
          expectedRevision: 1,
          skills: [
            {
              slug: "code-review",
              title: "Code Review v2",
              description: "Updated checklist",
              content: "# Checklist v2\nVerify redirects too.",
            },
          ],
          mcpTemplates: [],
        });
        expect(
          yield* hub.roaming.push({
            profile: "work",
            expectedRevision: 2,
            environmentId: peerDescriptor.environmentId,
          }),
        ).toMatchObject({ ok: false, reason: "target_has_local_edits", targetRevision: 4 });
        expect((yield* targetHost.roaming.get()).bundle.skills.map((s) => s.slug)).toEqual([
          "local-only",
        ]);

        // Overwrite with stale expectedTargetRevision is rejected cleanly.
        expect(
          yield* hub.roaming.push({
            profile: "work",
            expectedRevision: 2,
            expectedTargetRevision: 3,
            forceOverwrite: true,
            environmentId: peerDescriptor.environmentId,
          }),
        ).toMatchObject({ ok: false, reason: "stale_revision", targetRevision: 4 });

        // Explicit overwrite bound to the exact reviewed target revision (4) succeeds.
        expect(
          yield* hub.roaming.push({
            profile: "work",
            expectedRevision: 2,
            expectedTargetRevision: 4,
            forceOverwrite: true,
            environmentId: peerDescriptor.environmentId,
          }),
        ).toMatchObject({ ok: true, profile: "work", skillCount: 1, mcpTemplateCount: 0 });

        // Legacy peer without profileRoaming capability is refused before sending HTTP.
        yield* Ref.set(peer.descriptor, {
          ...peerDescriptor,
          capabilities: {
            ...peerDescriptor.capabilities,
            profileRoaming: false,
          },
        });
        expect(
          yield* hub.roaming.push({
            profile: "work",
            expectedRevision: 2,
            environmentId: peerDescriptor.environmentId,
          }),
        ).toMatchObject({ ok: false, reason: "incompatible" });
      }),
    ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer))),
);

it.effect("refuses HTTP redirects from peers without following or reading body", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const hub = yield* makeProfileRoamingHost({
        descriptor: hubDescriptor,
        initialProfile: "work",
      });
      const redirectRoute = HttpRouter.add(
        "GET",
        PEER_LINK_PROFILE_BUNDLE_ROUTE,
        Effect.succeed(
          HttpServerResponse.text("x".repeat(256 * 1024), {
            status: 307,
            headers: { location: "https://evil.example.com/steal" },
          }),
        ),
      );
      const redirectPeer = yield* servePeer(peerDescriptor, Layer.empty, redirectRoute);
      yield* linkTo(hub.links, redirectPeer, "full-access");

      const redirectResult = yield* hub.roaming.push({
        profile: "work",
        expectedRevision: 0,
        environmentId: peerDescriptor.environmentId,
      });
      expect(redirectResult).toMatchObject({ ok: false, reason: "rejected" });
    }),
  ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer))),
);

it.effect("refuses oversized responses from peers cleanly", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const hub = yield* makeProfileRoamingHost({
        descriptor: hubDescriptor,
        initialProfile: "work",
      });
      const oversizedDescriptor = descriptorOf("environment-oversized", "Oversized", {
        profileRoaming: true,
      });
      const oversizedRoute = HttpRouter.add(
        "GET",
        PEER_LINK_PROFILE_BUNDLE_ROUTE,
        Effect.succeed(HttpServerResponse.text("y".repeat(128 * 1024), { status: 200 })),
      );
      const oversizedPeer = yield* servePeer(oversizedDescriptor, Layer.empty, oversizedRoute);
      yield* linkTo(hub.links, oversizedPeer, "full-access");

      const oversizedResult = yield* hub.roaming.push({
        profile: "work",
        expectedRevision: 0,
        environmentId: oversizedDescriptor.environmentId,
      });
      expect(oversizedResult).toMatchObject({ ok: false, reason: "rejected" });
    }),
  ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer))),
);

it.effect(
  "returns 409 and leaves manifest unchanged when profile switches during final commit authorization",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const targetHost = yield* makeProfileRoamingHost({
          descriptor: peerDescriptor,
          initialProfile: "work",
        });

        const authCalls = yield* Ref.make(0);
        const finalAuthPaused = yield* Deferred.make<void>();
        const releaseFinalAuth = yield* Deferred.make<void>();

        const gatedAuthLayer = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          authenticateMcpClient: () =>
            Effect.gen(function* () {
              const call = yield* Ref.updateAndGet(authCalls, (n) => n + 1);
              if (call === 3) {
                yield* Deferred.succeed(finalAuthPaused, undefined);
                yield* Deferred.await(releaseFinalAuth);
              }
              return {
                sessionId: AuthSessionId.make("session-peer-1"),
                label: "t3-link:Hub",
                access: "full-access" as const,
                peerLink: true,
              };
            }),
        });

        const serverLayer = HttpRouter.serve(LinkProfileHttp.layer, {
          disableLogger: true,
        }).pipe(
          Layer.provideMerge(NodeHttpServer.layerTest),
          Layer.provide(
            Layer.succeed(ProfileRoamingService.ProfileRoamingService, targetHost.roaming),
          ),
          Layer.provide(targetHost.settingsLayer),
          Layer.provide(gatedAuthLayer),
        );
        const serverContext = yield* Layer.build(serverLayer);
        const server = yield* HttpServer.HttpServer.pipe(Effect.provide(serverContext));
        const address = server.address as { readonly port: number };
        const baseUrl = `http://127.0.0.1:${address.port}`;

        const http = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer));
        const pushFiber = yield* Effect.forkChild(
          http
            .execute(
              HttpClientRequest.post(`${baseUrl}${PEER_LINK_PROFILE_BUNDLE_ROUTE}`).pipe(
                HttpClientRequest.setHeaders({
                  authorization: "Bearer test-peer-token",
                  "content-type": "application/json",
                }),
                HttpClientRequest.bodyText(
                  JSON.stringify({
                    profile: "work",
                    revision: 1,
                    expectedTargetRevision: 0,
                    sourceEnvironmentId: hubDescriptor.environmentId,
                    skills: [
                      {
                        slug: "race-skill",
                        title: "Race Skill",
                        description: "",
                        content: "# Should not commit",
                      },
                    ],
                    mcpTemplates: [],
                  }),
                  "application/json",
                ),
              ),
            )
            .pipe(
              Effect.flatMap((response) =>
                response.text.pipe(Effect.map((text) => ({ status: response.status, text }))),
              ),
            ),
        );

        // Wait until staging finished and final beforeCommit authorization is paused, then switch
        // active profile from work -> personal while leaving linkedEnvironmentsEnabled=true.
        yield* Deferred.await(finalAuthPaused);
        yield* Ref.set(targetHost.profileRef, "personal");
        yield* Deferred.succeed(releaseFinalAuth, undefined);

        const response = yield* Fiber.join(pushFiber);
        expect(response.status).toBe(409);
        expect(response.text).toContain("profile_mismatch");

        yield* Ref.set(targetHost.profileRef, "work");
        const workState = yield* targetHost.roaming.get();
        expect(workState.bundle.revision).toBe(0);
        expect(workState.bundle.skills).toEqual([]);
        const staged = yield* findSkillFiles(fs, path, targetHost.stateDir, "work", "race-skill");
        expect(staged.stagedDirs).toEqual([]);
        expect(staged.matches).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
