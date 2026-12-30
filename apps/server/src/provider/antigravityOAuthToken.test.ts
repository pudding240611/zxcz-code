import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  ANTIGRAVITY_OAUTH_TOKEN_FILE,
  extractAntigravityOAuthEmail,
  extractAntigravityStableAccountIdentifier,
  readAntigravityOAuthAccountEmail,
} from "./antigravityOAuthToken.ts";

function makeJwt(payload: Record<string, unknown>): string {
  return `${Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url")}.${Buffer.from(
    JSON.stringify(payload),
  ).toString("base64url")}.sig`;
}

describe("antigravityOAuthToken", () => {
  it("extracts email and stable identifier from native agy CLI token JSON", () => {
    const raw = JSON.stringify({
      token: {
        access_token: "access",
        refresh_token: "refresh",
        expires_in: 3599,
        token_type: "Bearer",
      },
      auth_method: "consumer",
      id_token_email: "  Alice@Gmail.com  ",
    });

    expect(extractAntigravityOAuthEmail(raw)).toBe("Alice@Gmail.com");
    expect(extractAntigravityStableAccountIdentifier(raw)).toBe("email:alice@gmail.com");
  });

  it("extracts email and prefers sub from top-level and nested JWT id_token", () => {
    const topLevel = JSON.stringify({
      id_token: makeJwt({ sub: "google-sub-1", email: "top@example.com" }),
    });
    expect(extractAntigravityOAuthEmail(topLevel)).toBe("top@example.com");
    expect(extractAntigravityStableAccountIdentifier(topLevel)).toBe("sub:google-sub-1");

    const nested = JSON.stringify({
      token: {
        id_token: makeJwt({ sub: "google-sub-2", email: "nested@example.com" }),
      },
    });
    expect(extractAntigravityOAuthEmail(nested)).toBe("nested@example.com");
    expect(extractAntigravityStableAccountIdentifier(nested)).toBe("sub:google-sub-2");
  });

  it("returns undefined for malformed or empty token payloads", () => {
    expect(extractAntigravityOAuthEmail("")).toBeUndefined();
    expect(extractAntigravityOAuthEmail("{not json")).toBeUndefined();
    expect(extractAntigravityStableAccountIdentifier("{}")).toBeUndefined();
  });
});

it.layer(NodeServices.layer)("readAntigravityOAuthAccountEmail", (it) => {
  it.effect("reads id_token_email from the managed profile token file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-oauth-token-" });
      const acpDir = path.join(profileDir, "antigravity-acp");
      yield* fs.makeDirectory(acpDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(acpDir, ANTIGRAVITY_OAUTH_TOKEN_FILE),
        JSON.stringify({
          token: { access_token: "access" },
          auth_method: "consumer",
          id_token_email: "profile@gmail.com",
        }),
      );

      expect(yield* readAntigravityOAuthAccountEmail(profileDir)).toBe("profile@gmail.com");
    }),
  );

  it.effect("returns undefined when the token file is missing or symlinked", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-oauth-symlink-" });
      const profileDir = path.join(root, "profile");
      const acpDir = path.join(profileDir, "antigravity-acp");
      yield* fs.makeDirectory(acpDir, { recursive: true });

      expect(yield* readAntigravityOAuthAccountEmail(profileDir)).toBeUndefined();

      const externalFile = path.join(root, "external-token");
      yield* fs.writeFileString(
        externalFile,
        JSON.stringify({ id_token_email: "escaped@gmail.com" }),
      );
      yield* fs.symlink(externalFile, path.join(acpDir, ANTIGRAVITY_OAUTH_TOKEN_FILE));

      expect(yield* readAntigravityOAuthAccountEmail(profileDir)).toBeUndefined();
    }),
  );
});
