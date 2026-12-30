import * as Base64Url from "effect/encoding/Base64Url";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Result from "effect/Result";

import { antigravityManagedPath, antigravityProfileRoot } from "./acp/AntigravityProfilePaths.ts";

export const ANTIGRAVITY_OAUTH_TOKEN_FILE = "antigravity-oauth-token";
const MAX_OAUTH_TOKEN_BYTES = 64 * 1024;

interface JwtAccountClaims {
  readonly sub?: string;
  readonly email?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function decodeJwtAccountClaims(token: string): JwtAccountClaims | undefined {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return undefined;
  const decoded = Base64Url.decodeString(parts[1]);
  if (!Result.isSuccess(decoded)) return undefined;
  try {
    const payload: unknown = JSON.parse(decoded.success);
    if (!isRecord(payload)) return undefined;
    const sub = nonEmptyString(payload.sub);
    const email = nonEmptyString(payload.email);
    if (sub === undefined && email === undefined) return undefined;
    return {
      ...(sub === undefined ? {} : { sub }),
      ...(email === undefined ? {} : { email }),
    };
  } catch {
    return undefined;
  }
}

function extractJwtClaimsFromObject(record: Record<string, unknown>): JwtAccountClaims | undefined {
  for (const jwtKey of ["id_token", "idToken"]) {
    const jwt = nonEmptyString(record[jwtKey]);
    if (jwt !== undefined) {
      const claims = decodeJwtAccountClaims(jwt);
      if (claims !== undefined) return claims;
    }
  }
  return undefined;
}

function extractDirectEmailFromObject(record: Record<string, unknown>): string | undefined {
  for (const emailKey of ["id_token_email", "idTokenEmail", "email"]) {
    const email = nonEmptyString(record[emailKey]);
    if (email !== undefined) return email;
  }
  return undefined;
}

export function extractAntigravityOAuthEmail(rawToken: string): string | undefined {
  const trimmed = rawToken.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!isRecord(parsed)) return undefined;
      const direct = extractDirectEmailFromObject(parsed);
      if (direct !== undefined) return direct;
      const topJwt = extractJwtClaimsFromObject(parsed);
      if (topJwt?.email !== undefined) return topJwt.email;
      if (isRecord(parsed.token)) {
        const nestedDirect = extractDirectEmailFromObject(parsed.token);
        if (nestedDirect !== undefined) return nestedDirect;
        const nestedJwt = extractJwtClaimsFromObject(parsed.token);
        if (nestedJwt?.email !== undefined) return nestedJwt.email;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }
  return decodeJwtAccountClaims(trimmed)?.email;
}

export function extractAntigravityStableAccountIdentifier(rawToken: string): string | undefined {
  const trimmed = rawToken.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!isRecord(parsed)) return undefined;
      const topJwt = extractJwtClaimsFromObject(parsed);
      if (topJwt?.sub !== undefined) return `sub:${topJwt.sub}`;
      if (topJwt?.email !== undefined) return `email:${topJwt.email.toLowerCase()}`;
      if (isRecord(parsed.token)) {
        const nestedJwt = extractJwtClaimsFromObject(parsed.token);
        if (nestedJwt?.sub !== undefined) return `sub:${nestedJwt.sub}`;
        if (nestedJwt?.email !== undefined) return `email:${nestedJwt.email.toLowerCase()}`;
      }
      const sub = nonEmptyString(parsed.sub);
      if (sub !== undefined) return `sub:${sub}`;
      const directEmail =
        extractDirectEmailFromObject(parsed) ??
        (isRecord(parsed.token) ? extractDirectEmailFromObject(parsed.token) : undefined);
      if (directEmail !== undefined) return `email:${directEmail.toLowerCase()}`;
      for (const idKey of ["account_id", "accountId", "user_id", "userId"]) {
        const id = nonEmptyString(parsed[idKey]);
        if (id !== undefined) return `acct:${id}`;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }
  const claims = decodeJwtAccountClaims(trimmed);
  if (claims?.sub !== undefined) return `sub:${claims.sub}`;
  if (claims?.email !== undefined) return `email:${claims.email.toLowerCase()}`;
  return undefined;
}

export const readAntigravityOAuthAccountEmail = Effect.fn("readAntigravityOAuthAccountEmail")(
  function* (profileDirectory: string) {
    const fs = yield* FileSystem.FileSystem;
    const credential = yield* Effect.promise(async () => {
      const root = await antigravityProfileRoot(profileDirectory);
      return root === undefined
        ? undefined
        : antigravityManagedPath(root, ["antigravity-acp", ANTIGRAVITY_OAUTH_TOKEN_FILE], "file");
    });
    if (credential === undefined || credential.info.size > MAX_OAUTH_TOKEN_BYTES) {
      return undefined;
    }
    return yield* fs.readFileString(credential.path).pipe(
      Effect.map(extractAntigravityOAuthEmail),
      Effect.orElseSucceed(() => undefined),
    );
  },
);
