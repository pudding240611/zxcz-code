const { test } = require("node:test");
const assert = require("node:assert/strict");
const { decide, readWorkspace } = require("./ci-changes.cjs");
const packages = readWorkspace();
for (const path of [
  "clients/macos/apple/Sources/ZxczMac/App.swift",
  "clients/macos/crates/zxcz-wire/src/lib.rs",
  "clients/macos/Cargo.lock",
  ".github/workflows/native-macos-pr.yml",
]) {
  test(path + " does not trigger the JS workspace", () => {
    const result = decide([path], packages, false, { core: true });
    assert.deepEqual(result.affected, []);
    for (const key of ["typecheck", "test_web", "test_server", "build", "rust", "release_smoke"])
      assert.equal(result.outputs[key], false, key);
  });
}
test("mixing with server retains identical affected JS tests", () => {
  const server = "apps/server/src/ws.ts";
  assert.deepEqual(
    decide([server], packages, false),
    decide([server, "clients/macos/apple/Sources/ZxczMac/App.swift"], packages, false),
  );
});
test("wire tools and shared Rust configuration are not platform-only", () => {
  for (const file of [
    "clients/macos/tools/dump-wire-schema.ts",
    ".cargo/config.toml",
    "clients/macos/apple/package.json",
  ])
    assert.equal(decide([file], packages, false).outputs.typecheck, true);
});
