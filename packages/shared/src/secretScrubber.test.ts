import { describe, expect, it } from "@effect/vitest";

import {
  isSensitiveHeaderAttribute,
  REDACTED_SECRET,
  scrubSecrets,
  scrubUrlQuerySecrets,
  WEBCODEX_PAIR_TOKEN_RE,
  WEBCODEX_PAT_TOKEN_RE,
} from "./secretScrubber.ts";

describe("secretScrubber", () => {
  it("redacts common API, GitHub, Slack, AWS, JWT, and Bearer tokens", () => {
    const openaiKey = "sk-proj-" + "abc123DEF456ghi789JKL012mno345";
    const anthropicKey = "sk-ant-" + "api03-abcdefghijklmnop1234567890";
    const stripeKey = ["sk", "live", "51AbCdEfGhIjKlMnOpQrStUvWx"].join("_");
    const githubPat = "ghp_" + "1234567890abcdefABCDEF1234567890abcd";
    const githubOauth = "gho_" + "1234567890abcdefABCDEF1234567890abcd";
    const githubServer = "ghs_" + "1234567890abcdefABCDEF1234567890abcd";
    const githubFine = "github_pat_" + "11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz123456";
    const slackBot = "xoxb-" + "123456789012-1234567890123-AbCdEfGhIjKlMnOpQrStUvWx";
    const slackUser = "xoxp-" + "123456789012-1234567890123-987654321098-abcdef123456";
    const awsAccessKey = "AKIA" + "IOSFODNN7EXAMPLE";
    const awsSecretKey = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
    const jwt =
      "eyJ" +
      "hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const bearerOpaque = "opaque_session_token_987654321";
    const wcPat = ["wc", "pat", "abc123DEF456ghi789"].join("_");
    const wcPair = ["wc", "pair", "pairCode9876543210"].join("_");
    const wcAgent = ["wc", "agent", "agentSecret12345678"].join("_");
    const googleApiKey = ["AIza", "SyDaGmWKa4JsXZ", "8Hj7X", "n8K2mPq9R4vT7wY1"].join("");
    const xaiKey = ["xai", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("-");

    const input = [
      `openai=${openaiKey}`,
      `anthropic=${anthropicKey}`,
      `stripe=${stripeKey}`,
      `ghp=${githubPat}`,
      `gho=${githubOauth}`,
      `ghs=${githubServer}`,
      `pat=${githubFine}`,
      `slackBot=${slackBot}`,
      `slackUser=${slackUser}`,
      `AWS_ACCESS_KEY_ID=${awsAccessKey}`,
      `AWS_SECRET_ACCESS_KEY=${awsSecretKey}`,
      `jwt=${jwt}`,
      `header=Bearer ${bearerOpaque}`,
      `lowerHeader=bearer ${bearerOpaque}`,
      `upperHeader=BEARER ${bearerOpaque}`,
      `wcPat=${wcPat}.`,
      `wcPair=${wcPair}`,
      `wcAgent=${wcAgent}`,
      `google=${googleApiKey}`,
      `xai=${xaiKey}`,
    ].join("\n");

    const scrubbed = scrubSecrets(input);

    for (const secret of [
      openaiKey,
      anthropicKey,
      stripeKey,
      githubPat,
      githubOauth,
      githubServer,
      githubFine,
      slackBot,
      slackUser,
      awsAccessKey,
      awsSecretKey,
      jwt,
      bearerOpaque,
      wcPat,
      wcPair,
      wcAgent,
      googleApiKey,
      xaiKey,
    ]) {
      expect(scrubbed).not.toContain(secret);
    }

    expect(scrubbed).toContain(`openai=${REDACTED_SECRET}`);
    expect(scrubbed).toContain(`AWS_ACCESS_KEY_ID=${REDACTED_SECRET}`);
    expect(scrubbed).toContain(`AWS_SECRET_ACCESS_KEY=${REDACTED_SECRET}`);
    expect(scrubbed).toContain(`header=Bearer ${REDACTED_SECRET}`);
    expect(scrubbed).toContain(`lowerHeader=bearer ${REDACTED_SECRET}`);
    expect(scrubbed).toContain(`upperHeader=BEARER ${REDACTED_SECRET}`);
    expect(scrubbed).toContain(`wcPat=${REDACTED_SECRET}.`);
    expect(scrubbed).toContain(`wcPair=${REDACTED_SECRET}`);
    expect(scrubbed).toContain(`wcAgent=${REDACTED_SECRET}`);
    expect(scrubbed).toContain(`google=${REDACTED_SECRET}`);
    expect(scrubbed).toContain(`xai=${REDACTED_SECRET}`);
    expect(scrubSecrets(scrubbed)).toBe(scrubbed);
  });

  it("redacts PEM private key blocks and standalone BEGIN PRIVATE KEY markers", () => {
    const rawPem = [
      "before",
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7Mhgw",
      "b9u8l2k3j4h5g6f7d8s9a0p1o2i3u4y5t6r7e8w9q0==",
      "-----END RSA PRIVATE KEY-----",
      "after",
    ].join("\n");

    expect(scrubSecrets(rawPem)).toBe(`before\n${REDACTED_SECRET}\nafter`);

    const jsonPem = JSON.stringify({ key: rawPem });
    const scrubbedJsonPem = scrubSecrets(jsonPem);
    expect(scrubbedJsonPem).not.toContain("MIIEowIBAAKCAQEA");
    expect(scrubbedJsonPem).not.toContain("BEGIN RSA PRIVATE KEY");
    expect(JSON.parse(scrubbedJsonPem)).toEqual({ key: `before\n${REDACTED_SECRET}\nafter` });

    const standalone = "detected -----BEGIN OPENSSH PRIVATE KEY----- in buffer";
    // Unmatched BEGIN redacts to end of text so truncated key material cannot leak past it.
    expect(scrubSecrets(standalone)).toBe(`detected ${REDACTED_SECRET}`);

    const truncated =
      "-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIP5s7x9k2m4n6p8q0r2t4v6x8z0b2d4f6h8j0l2n4p6r\nstill-truncated";
    expect(scrubSecrets(truncated)).toBe(REDACTED_SECRET);

    const pgpKey = [
      "before",
      "-----BEGIN PGP PRIVATE KEY BLOCK-----",
      "Version: GnuPG v2.2",
      "Comment: https://gnupg.org/ (Alice's key)",
      "",
      "lQOYBGX1234567890abcdefghijklmnopqrstuvwxyz+/==",
      "=Ab12",
      "-----END PGP PRIVATE KEY BLOCK-----",
      "after",
    ].join("\n");
    expect(scrubSecrets(pgpKey)).toBe(`before\n${REDACTED_SECRET}\nafter`);
    expect(JSON.parse(scrubSecrets(JSON.stringify({ key: pgpKey })))).toEqual({
      key: `before\n${REDACTED_SECRET}\nafter`,
    });

    const truncatedPgp = [
      "-----BEGIN PGP PRIVATE KEY BLOCK-----",
      "Version: GnuPG v2.2",
      "Comment: https://gnupg.org/",
      "",
      "lQOYBGX1234567890abcdefghijklmnopqrstuvwxyz+/==",
      "=Ab12",
      "still-truncated",
    ].join("\n");
    expect(scrubSecrets(truncatedPgp)).toBe(REDACTED_SECRET);

    const truncatedEncryptedPem = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "Proc-Type: 4,ENCRYPTED",
      "DEK-Info: AES-128-CBC,0123456789ABCDEF0123456789ABCDEF",
      "",
      "MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7Mhgw",
      "b9u8l2k3j4h5g6f7d8s9a0p1o2i3u4y5t6r7e8w9q0==",
      "still-truncated",
    ].join("\n");
    expect(scrubSecrets(truncatedEncryptedPem)).toBe(REDACTED_SECRET);
    const scrubbedJsonTruncated = scrubSecrets(JSON.stringify({ key: truncatedEncryptedPem }));
    expect(scrubbedJsonTruncated).toBe(`{"key":"${REDACTED_SECRET}`);
    expect(scrubbedJsonTruncated).not.toContain("MIIEowIBAAKCAQEA");
  });

  it("redacts secret-bearing URL query parameters and userinfo while keeping safe params", () => {
    const url =
      "https://alice:hunter2@api.example.com/v1/cb?token=tok123&access_token=acc456&key=k789&sig=s012&code=c345&password=p678&clientSurface=web&page=2";
    const scrubbed = scrubSecrets(url);

    expect(scrubbed).toBe(
      `https://alice:${REDACTED_SECRET}@api.example.com/v1/cb?token=${REDACTED_SECRET}&access_token=${REDACTED_SECRET}&key=${REDACTED_SECRET}&sig=${REDACTED_SECRET}&code=${REDACTED_SECRET}&password=${REDACTED_SECRET}&clientSurface=web&page=2`,
    );
    expect(scrubSecrets(scrubbed)).toBe(scrubbed);

    const bareQuery = "access_token=abc123&clientSurface=web&sig=xyz987";
    expect(scrubUrlQuerySecrets(bareQuery)).toBe(
      `access_token=${REDACTED_SECRET}&clientSurface=web&sig=${REDACTED_SECRET}`,
    );
    expect(scrubUrlQuerySecrets(scrubUrlQuerySecrets(bareQuery))).toBe(
      `access_token=${REDACTED_SECRET}&clientSurface=web&sig=${REDACTED_SECRET}`,
    );
  });

  it("redacts sensitive header values in raw text, curl commands, JSON, and OTel arrays", () => {
    const rawHeaders = [
      "GET /api HTTP/1.1",
      "Host: example.com",
      "Authorization: Basic dXNlcjpwYXNz",
      "Cookie: session=secret-cookie-1; theme=dark",
      "CF-Access-Client-Secret: cf-secret-999",
      "Content-Type: application/json",
    ].join("\n");

    const scrubbedRaw = scrubSecrets(rawHeaders);
    expect(scrubbedRaw).toContain(`Authorization: ${REDACTED_SECRET}`);
    expect(scrubbedRaw).toContain(`Cookie: ${REDACTED_SECRET}`);
    expect(scrubbedRaw).toContain(`CF-Access-Client-Secret: ${REDACTED_SECRET}`);
    expect(scrubbedRaw).toContain("Content-Type: application/json");
    expect(scrubbedRaw).not.toContain("dXNlcjpwYXNz");
    expect(scrubbedRaw).not.toContain("secret-cookie-1");
    expect(scrubbedRaw).not.toContain("cf-secret-999");

    const jsonRecord = JSON.stringify({
      headers: {
        Authorization: "Bearer super-secret-value-123",
        Cookie: "sid=cookie-val-456",
        "CF-Access-Client-Secret": "cf-client-secret-789",
        "Content-Type": "application/json",
      },
      attributes: {
        "http.request.header.authorization": ["Basic abcdef123456"],
        "http.request.header.cookie": ["sid=otel-cookie-1"],
      },
      nestedJson: JSON.stringify({
        authorization: "Basic nested-secret-1",
        awsSecretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      }),
      curl: 'curl -H "CF-Access-Client-Secret: curl-secret-val" https://example.com',
    });

    const scrubbedJson = scrubSecrets(jsonRecord);
    const parsed = JSON.parse(scrubbedJson) as {
      headers: Record<string, string>;
      attributes: Record<string, string[]>;
      nestedJson: string;
      curl: string;
    };

    expect(parsed.headers).toEqual({
      Authorization: REDACTED_SECRET,
      Cookie: REDACTED_SECRET,
      "CF-Access-Client-Secret": REDACTED_SECRET,
      "Content-Type": "application/json",
    });
    expect(parsed.attributes).toEqual({
      "http.request.header.authorization": [REDACTED_SECRET],
      "http.request.header.cookie": [REDACTED_SECRET],
    });
    expect(JSON.parse(parsed.nestedJson)).toEqual({
      authorization: REDACTED_SECRET,
      awsSecretAccessKey: REDACTED_SECRET,
    });
    expect(parsed.curl).toBe(
      `curl -H "CF-Access-Client-Secret: ${REDACTED_SECRET}" https://example.com`,
    );

    expect(isSensitiveHeaderAttribute("http.request.header.authorization")).toBe(true);
    expect(isSensitiveHeaderAttribute("http.request.header.cf-access-client-secret")).toBe(true);
    expect(isSensitiveHeaderAttribute("http.request.header.cookie")).toBe(true);
    expect(isSensitiveHeaderAttribute("http.request.header.user-agent")).toBe(false);
  });

  it("preserves ordinary hashes, UUIDs, git SHAs, and benign identifiers", () => {
    const uuid = "9db3ea44-556b-4f2f-a0e0-4c0e21b64be0";
    const gitShaFull = "e750cdb251ae38dda5aca09518de5b1234567890";
    const gitShaShort = "e750cdb251";
    const sha256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const md5 = "d41d8cd98f00b204e9800998ecf8427e";
    const benign = [
      `threadId=${uuid}`,
      `commit=${gitShaFull}`,
      `short=${gitShaShort}`,
      `sha256=${sha256}`,
      `md5=${md5}`,
      "id=task-12345678901234567890",
      "disk-abcdef1234567890123456",
      "exit code=0 && status=ok",
      'const key = "primary";',
      "Uses Bearer authentication for API calls",
      "Uses bearer authentication for API calls",
      "bearer token",
      "xai-grok-cli",
      "xai-grok-shell",
      "xai-short",
      "AIzaShort",
      "wc_pat_123",
      "https://example.com/search?q=hello&page=2&limit=50&sort=desc",
    ].join("\n");

    expect(scrubSecrets(benign)).toBe(benign);
  });

  it("handles large adversarial strings linearly without backtracking", () => {
    const chunk = [
      "-----BEGIN RSA PRIVATE KEY----- not-actually-ended ",
      "Authorization: ",
      "eyJ".repeat(20),
      "sk-short ",
      "a".repeat(1024),
      "\n",
    ].join("");
    const large = chunk.repeat(256);

    const result = scrubSecrets(large);

    expect(result.length).toBeGreaterThan(0);
    expect(result).not.toContain("BEGIN RSA PRIVATE KEY");
    expect(result).toContain(REDACTED_SECRET);
  });

  it("redacts armor blocks with quoted headers, trailing Base64 whitespace, and short truncated fragments", () => {
    const pgpQuotedHeader = [
      "before",
      "-----BEGIN PGP PRIVATE KEY BLOCK-----",
      "Version: GnuPG v2.2",
      'Comment: Project "alpha"',
      "",
      "lQOYBGX1234567890abcdefghijklmnopqrstuvwxyz+/==",
      "=Ab12",
      "-----END PGP PRIVATE KEY BLOCK-----",
      "after",
    ].join("\n");
    expect(scrubSecrets(pgpQuotedHeader)).toBe(`before\n${REDACTED_SECRET}\nafter`);
    expect(JSON.parse(scrubSecrets(JSON.stringify({ key: pgpQuotedHeader })))).toEqual({
      key: `before\n${REDACTED_SECRET}\nafter`,
    });

    const pemTrailingSpace = [
      "before",
      "-----BEGIN RSA PRIVATE KEY-----",
      "Proc-Type: 4,ENCRYPTED",
      "DEK-Info: AES-128-CBC,0123456789ABCDEF0123456789ABCDEF",
      "",
      "MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7Mhgw ",
      "b9u8l2k3j4h5g6f7d8s9a0p1o2i3u4y5t6r7e8w9q0==",
      "-----END RSA PRIVATE KEY-----",
      "after",
    ].join("\n");
    expect(scrubSecrets(pemTrailingSpace)).toBe(`before\n${REDACTED_SECRET}\nafter`);
    expect(JSON.parse(scrubSecrets(JSON.stringify({ key: pemTrailingSpace })))).toEqual({
      key: `before\n${REDACTED_SECRET}\nafter`,
    });

    const embeddedSpaceAndShortWrap = [
      "before",
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEowIBAAKC AQEA0Z3VS5JJ",
      "cds3xfn/ygWy",
      "F8PbnGy0AHB7",
      "-----END RSA PRIVATE KEY-----",
      "after",
    ].join("\n");
    expect(scrubSecrets(embeddedSpaceAndShortWrap)).toBe(`before\n${REDACTED_SECRET}\nafter`);

    const truncatedShortFragment = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7Mhgw",
      "abc",
    ].join("\n");
    expect(scrubSecrets(truncatedShortFragment)).toBe(REDACTED_SECRET);
    const scrubbedJsonTruncatedFragment = scrubSecrets(
      JSON.stringify({ key: truncatedShortFragment }),
    );
    expect(scrubbedJsonTruncatedFragment).toBe(`{"key":"${REDACTED_SECRET}`);
    expect(scrubbedJsonTruncatedFragment).not.toContain("MIIEowIBAAKCAQEA");
  });

  it("handles 20,000 unmatched BEGIN markers and 32 KB interior spaces in linear time", () => {
    const repeatedBegins = "-----BEGIN PRIVATE KEY----- ".repeat(20_000);
    expect(scrubSecrets(repeatedBegins)).toBe(REDACTED_SECRET);

    const repeatedJsonFields = JSON.stringify(
      Array.from({ length: 20_000 }, () => "-----BEGIN PRIVATE KEY-----"),
    );
    const scrubbedJsonFields = scrubSecrets(repeatedJsonFields, { json: true });
    expect(scrubbedJsonFields).not.toContain("BEGIN PRIVATE KEY");
    expect(JSON.parse(scrubbedJsonFields)).toHaveLength(20_000);

    const repeatedSingleJsonField = JSON.stringify({ msg: repeatedBegins, ok: true });
    expect(JSON.parse(scrubSecrets(repeatedSingleJsonField, { json: true }))).toEqual({
      msg: REDACTED_SECRET,
      ok: true,
    });

    const repeatedMatchedInOneField = JSON.stringify({
      msg: "-----BEGIN PRIVATE KEY-----k-----END PRIVATE KEY----- ".repeat(20_000),
      ok: true,
    });
    const parsedMatched = JSON.parse(scrubSecrets(repeatedMatchedInOneField, { json: true })) as {
      msg: string;
      ok: boolean;
    };
    expect(parsedMatched.ok).toBe(true);
    expect(parsedMatched.msg).not.toContain("BEGIN PRIVATE KEY");
    expect(parsedMatched.msg).not.toContain("END PRIVATE KEY");

    const largeSpacesComplete = [
      "before",
      "-----BEGIN RSA PRIVATE KEY-----",
      " ".repeat(32_768),
      "-----END RSA PRIVATE KEY-----",
      "after",
    ].join("\n");
    expect(scrubSecrets(largeSpacesComplete)).toBe(`before\n${REDACTED_SECRET}\nafter`);

    const largeSpacesTruncated = `-----BEGIN RSA PRIVATE KEY-----\n${" ".repeat(32_768)}`;
    expect(scrubSecrets(largeSpacesTruncated)).toBe(REDACTED_SECRET);
  });

  it("keeps JSON records valid when scrubbing armor markers in json mode", () => {
    const mentionOnly = JSON.stringify({
      msg: "saw -----BEGIN PRIVATE KEY----- in buffer",
      after: "still-here",
    });
    expect(JSON.parse(scrubSecrets(mentionOnly, { json: true }))).toEqual({
      msg: `saw ${REDACTED_SECRET}`,
      after: "still-here",
    });

    const splitAcrossAttributes = JSON.stringify({
      first: "-----BEGIN RSA PRIVATE KEY-----",
      second: "-----END RSA PRIVATE KEY-----",
    });
    expect(JSON.parse(scrubSecrets(splitAcrossAttributes, { json: true }))).toEqual({
      first: REDACTED_SECRET,
      second: "-----END RSA PRIVATE KEY-----",
    });

    const fullKeyInField = JSON.stringify({
      key: [
        "before",
        "-----BEGIN PGP PRIVATE KEY BLOCK-----",
        'Comment: Project "alpha"',
        "",
        "lQOYBGX1234567890abcdefghijklmnopqrstuvwxyz+/==",
        "-----END PGP PRIVATE KEY BLOCK-----",
        "after",
      ].join("\n"),
      ok: true,
    });
    expect(JSON.parse(scrubSecrets(fullKeyInField, { json: true }))).toEqual({
      key: `before\n${REDACTED_SECRET}\nafter`,
      ok: true,
    });
  });

  it("matches WebCodex token alphabet including leading dot and 257-char suffixes while preserving trailing punctuation", () => {
    const leadingDot = ["wc", "pat", ".abc123DEF"].join("_");
    const minLenLeadingDot = ["wc", "pat", ".1234567"].join("_");
    const tooShort = ["wc", "pat", ".123456"].join("_");
    const trailingPunct = ["wc", "pat", "abc123DEF"].join("_");
    const longSuffix257 = ["wc", "pat", "a".repeat(257)].join("_");
    const pairLongSuffix257 = ["wc", "pair", `.${"b".repeat(256)}`].join("_");

    expect(WEBCODEX_PAT_TOKEN_RE.exec(`token=${leadingDot}`)?.[0]).toBe(leadingDot);
    expect(WEBCODEX_PAT_TOKEN_RE.exec(`token=${longSuffix257}`)?.[0]).toBe(longSuffix257);
    expect(WEBCODEX_PAIR_TOKEN_RE.exec(`code=${pairLongSuffix257}`)?.[0]).toBe(pairLongSuffix257);

    expect(scrubSecrets(`token=${leadingDot}`)).toBe(`token=${REDACTED_SECRET}`);
    expect(scrubSecrets(`token=${minLenLeadingDot}`)).toBe(`token=${REDACTED_SECRET}`);
    expect(scrubSecrets(`token=${tooShort}`)).toBe(`token=${tooShort}`);
    expect(scrubSecrets(`Issued ${trailingPunct}.`)).toBe(`Issued ${REDACTED_SECRET}.`);
    expect(scrubSecrets(`Issued ${leadingDot}.`)).toBe(`Issued ${REDACTED_SECRET}.`);
    expect(scrubSecrets(`token=${longSuffix257}`)).toBe(`token=${REDACTED_SECRET}`);
    expect(scrubSecrets(`code=${pairLongSuffix257}`)).toBe(`code=${REDACTED_SECRET}`);
  });

  it("redacts 16+ char bearer tokens while leaving short prose words intact and prioritizing security on unmatched armor", () => {
    expect(scrubSecrets("request used Bearer abcdefghijklmnop for upstream")).toBe(
      `request used Bearer ${REDACTED_SECRET} for upstream`,
    );
    expect(scrubSecrets("bearer auth.abcdefghijklmnop")).toBe(`bearer ${REDACTED_SECRET}`);
    expect(scrubSecrets("bearer certificate")).toBe("bearer certificate");
    expect(scrubSecrets("It uses a bearer certificate.")).toBe("It uses a bearer certificate.");
    expect(scrubSecrets("The bearer certificate expires tomorrow.")).toBe(
      "The bearer certificate expires tomorrow.",
    );
    expect(scrubSecrets("header=bearer supersecrettoken")).toBe(`header=bearer ${REDACTED_SECRET}`);
    // JSON-escaped line breaks and tabs count as boundaries in serialized log text.
    const escapedApiKey = ["sk", "proj", "A1b2C3d4E5f6G7h8I9j0"].join("-");
    expect(scrubSecrets('"a\\nbearer auth.abcdefghijklmnop"', { json: true })).toBe(
      `"a\\nbearer ${REDACTED_SECRET}"`,
    );
    expect(scrubSecrets(`"a\\n${escapedApiKey}\\tb"`, { json: true })).toBe(
      `"a\\n${REDACTED_SECRET}\\tb"`,
    );
    expect(scrubSecrets('"Bearer\\tabcdefghijklmnop"', { json: true })).toBe(
      `"Bearer\\t${REDACTED_SECRET}"`,
    );

    const standaloneWithStatus = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "Status: no key material was found",
    ].join("\n");
    // Unmatched BEGIN markers redact to end of text rather than risking leaked truncated key material.
    expect(scrubSecrets(standaloneWithStatus)).toBe(REDACTED_SECRET);
  });
});
