import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

describe("providerEnv test setup", () => {
  it("scrubs both ZXCZ_* and T3CODE_* while preserving allowlisted vars", async () => {
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv("ZXCZ_TEST_KEEP_PROVIDER_ENV", "");
    vi.stubEnv("T3CODE_TEST_KEEP_PROVIDER_ENV", "");
    vi.stubEnv("ZXCZ_HOME", "/tmp/zxcz");
    vi.stubEnv("T3CODE_HOME", "/tmp/t3");
    vi.stubEnv("ZXCZ_TEST_HEADLESS_SHELL", "/usr/bin/chrome");
    vi.stubEnv("T3CODE_TEST_HEADLESS_SHELL", "/usr/bin/legacy-chrome");

    vi.resetModules();
    await import("./providerEnv.ts");

    expect(process.env.ZXCZ_HOME).toBeUndefined();
    expect(process.env.T3CODE_HOME).toBeUndefined();
    expect(process.env.ZXCZ_TEST_HEADLESS_SHELL).toBe("/usr/bin/chrome");
    expect(process.env.T3CODE_TEST_HEADLESS_SHELL).toBe("/usr/bin/legacy-chrome");
  });

  it("honors ZXCZ_TEST_KEEP_PROVIDER_ENV precedence and falls back when blank", async () => {
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv("ZXCZ_TEST_KEEP_PROVIDER_ENV", "0");
    vi.stubEnv("T3CODE_TEST_KEEP_PROVIDER_ENV", "1");
    vi.stubEnv("ZXCZ_HOME", "/tmp/zxcz");
    vi.resetModules();
    await import("./providerEnv.ts");
    expect(process.env.ZXCZ_HOME).toBeUndefined();

    vi.stubEnv("ZXCZ_TEST_KEEP_PROVIDER_ENV", "  ");
    vi.stubEnv("T3CODE_TEST_KEEP_PROVIDER_ENV", "1");
    vi.stubEnv("ZXCZ_HOME", "/tmp/zxcz");
    vi.resetModules();
    await import("./providerEnv.ts");
    expect(process.env.ZXCZ_HOME).toBe("/tmp/zxcz");

    vi.stubEnv("ZXCZ_TEST_KEEP_PROVIDER_ENV", "1");
    vi.stubEnv("T3CODE_TEST_KEEP_PROVIDER_ENV", "0");
    vi.stubEnv("T3CODE_HOME", "/tmp/t3");
    vi.resetModules();
    await import("./providerEnv.ts");
    expect(process.env.T3CODE_HOME).toBe("/tmp/t3");
  });
});
