import { describe, expect, it } from "vite-plus/test";

import { isEnvironmentMemoryPageAvailable } from "./memory";

const ENV_ID = "env-1";
const WITH_ENV = new Set([ENV_ID]);
const EMPTY = new Set<string>();

function makeEnvironment(
  phase: string,
  capabilities: {
    readonly crossProjectMemory?: boolean;
    readonly environmentProfile?: boolean;
    readonly profileRoaming?: boolean;
  },
) {
  return {
    environmentId: ENV_ID,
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
        {
          canReadMemory: EMPTY,
          canReadOrchestration: WITH_ENV,
          canWriteSettings: EMPTY,
        },
      ),
    ).toBe(true);

    expect(
      isEnvironmentMemoryPageAvailable(makeEnvironment("connected", { profileRoaming: true }), {
        canReadMemory: EMPTY,
        canReadOrchestration: EMPTY,
        canWriteSettings: WITH_ENV,
      }),
    ).toBe(true);
  });

  it("shows the page when crossProjectMemory is authorized without profile support", () => {
    expect(
      isEnvironmentMemoryPageAvailable(makeEnvironment("connected", { crossProjectMemory: true }), {
        canReadMemory: WITH_ENV,
        canReadOrchestration: EMPTY,
        canWriteSettings: EMPTY,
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
        {
          canReadMemory: WITH_ENV,
          canReadOrchestration: WITH_ENV,
          canWriteSettings: WITH_ENV,
        },
      ),
    ).toBe(false);

    expect(
      isEnvironmentMemoryPageAvailable(
        makeEnvironment("connected", {
          crossProjectMemory: true,
          environmentProfile: true,
          profileRoaming: true,
        }),
        {
          canReadMemory: EMPTY,
          canReadOrchestration: EMPTY,
          canWriteSettings: EMPTY,
        },
      ),
    ).toBe(false);
  });
});
