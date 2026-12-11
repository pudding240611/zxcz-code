import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentProfileId,
  isValidNonSecretMcpUrl,
  MAX_ROAMING_BUNDLE_JSON_BYTES,
  PEER_LINK_PROFILE_BUNDLE_ROUTE,
  ProfileRoamingSaveInput,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerResponse } from "effect/http";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerConfig from "../config.ts";
import * as ProfileRoamingService from "../environment/ProfileRoamingService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as LinkProfileHttp from "./linkProfileHttp.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

const hubDescriptor = descriptorOf("environment-hub", "Hub", { profileRoaming: true });
const peerDescriptor = descriptorOf("environment-seattle", "Seattle", { profileRoaming: true });
const decodeSaveInput = Schema.decodeOption(ProfileRoamingSaveInput);

const makeServerSettingsLayer = (profileRef: Ref.Ref<EnvironmentProfileId>) =>
  Layer.mock(ServerSettings.ServerSettingsService)({
    getSettings: Ref.get(profileRef).pipe(
      Effect.map((profile) => ({
        ...DEFAULT_SERVER_SETTINGS,
        linkedEnvironmentsEnabled: true,
        environmentProfile: { profile },
      })),
    ),
  });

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
  expect(isValidNonSecretMcpUrl("https://mcp.example.com/sse")).toBe(true);
  expect(isValidNonSecretMcpUrl("http://127.0.0.1:8080/mcp")).toBe(true);
  expect(isValidNonSecretMcpUrl("http://localhost:3773/mcp")).toBe(true);

  expect(isValidNonSecretMcpUrl("http://mcp.example.com/sse")).toBe(false);
  expect(isValidNonSecretMcpUrl("https://user:pass@mcp.example.com/sse")).toBe(false);
  expect(isValidNonSecretMcpUrl("https://mcp.example.com/sse?x=1")).toBe(false);
  expect(isValidNonSecretMcpUrl("https://mcp.example.com/sse#secret")).toBe(false);
  expect(isValidNonSecretMcpUrl("https://mcp.example.com/sk-1234567890abcdef")).toBe(false);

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
});

