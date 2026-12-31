import { describe, expect, it } from "vite-plus/test";
import type {
  EnvironmentId,
  OrchestrationV2InternalCommand,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";

import { askedForLinkedMachine } from "./recordCommands.ts";

type LinkRequestCard = Extract<OrchestrationV2TurnItem, { readonly type: "link_request" }>;
type LinkRequestCommand = Extract<
  OrchestrationV2InternalCommand,
  { readonly type: "link_request.record" }
>;

const makeCard = (overrides: Partial<LinkRequestCard> = {}): LinkRequestCard =>
  ({
    type: "link_request",
    requestedAccess: "auto",
    ...overrides,
  }) as unknown as LinkRequestCard;

const makeCommand = (overrides: Partial<LinkRequestCommand> = {}): LinkRequestCommand =>
  ({
    type: "link_request.record",
    requestedAccess: "auto",
    ...overrides,
  }) as unknown as LinkRequestCommand;

describe("orchestrator/recordCommands", () => {
  it("matches link request cards by access, environmentId, url, or normalized hint", () => {
    expect(
      askedForLinkedMachine(
        makeCard({ requestedAccess: "auto", environmentId: "env-1" as EnvironmentId }),
        makeCommand({
          requestedAccess: "read-only",
          linkedEnvironmentId: "env-1" as EnvironmentId,
        }),
      ),
    ).toBe(false);

    expect(
      askedForLinkedMachine(
        makeCard({ environmentId: "env-1" as EnvironmentId }),
        makeCommand({ linkedEnvironmentId: "env-1" as EnvironmentId }),
      ),
    ).toBe(true);

    expect(
      askedForLinkedMachine(
        makeCard({ url: "https://vps.example.com" }),
        makeCommand({ url: "https://vps.example.com" }),
      ),
    ).toBe(true);

    expect(
      askedForLinkedMachine(
        makeCard({ hint: "  My VPS  " }),
        makeCommand({ hint: "my vps", linkedLabel: "MY VPS" }),
      ),
    ).toBe(true);

    expect(
      askedForLinkedMachine(
        makeCard({ hint: "   " }),
        makeCommand({ hint: "   ", linkedLabel: "   " }),
      ),
    ).toBe(false);
  });
});
