import { describe, expect, it } from "@effect/vitest";

import {
  containsKnownSecret,
  isSensitiveHeaderAttribute,
  REDACTED_SECRET,
  scrubSecrets,
} from "./secretScrubber.ts";

interface LeakMatrixCase {
  readonly category: string;
  readonly input: string;
  readonly secret: string;
  readonly options?: { readonly json?: boolean };
}

// All secrets below are synthetic RFC 5737 / canary placeholders (never real credentials or hosts).
const SYNTHETIC_GITHUB_PAT = ["ghp", "CanaryToken1234567890abcdefABCDEF1234"].join("_");
const SYNTHETIC_AWS_KEY = ["AKIA", "CANARY7EXAMPLE12"].join("");
const SYNTHETIC_GOOGLE_KEY = ["AIzaSy", "CanaryKey0123456789abcdefghijkLMN"].join("");
const SYNTHETIC_ALIYUN_KEY = ["LTAI", "CanaryAliyunKey12345"].join("");
const SYNTHETIC_TENCENT_KEY = ["AKID", "CanaryTencentSecretId12345678901"].join("");
const SYNTHETIC_JWT = [
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
  "eyJzdWIiOiJjYW5hcnktdXNlciIsImlzcyI6ImNhbmFyeS1jb3JwLmludmFsaWQifQ",
  "CanarySig_0123456789abcdefABCDEF",
].join(".");
const SYNTHETIC_BEARER = "canary_opaque_bearer_token_9f8e7d6c5b4a";
const SYNTHETIC_HIGH_ENTROPY = "k9M2pQ7vX4zB8nR1tW6yC3fH5jL0sD9g";
const SYNTHETIC_OPENAI_KEY = ["sk-proj-", "CanaryOpenAiKey9876543210abcdef"].join("");
const SYNTHETIC_ANTHROPIC_KEY = ["sk-ant-api03-", "CanaryAnthropicKey0123456789abcd"].join("");
const SYNTHETIC_B64_SINGLE = Buffer.from(`token=${SYNTHETIC_GITHUB_PAT}`, "utf8").toString(
  "base64",
);
const SYNTHETIC_B64_DOUBLE = Buffer.from(SYNTHETIC_B64_SINGLE, "utf8").toString("base64");

