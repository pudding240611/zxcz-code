import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentProfileId,
  isValidNonSecretMcpUrl,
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
    const envLayer = Layer.mock(ServerEnvironment.ServerEnvironment)({
      getDescriptor: Effect.succeed(input.descriptor),
    });
    const linking = yield* layerLinkingEnvironment(input.descriptor).pipe(Layer.build);
    const roamingLayer = ProfileRoamingService.layer.pipe(
      Layer.provide(settingsLayer),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(configLayer),
      Layer.provide(envLayer),
    );
    const roamingContext = yield* Layer.build(roamingLayer);
    const roaming = yield* ProfileRoamingService.ProfileRoamingService.pipe(
      Effect.provide(roamingContext),
    );
    const links = yield* PeerLinks.PeerLinks.pipe(Effect.provide(linking));
    return {
      profileRef,
      settingsLayer,
      roamingLayer: Layer.succeedContext(roamingContext),
      roaming,
      links,
    };
  });

it("validates non-secret MCP template URLs strictly", () => {
  expect(isValidNonSecretMcpUrl("https://mcp.example.com/sse")).toBe(true);
  expect(isValidNonSecretMcpUrl("http://127.0.0.1:8080/mcp")).toBe(true);
  expect(isValidNonSecretMcpUrl("http://localhost:3773/mcp")).toBe(true);

  expect(isValidNonSecretMcpUrl("http://mcp.example.com/sse")).toBe(false);
  expect(isValidNonSecretMcpUrl("https://user:pass@mcp.example.com/sse")).toBe(false);
  expect(isValidNonSecretMcpUrl("https://mcp.example.com/sse?api_key=abc")).toBe(false);
  expect(isValidNonSecretMcpUrl("https://mcp.example.com/sse?token=abc")).toBe(false);
  expect(isValidNonSecretMcpUrl("https://mcp.example.com/sse#secret")).toBe(false);

  const duplicate = decodeSaveInput({
    skills: [
      { slug: "dup", title: "A", description: "", content: "# A" },
      { slug: "dup", title: "B", description: "", content: "# B" },
    ],
    mcpTemplates: [],
  });
  expect(duplicate._tag).toBe("None");
});

it.effect("isolates bundles by active profile and materializes/cleans skill files", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const host = yield* makeProfileRoamingHost({ descriptor: hubDescriptor });

      const initial = yield* host.roaming.get();
      expect(initial.bundle.profile).toBe("personal");
      expect(initial.bundle.revision).toBe(0);
      expect(initial.bundle.skills).toEqual([]);

      const saved = yield* host.roaming.save({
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
      const skillFile = path.join(saved.skillsDirectory, "deploy-check", "SKILL.md");
      expect(yield* fs.exists(skillFile)).toBe(true);
      const materialized = yield* fs.readFileString(skillFile);
      expect(materialized).toContain('name: "deploy-check"');
      expect(materialized).toContain("Always verify SHA-256.");

      // Switching profile isolates roaming state cleanly without deleting personal skills.
      yield* Ref.set(host.profileRef, "work");
      const workState = yield* host.roaming.get();
      expect(workState.bundle.profile).toBe("work");
      expect(workState.bundle.skills).toEqual([]);
      expect(workState.bundle.mcpTemplates).toEqual([]);

      yield* Ref.set(host.profileRef, "personal");
      const personalAgain = yield* host.roaming.get();
      expect(personalAgain.bundle.skills).toHaveLength(1);

      const cleared = yield* host.roaming.clear();
      expect(cleared.bundle.skills).toEqual([]);
      expect(cleared.bundle.mcpTemplates).toEqual([]);
      expect(yield* fs.exists(skillFile)).toBe(false);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("pushes bundles from Hub to peer with profile, access, and capability enforcement", () =>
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

      // Lower-access link is refused both on Hub preflight and directly on the peer route.
      yield* linkTo(hub.links, peer, "approval-required");
      const restrictedPush = yield* hub.roaming.push({
        environmentId: peerDescriptor.environmentId,
      });
      expect(restrictedPush).toMatchObject({ ok: false, reason: "insufficient_access" });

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
          .pipe(
            Effect.flatMap((response) =>
              response.text.pipe(
                Effect.orElseSucceed(() => ""),
                Effect.map((text) => ({ status: response.status, text })),
              ),
            ),
          );

      expect(yield* directStatus({})).toMatchObject({ status: 401 });
      expect(
        yield* directStatus({
          authorization: restrictedBearer,
          origin: "https://app.t3.codes",
        }),
      ).toMatchObject({ status: 403 });
      expect(yield* directStatus({ authorization: restrictedBearer })).toMatchObject({
        status: 403,
      });

      const nonLinkAgent = yield* peer.auth.issueMcpClientSession({
        label: "ExternalBot",
        access: "full-access",
        peerLink: false,
        client: { deviceType: "bot" },
      });
      expect(yield* directStatus({ authorization: `Bearer ${nonLinkAgent.token}` })).toMatchObject({
        status: 403,
      });

      // Full-access link still refuses cross-profile pushes (work -> personal).
      yield* linkTo(hub.links, peer, "full-access");
      const mismatchPush = yield* hub.roaming.push({
        environmentId: peerDescriptor.environmentId,
      });
      expect(mismatchPush).toMatchObject({ ok: false, reason: "profile_mismatch" });
      expect((yield* targetHost.roaming.get()).bundle.skills).toEqual([]);

      // Matching profile succeeds, persists provenance, and materializes SKILL.md on the peer.
      yield* Ref.set(targetHost.profileRef, "work");
      const okPush = yield* hub.roaming.push({
        environmentId: peerDescriptor.environmentId,
      });
      expect(okPush).toEqual({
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
      });
      expect(peerState.bundle.skills).toHaveLength(1);
      expect(peerState.bundle.mcpTemplates).toHaveLength(1);
      expect(
        yield* fs.exists(path.join(peerState.skillsDirectory, "code-review", "SKILL.md")),
      ).toBe(true);

      // Legacy peer without profileRoaming capability is refused before sending HTTP.
      yield* Ref.set(peer.descriptor, {
        ...peerDescriptor,
        capabilities: {
          ...peerDescriptor.capabilities,
          profileRoaming: false,
        },
      });
      const legacyPush = yield* hub.roaming.push({
        environmentId: peerDescriptor.environmentId,
      });
      expect(legacyPush).toMatchObject({ ok: false, reason: "incompatible" });
    }),
  ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer))),
);
