import { describe, expect, it } from "vite-plus/test";

import { isEnvironmentMemoryPageAvailable } from "./memory";

function makeEnvironment(
  phase: string,
  capabilities: {
    readonly crossProjectMemory?: boolean;
    readonly environmentProfile?: boolean;
    readonly profileRoaming?: boolean;
  },
) {
  return {
    connection: { phase },
    serverConfig: {
      environment: { capabilities },
    },
  };
}

describe("isEnvironmentMemoryPageAvailable", () => {
  it("shows the page when profile capabilities are present without memory:read", () => {
    expect(
      isEnvironmentMemoryPageAvailable(
        makeEnvironment("connected", {
          crossProjectMemory: true,
          environmentProfile: true,
          profileRoaming: true,
        }),
        { canReadMemory: false, canAccessProfile: true },
      ),
    ).toBe(true);

    expect(
      isEnvironmentMemoryPageAvailable(makeEnvironment("connected", { profileRoaming: true }), {
        canReadMemory: false,
        canAccessProfile: true,
      }),
    ).toBe(true);
  });

  it("shows the page when crossProjectMemory is authorized without profile support", () => {
    expect(
      isEnvironmentMemoryPageAvailable(makeEnvironment("connected", { crossProjectMemory: true }), {
        canReadMemory: true,
        canAccessProfile: false,
      }),
    ).toBe(true);
  });

  it("hides the page when disconnected or lacking both memory and profile access", () => {
    expect(
      isEnvironmentMemoryPageAvailable(
        makeEnvironment("disconnected", {
          crossProjectMemory: true,
          environmentProfile: true,
          profileRoaming: true,
        }),
        { canReadMemory: true, canAccessProfile: true },
      ),
    ).toBe(false);

    expect(
      isEnvironmentMemoryPageAvailable(
        makeEnvironment("connected", {
          crossProjectMemory: true,
          environmentProfile: true,
          profileRoaming: true,
        }),
        { canReadMemory: false, canAccessProfile: false },
      ),
    ).toBe(false);
  });
});