const LEAK_MATRIX: ReadonlyArray<LeakMatrixCase> = [
  {
    category: "cf-connecting-ip (raw header)",
    input: "cf-connecting-ip: 198.51.100.42",
    secret: "198.51.100.42",
  },
  {
    category: "cf-connecting-ip (JSON header)",
    input: JSON.stringify({ "cf-connecting-ip": "198.51.100.42" }),
    secret: "198.51.100.42",
    options: { json: true },
  },
  {
    category: "cf-ipcountry (raw & JSON header)",
    input: 'cf-ipcountry: ZZ\n{"http.request.header.cf-ipcountry":"ZZ"}',
    secret: "ZZ",
  },
  {
    category: "x-forwarded-for (raw header)",
    input: "X-Forwarded-For: 198.51.100.42, 203.0.113.7",
    secret: "198.51.100.42",
  },
  {
    category: "accept-language (raw header)",
    input: "Accept-Language: zh-CN,zh;q=0.9,en-US;q=0.8",
    secret: "zh-CN",
  },
  {
    category: "user-agent (raw header)",
    input: "User-Agent: CanaryBrowser/9.0 (CanaryOS 14.2; arm64)",
    secret: "CanaryBrowser/9.0",
  },
  {
    category: "Bearer opaque token",
    input: `request failed with header Bearer ${SYNTHETIC_BEARER}`,
    secret: SYNTHETIC_BEARER,
  },
  {
    category: "JWT token",
    input: `session_jwt=${SYNTHETIC_JWT}`,
    secret: SYNTHETIC_JWT,
  },
  {
    category: "GitHub PAT (ghp_)",
    input: `GITHUB_PAT=${SYNTHETIC_GITHUB_PAT}`,
    secret: SYNTHETIC_GITHUB_PAT,
  },
  {
    category: "AWS Access Key (AKIA)",
    input: `aws_access_key_id=${SYNTHETIC_AWS_KEY}`,
    secret: SYNTHETIC_AWS_KEY,
  },
  {
    category: "Google API key (AIzaSy)",
    input: `GOOGLE_API_KEY=${SYNTHETIC_GOOGLE_KEY}`,
    secret: SYNTHETIC_GOOGLE_KEY,
  },
  {
    category: "Alibaba Cloud AccessKey (LTAI)",
    input: `ALIBABA_CLOUD_ACCESS_KEY_ID=${SYNTHETIC_ALIYUN_KEY}`,
    secret: SYNTHETIC_ALIYUN_KEY,
  },
  {
    category: "Tencent Cloud SecretId (AKID)",
    input: `TENCENTCLOUD_SECRET_ID=${SYNTHETIC_TENCENT_KEY}`,
    secret: SYNTHETIC_TENCENT_KEY,
  },
  {
    category: "PEM private key block",
    input: [
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEACanaryKeyMaterial0123456789abcdef==",
      "-----END RSA PRIVATE KEY-----",
    ].join("\n"),
    secret: "CanaryKeyMaterial0123456789abcdef",
  },
  {
    category: "PostgreSQL connection string with password",
    input: "postgres://canary_user:CanaryPgPass9876!@canary-db.internal.test:5432/app",
    secret: "CanaryPgPass9876!",
  },
  {
    category: "MySQL connection string with password",
    input: "mysql://canary_user:CanaryMysqlPass5432!@canary-db.internal.test:3306/app",
    secret: "CanaryMysqlPass5432!",
  },
  {
    category: "Redis connection string with password",
    input: "redis://default:CanaryRedisPass1357!@canary-cache.internal.test:6379/0",
    secret: "CanaryRedisPass1357!",
  },
  {
    category: "High-entropy synthetic API key assignment",
    input: `canary_api_key="${SYNTHETIC_HIGH_ENTROPY}"`,
    secret: SYNTHETIC_HIGH_ENTROPY,
  },
  {
    category: "OpenAI & Anthropic synthetic keys",
    input: `openai=${SYNTHETIC_OPENAI_KEY} anthropic=${SYNTHETIC_ANTHROPIC_KEY}`,
    secret: SYNTHETIC_ANTHROPIC_KEY,
  },
  {
    category: "Base64 single-layer encoded GitHub PAT",
    input: `encoded=${SYNTHETIC_B64_SINGLE}`,
    secret: SYNTHETIC_B64_SINGLE,
  },
  {
    category: "Base64 double-layer encoded GitHub PAT",
    input: `nested=${SYNTHETIC_B64_DOUBLE}`,
    secret: SYNTHETIC_B64_DOUBLE,
  },
  {
    category: "URL query secret parameter",
    input:
      "https://api.canary-corp.invalid/v1/export?access_token=canary_query_secret_98765&page=1",
    secret: "canary_query_secret_98765",
  },
];

interface BenignCorpusCase {
  readonly label: string;
  readonly sample: string;
}

