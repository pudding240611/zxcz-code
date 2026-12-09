import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

import { heavyCheckLockGlobalSetup } from "../../scripts/lib/heavy-check-lock.ts";

export default defineConfig({
  test: {
    environment: "node",
    globalSetup: [heavyCheckLockGlobalSetup],
    include: ["src/**/*.test.ts"],
    setupFiles: [
      "../shared/src/testing/longTempDir.ts",
      "../shared/src/testing/providerEnv.ts",
      "../shared/src/testing/gitEnv.ts",
    ],
  },
});
