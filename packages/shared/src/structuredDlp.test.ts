import { describe, expect, it } from "vite-plus/test";

import { REDACTED_SECRET, scrubSecrets } from "./secretScrubber.ts";

const key = ["ghp_", "SyntheticFixture", "0123456789ABCD"].join("");
const encodeUnicode = (value: string) =>
  Array.from(value, (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0")).join("");

describe("structured DLP", () => {
  it.each([
    ["mixed percent escapes", "%67hp_" + key.slice(4)],
    ["Unicode escapes", encodeUnicode(key)],
    ["hex", Buffer.from(key).toString("hex")],
    ["base64url", Buffer.from(key).toString("base64url")],
    ["hex then base64", Buffer.from(Buffer.from(key).toString("hex")).toString("base64")],
    ["Unicode then percent", encodeURIComponent(encodeUnicode(key))],
  ])("redacts %s while preserving adjacent source", (_name, encoded) => {
    expect(scrubSecrets("before [" + encoded + "] after")).toBe(
      "before [" + REDACTED_SECRET + "] after",
    );
  });

  it("preserves adjacent escaped UTF-8 and finds an escape in a large plain response", () => {
    const inner = Array.from(key, (char) => "%" + char.charCodeAt(0).toString(16)).join("");
    const prefix = "ordinary line\\n".repeat(40_000);
    const input = prefix + "%E4%B8%AD%20" + inner + "%20%F0%9F%91%8B";
    expect(scrubSecrets(input)).toBe(prefix + "%E4%B8%AD%20" + REDACTED_SECRET + "%20%F0%9F%91%8B");
  });

  it("retains valid JSON when an unquoted checksum-valid ID is scrubbed", () => {
    const numericId = "990101200002290010";
    const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
    const checksum = "10X98765432"[
      weights.reduce((total, weight, index) => total + weight * Number(numericId[index]), 0) % 11
    ];
    expect(checksum).toMatch(/^\d$/);
    const input = '{"id":' + numericId.slice(0, -1) + checksum + ',"timestamp":1798569876543}';
    expect(JSON.parse(scrubSecrets(input, { json: true }))).toEqual({
      id: REDACTED_SECRET,
      timestamp: 1798569876543,
    });
  });

  it("keeps a serialized literal Unicode escape valid", () => {
    const text = JSON.stringify({ fixture: "before " + encodeUnicode(key) + " after" });
    expect(JSON.parse(scrubSecrets(text))).toEqual({
      fixture: "before " + REDACTED_SECRET + " after",
    });
  });

  it("preserves benign firmware hex, encoded text, timestamps, and versions", () => {
    const text = [
      "0123456789abcdef0123456789abcdef",
      Buffer.from("an ordinary encoded sentence").toString("base64"),
      "timestamp=1798569876543",
      "version 2026.12.29",
      "order=12345678901234567890",
    ].join("\n");
    expect(scrubSecrets(text)).toBe(text);
  });

  it("requires card context and checksum and validates CJK identifiers and phone format", () => {
    const card = "4111 1111 1111 1111";
    const idPrefix = "99010120000229001";
    const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
    const id =
      idPrefix + "10X98765432"[weights.reduce((n, w, i) => n + w * Number(idPrefix[i]), 0) % 11];
    const creditPrefix = "91990000AAAAAAAAA";
    const alphabet = "0123456789ABCDEFGHJKLMNPQRTUWXY";
    const creditWeights = [1, 3, 9, 27, 19, 26, 16, 17, 20, 29, 25, 13, 8, 24, 10, 30, 28];
    const credit =
      creditPrefix +
      alphabet[
        (31 -
          (creditWeights.reduce((n, w, i) => n + w * alphabet.indexOf(creditPrefix[i]!), 0) % 31)) %
          31
      ];
    const text = [
      "银行卡号：" + card,
      "序列码：" + card,
      "银行卡号：4111 1111 1111 1112",
      "身份证：" + id,
      "统一社会信用代码：" + credit,
      "手机：+86 139 0000 0000",
      "版本：1.2.3",
    ].join("\n");
    expect(scrubSecrets(text)).toBe(
      [
        "银行卡号：" + REDACTED_SECRET,
        "序列码：" + card,
        "银行卡号：4111 1111 1111 1112",
        "身份证：" + REDACTED_SECRET,
        "统一社会信用代码：" + REDACTED_SECRET,
        "手机：" + REDACTED_SECRET,
        "版本：1.2.3",
      ].join("\n"),
    );
  });
});
