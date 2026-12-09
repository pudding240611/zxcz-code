import { expect, it } from "vite-plus/test";

import { parseWebCodexHubPort } from "./WebCodexHubSettings.logic";

it("accepts integer ports in the server's 1024-65535 range", () => {
  expect(parseWebCodexHubPort("1024")).toBe(1024);
  expect(parseWebCodexHubPort(" 18420 ")).toBe(18420);
  expect(parseWebCodexHubPort("65535")).toBe(65535);
});

it("rejects privileged ports, out-of-range ports, and non-digit suffixes", () => {
  for (const invalid of [
    "",
    "   ",
    "0",
    "80",
    "443",
    "1023",
    "65536",
    "-1024",
    "8700junk",
    "8700.5",
    "1e4",
    "0x2000",
    "+8700",
  ]) {
    expect(parseWebCodexHubPort(invalid)).toBeNull();
  }
});