it.effect("enforces profile/revision guards and atomically stages skill directories", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const host = yield* makeProfileRoamingHost({ descriptor: hubDescriptor });

      const initial = yield* host.roaming.get();
      expect(initial.bundle.profile).toBe("personal");
      expect(initial.bundle.revision).toBe(0);

      // Saving against the wrong profile or stale revision fails cleanly.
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
            content: "# Deploy Check\nAlways verify SHA-256.",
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

      const staged = yield* findSkillFiles(fs, path, host.stateDir, "personal", "deploy-check");
      expect(staged.stagedDirs).toHaveLength(1);
      expect(staged.matches).toHaveLength(1);
      const materialized = yield* fs.readFileString(staged.matches[0]!);
      expect(materialized).toContain('name: "deploy-check"');
      expect(materialized).toContain("Always verify SHA-256.");

      // Concurrent edit with stale expectedRevision is rejected.
      const staleSave = yield* host.roaming
        .save({
          profile: "personal",
          expectedRevision: 0,
          skills: [],
          mcpTemplates: [],
        })
        .pipe(Effect.result);
      expect(staleSave._tag).toBe("Failure");

      // Switching profile isolates state and rejects stale mutations for the previous profile.
      yield* Ref.set(host.profileRef, "work");
      const workState = yield* host.roaming.get();
      expect(workState.bundle.profile).toBe("work");
      expect(workState.bundle.skills).toEqual([]);

      const staleClear = yield* host.roaming
        .clear({ profile: "personal", expectedRevision: 1 })
        .pipe(Effect.result);
      expect(staleClear._tag).toBe("Failure");

      const stalePush = yield* host.roaming.push({
        profile: "personal",
        environmentId: peerDescriptor.environmentId,
      });
      expect(stalePush).toMatchObject({ ok: false, reason: "profile_mismatch" });

      yield* Ref.set(host.profileRef, "personal");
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
  "enforces Hub-push access, profile match, monotonic source revisions, size cap, and no redirects",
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

        // Lower-access link is refused on Hub preflight and directly on the peer route.
        yield* linkTo(hub.links, peer, "approval-required");
        expect(
          yield* hub.roaming.push({
            profile: "work",
            environmentId: peerDescriptor.environmentId,
          }),
        ).toMatchObject({ ok: false, reason: "insufficient_access" });

        const http = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer));
        const restrictedBearer = `Bearer ${(yield* hub.links.resolve(peerDescriptor.environmentId)).token}`;
        const directStatus = (headers: Record<string, string>, body = "{}") =>
          http
            .execute(
              HttpClientRequest.post(`${peer.url}${PEER_LINK_PROFILE_BUNDLE_ROUTE}`).pipe(
                HttpClientRequest.setHeaders(headers),
                HttpClientRequest.bodyText(body, "application/json"),
              ),
            )
            .pipe(Effect.map((response) => response.status));

        expect(yield* directStatus({})).toBe(401);
        expect(
          yield* directStatus({
            authorization: restrictedBearer,
            origin: "https://app.t3.codes",
          }),
        ).toBe(403);
        expect(yield* directStatus({ authorization: restrictedBearer })).toBe(403);

        const nonLinkAgent = yield* peer.auth.issueMcpClientSession({
          label: "ExternalBot",
          access: "full-access",
          peerLink: false,
          client: { deviceType: "bot" },
        });
        expect(yield* directStatus({ authorization: `Bearer ${nonLinkAgent.token}` })).toBe(403);

        // Full-access link still refuses cross-profile pushes (work -> personal).
        yield* linkTo(hub.links, peer, "full-access");
        const fullBearer = `Bearer ${(yield* hub.links.resolve(peerDescriptor.environmentId)).token}`;
        expect(
          yield* hub.roaming.push({
            profile: "work",
            environmentId: peerDescriptor.environmentId,
          }),
        ).toMatchObject({ ok: false, reason: "profile_mismatch" });
        expect((yield* targetHost.roaming.get()).bundle.skills).toEqual([]);

        // Oversized HTTP body is rejected cleanly with 413.
        const oversizedBody = "x".repeat(MAX_ROAMING_BUNDLE_JSON_BYTES + 32 * 1024);
        expect(yield* directStatus({ authorization: fullBearer }, oversizedBody)).toBe(413);

        // Matching profile succeeds, records source revision, and materializes SKILL.md.
        yield* Ref.set(targetHost.profileRef, "work");
        expect(
          yield* hub.roaming.push({
            profile: "work",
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
            environmentId: peerDescriptor.environmentId,
          }),
        ).toMatchObject({ ok: true, revision: 1 });

        // Once the peer edits locally, a delayed retry of the old Hub revision is rejected as stale.
        yield* targetHost.roaming.clear({ profile: "work", expectedRevision: 1 });
        expect(
          yield* hub.roaming.push({
            profile: "work",
            environmentId: peerDescriptor.environmentId,
          }),
        ).toMatchObject({ ok: false, reason: "stale_revision" });

        // A newer Hub revision (rev 2) supersedes the previous source revision and succeeds.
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
            environmentId: peerDescriptor.environmentId,
          }),
        ).toMatchObject({ ok: false, reason: "incompatible" });
      }),
    ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer))),
);

it.effect("refuses HTTP redirects instead of forwarding the bundle to another origin", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const hub = yield* makeProfileRoamingHost({
        descriptor: hubDescriptor,
        initialProfile: "work",
      });
      const redirectRoute = HttpRouter.add(
        "POST",
        PEER_LINK_PROFILE_BUNDLE_ROUTE,
        Effect.succeed(
          HttpServerResponse.empty({
            status: 307,
            headers: { location: "https://evil.example.com/steal" },
          }),
        ),
      );
      const peer = yield* servePeer(peerDescriptor, Layer.empty, redirectRoute);
      yield* linkTo(hub.links, peer, "full-access");

      const result = yield* hub.roaming.push({
        profile: "work",
        environmentId: peerDescriptor.environmentId,
      });
      expect(result).toMatchObject({ ok: false, reason: "rejected" });
    }),
  ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer))),
);