const BENIGN_CORPUS: ReadonlyArray<BenignCorpusCase> = [
  {
    label: "TypeScript interface definition",
    sample:
      "export interface WorkspacePolicy { readonly projectId: string; readonly readOnly: boolean; }",
  },
  {
    label: "TypeScript Effect.gen service method",
    sample:
      "const load = Effect.fn('Policy.load')(function* (id: string) { return yield* repo.get(id); });",
  },
  {
    label: "TypeScript React hook state",
    sample: "const [selectedTab, setSelectedTab] = useState<'overview' | 'settings'>('overview');",
  },
  {
    label: "TypeScript Schema.Struct codec",
    sample:
      "const Entry = Schema.Struct({ id: Schema.String, count: Schema.Number, active: Schema.Boolean });",
  },
  {
    label: "TypeScript async fetch without credentials",
    sample:
      "const res = await fetch('https://api.canary-corp.invalid/v1/health', { method: 'GET' });",
  },
  {
    label: "Rust function signature with Result",
    sample:
      "pub fn parse_manifest(input: &str) -> Result<Manifest, ParseError> { serde_json::from_str(input) }",
  },
  {
    label: "Rust derive macro and struct",
    sample:
      "#[derive(Debug, Clone, PartialEq, Eq)]\npub struct RunnerConfig { pub max_jobs: usize }",
  },
  {
    label: "Rust trait impl with lifetime",
    sample:
      "impl<'a> Iterator for ChunkScanner<'a> { type Item = &'a [u8]; fn next(&mut self) -> Option<Self::Item> { None } }",
  },
  {
    label: "Rust tokio select snippet",
    sample: "tokio::select! { _ = shutdown.recv() => break, msg = rx.recv() => handle(msg).await }",
  },
  {
    label: "Rust Cargo.toml dependency entry",
    sample: 'serde = { version = "1.0.219", features = ["derive"] }',
  },
  {
    label: "Git commit SHA-1 (40 hex chars)",
    sample: "commit aca7ac4518f24736bcd8a03a7cc0dd50af15d1e8 merged cleanly",
  },
  {
    label: "Git / artifact SHA-256 digest (64 hex chars)",
    sample: "sha256: e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  },
  {
    label: "UUID v4 identifier",
    sample: "threadId: 550e8400-e29b-41d4-a716-446655440000",
  },
  {
    label: "UUID v7 action identifier",
    sample: "actionId: 0194f3a2-7b1c-7d2e-9a4b-123456789abc",
  },
  {
    label: "Ordinary HTTPS documentation URL",
    sample: "https://docs.canary-corp.invalid/guides/workspace-isolation?page=2&lang=en#overview",
  },
  {
    label: "Ordinary Git repository URL without credentials",
    sample: "https://github.com/pudding240611/zxcz-code/pull/500",
  },
  {
    label: "Ordinary WebSocket URL without query secrets",
    sample: "wss://hub.canary-corp.invalid/ws/v2/stream?protocol=2025-03-26",
  },
  {
    label: "Placeholder API key YOUR_API_KEY_HERE",
    sample: 'example_key = "YOUR_API_KEY_HERE"',
  },
  {
    label: "Placeholder password changeme",
    sample: 'database_password = "changeme_before_production"',
  },
  {
    label: "Placeholder token example_token",
    sample: 'auth_token="example_token_for_documentation_only"',
  },
  {
    label: "Tailwind CSS utility class list",
    sample:
      'className="flex items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-950/80 px-4 py-2 text-sm font-medium"',
  },
  {
    label: "CSS custom properties block",
    sample:
      ":root { --surface-primary: #0f172a; --radius-panel: 0.75rem; --font-mono: ui-monospace; }",
  },
  {
    label: "CSS media query rule",
    sample: "@media (prefers-reduced-motion: reduce) { .transition-all { transition: none; } }",
  },
  {
    label: "npm package name and semver range",
    sample: '"@effect/platform-node": "^0.80.1-beta.2"',
  },
  {
    label: "pnpm workspace package specifier",
    sample: '"@t3tools/shared": "workspace:*", "vitest": "4.0.0"',
  },
  {
    label: "SemVer release tag with build metadata",
    sample: "release v0.1.14+build.20261230.1 verified",
  },
  {
    label: "JSON Schema $ref pointer",
    sample:
      '{"$schema":"https://json-schema.org/draft/2020-12/schema","$ref":"#/definitions/ServerSettings"}',
  },
  {
    label: "JSONPath expression",
    sample: "$.projectSettingsOverrides['project:demo'].disallowedProviders[0]",
  },
  {
    label: "OpenAPI REST path template",
    sample: "GET /api/v1/environments/{environmentId}/projects/{projectId}/threads",
  },
  {
    label: "Short ordinary Base64 string (Hello World)",
    sample: "greeting_b64 = SGVsbG8gV29ybGQ=",
  },
  {
    label: "Short ordinary Base64 string (canary-data)",
    sample: "payload_b64 = Y2FuYXJ5LWRhdGE=",
  },
  {
    label: "Vitest assertion snippet",
    sample: "expect(verdict).toEqual({ decision: 'allow', projectId: 'project:demo' });",
  },
  {
    label: "SQL read-only query without credentials",
    sample:
      "SELECT project_id, title FROM projection_projects WHERE archived_at IS NULL ORDER BY updated_at DESC LIMIT 20;",
  },
  {
    label: "Conventional commit message",
    sample: "test(privacy): add offline privacy canary regression corpus for secretScrubber",
  },
  {
    label: "Long TypeScript constant and function identifiers",
    sample: "DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER.getWorkspaceEnvironmentProfileDescriptor()",
  },
  {
    label: "ISO-8601 timestamp and RFC 5737 doc IP in plain prose",
    sample: "2026-12-30T00:00:00Z documentation example host 198.51.100.1 responded 200 OK",
  },
];

describe("privacy canary corpus (secretScrubber)", () => {
  it("covers at least 15 distinct leak categories and redacts 100% of them idempotently", () => {
    expect(LEAK_MATRIX.length).toBeGreaterThanOrEqual(15);

    for (const testCase of LEAK_MATRIX) {
      const scrubbed = scrubSecrets(testCase.input, testCase.options);
      expect(scrubbed, `expected secret to be removed for [${testCase.category}]`).not.toContain(
        testCase.secret,
      );
      expect(scrubbed, `expected redaction marker for [${testCase.category}]`).toContain(
        REDACTED_SECRET,
      );
      expect(
        scrubSecrets(scrubbed, testCase.options),
        `expected idempotent scrubbing for [${testCase.category}]`,
      ).toBe(scrubbed);
    }
  });

  it("classifies fingerprint and credential HTTP headers as sensitive attributes", () => {
    for (const header of [
      "cf-connecting-ip",
      "cf-ipcountry",
      "x-forwarded-for",
      "accept-language",
      "user-agent",
      "authorization",
      "http.request.header.cf-connecting-ip",
      "http.request.header.x-forwarded-for",
      "http.request.header.accept-language",
      "http.request.header.user-agent",
    ]) {
      expect(isSensitiveHeaderAttribute(header), header).toBe(true);
    }
    expect(isSensitiveHeaderAttribute("content-type")).toBe(false);
    expect(isSensitiveHeaderAttribute("accept")).toBe(false);
  });

  it("detects plaintext and multi-layer Base64 known secrets via containsKnownSecret", () => {
    expect(containsKnownSecret(SYNTHETIC_GITHUB_PAT)).toBe(true);
    expect(containsKnownSecret(SYNTHETIC_AWS_KEY)).toBe(true);
    expect(containsKnownSecret(SYNTHETIC_GOOGLE_KEY)).toBe(true);
    expect(containsKnownSecret(SYNTHETIC_ALIYUN_KEY)).toBe(true);
    expect(containsKnownSecret(SYNTHETIC_TENCENT_KEY)).toBe(true);
    expect(containsKnownSecret(SYNTHETIC_JWT)).toBe(true);
    expect(containsKnownSecret(SYNTHETIC_B64_SINGLE)).toBe(true);
    expect(containsKnownSecret(SYNTHETIC_B64_DOUBLE)).toBe(true);
  });

  it("produces zero false positives across >= 30 benign code, config, and prose samples", () => {
    expect(BENIGN_CORPUS.length).toBeGreaterThanOrEqual(30);

    for (const item of BENIGN_CORPUS) {
      const scrubbed = scrubSecrets(item.sample);
      expect(scrubbed, `false positive on benign sample [${item.label}]`).toBe(item.sample);
      expect(scrubbed, `unexpected redaction marker on [${item.label}]`).not.toContain(
        REDACTED_SECRET,
      );
      expect(containsKnownSecret(item.sample), `containsKnownSecret FP on [${item.label}]`).toBe(
        false,
      );
    }
  });
});

it("redacts mixed and nested encoded canaries without altering ordinary source literals", () => {
  const escaped = "%67hp_" + SYNTHETIC_GITHUB_PAT.slice(4);
  const nested = Buffer.from(Buffer.from(SYNTHETIC_GITHUB_PAT).toString("hex")).toString("base64");
  const benign =
    "yyyy-mm-dd=2026-12-29; version=2.1.332; artifact=0123456789abcdef0123456789abcdef";
  expect(scrubSecrets(escaped + "\n" + nested + "\n" + benign)).toBe(
    REDACTED_SECRET + "\n" + REDACTED_SECRET + "\n" + benign,
  );
});
