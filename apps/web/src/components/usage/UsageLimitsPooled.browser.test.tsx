import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const checkedAt = "2026-10-25T16:00:00.000Z";

function managedChatGpt(instanceId: string, displayName: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    displayName,
    enabled: true,
    installed: true,
    version: "0.164.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [],
      unavailable: { reason: "unsupported", message: "Track usage in ChatGPT." },
      externalUsage: { label: "ChatGPT usage", url: CHATGPT_USAGE_URL },
    },
  };
}

describe("UsageLimitsPooled ChatGPT usage card", () => {
  it("names the managed connections it covers", async () => {
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              managedChatGpt("chatgpt_work", "ChatGPT Work"),
              managedChatGpt("chatgpt_personal", "ChatGPT Personal"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect
      .element(screen.getByText("ChatGPT Work on Desk, ChatGPT Personal on Desk"))
      .toBeVisible();
    await expect
      .element(screen.getByText("View usage in ChatGPT with your connected account."))
      .toBeVisible();
  });
});

it("shows verification actions only for accounts with a verification link", async () => {
  const actionUrl = "https://accounts.google.com/verify?state=fixture";
  const providers = ["work", "personal"].map((id) => ({
    ...managedChatGpt(id, "Antigravity"),
    driver: ProviderDriverKind.make("antigravity"),
    quotaMode: "provider_reported" as const,
    usageLimits: {
      checkedAt,
      windows: [],
      unavailable: {
        reason: "probeFailed" as const,
        diagnosticCode: "antigravity_account_verification_required" as const,
        ...(id === "work" ? { actionUrl } : {}),
      },
    },
  }));
  const presentations = new Map([
    [
      EnvironmentId.make("desk"),
      { entry: { target: { label: "Desk" } }, serverConfig: { providers } },
    ],
  ]);
  await using screen = await render(
    <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
  );
  const notice = screen.getByRole("alert").getByText(/Antigravity \[work\]: Google requires/);
  await expect.element(notice).toBeVisible();
  const verify = notice.getByRole("button", { name: "Verify account" });
  const copy = notice.getByRole("button", { name: "Copy link" });
  await expect.element(verify).toBeVisible();
  await expect.element(copy).toBeVisible();
  const personal = screen.getByRole("alert").getByText(/Antigravity \[personal\]: Google requires/);
  await expect.element(personal).toBeVisible();
  await expect.element(personal.getByRole("button")).not.toBeInTheDocument();
  await expect.element(screen.getByText(actionUrl, { exact: false })).not.toBeInTheDocument();

  using open = vi.spyOn(window, "open").mockReturnValue(null);
  using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await verify.click();
  expect(open).toHaveBeenCalledWith(actionUrl, "_blank", "noopener,noreferrer");
  await copy.click();
  expect(write).toHaveBeenCalledWith(actionUrl);
});

describe("UsageLimitsPooled next refill", () => {
  it("skips elapsed resets while waiting for refreshed account data", async () => {
    function account(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
      return {
        ...managedChatGpt(instanceId, instanceId),
        usageLimits: {
          checkedAt,
          windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent, resetsAt }],
        },
      };
    }
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              account("Work", 20, "2026-10-25T17:00:00.000Z"),
              account("Personal", 60, "2026-10-25T18:00:00.000Z"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T17:30:00Z")} />,
    );
    await expect.element(screen.getByText("↻ +30%", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("↻ +30% in 30m")).toBeVisible();

    await screen.rerender(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T18:00:00Z")} />,
    );
    await expect.element(screen.getByText(/^↻ \+\d+%$/)).not.toBeInTheDocument();
  });
});

it("shows the local estimate alongside native and linked quotas and scopes it to native readings", async () => {
  const quota = {
    checkedAt,
    windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent: 20 }],
  } as const;
  const sourceId = UsageLimitSourceId.make("phi-cpa-codex");
  const direct = {
    ...managedChatGpt("codex", "Codex"),
    usageLimits: quota,
    quotaMode: "provider_reported",
  } as const;
  const presentations = new Map([
    [
      EnvironmentId.make("desk"),
      {
        entry: { target: { label: "Desk" } },
        serverConfig: {
          providers: [
            direct,
            {
              ...direct,
              instanceId: ProviderInstanceId.make("phi-cpa-codex"),
              quotaMode: "linked_source",
              linkedUsageSourceId: sourceId,
              auth: { status: "authenticated", endpoint: "https://phi.example" },
            },
            {
              ...direct,
              instanceId: ProviderInstanceId.make("antigravity"),
              driver: ProviderDriverKind.make("antigravity"),
              displayName: "Antigravity",
              quotaMode: "local_estimate",
              usageEstimate: {
                scope: "environment_local",
                state: "estimated",
                usedPercent: 65,
                minPercent: 57,
                maxPercent: 73,
                confidence: "medium",
                localCalls: 12,
                localTokens: 8300,
                calibrationCycles: 3,
                reset: { kind: "unknown" },
                updatedAt: checkedAt,
              },
            },
          ],
          usageLimitSources: [
            {
              id: sourceId,
              label: "phi-cpa-codex",
              kind: "cliproxy",
              checkedAt,
              accounts: [{ id: "seat", driver: direct.driver, usageLimits: quota }],
            },
          ],
        },
      },
    ],
  ] as const);
  await using screen = await render(
    <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
  );
  await expect.element(screen.getByText("≈65% used · this environment only")).toBeVisible();
  await expect.element(screen.getByText("Estimated range 57–73%")).toBeVisible();
  await expect.element(screen.getByText("Codex · Provider-reported")).toBeVisible();
  await expect.element(screen.getByText("phi-cpa-codex · Linked source")).toBeVisible();

  await screen.getByRole("combobox", { name: "Quota source filter" }).click();
  await page.getByRole("option", { name: "phi-cpa-codex" }).click();
  await expect
    .element(screen.getByText("≈65% used · this environment only"))
    .not.toBeInTheDocument();
});

it("renders cold-start calibrating estimates with direct retry and official Antigravity pools", async () => {
  const retryAfterAt = "2026-10-25T17:00:00.000Z";
  const presentations = new Map([
    [
      EnvironmentId.make("desk"),
      {
        entry: { target: { label: "Desk" } },
        serverConfig: {
          providers: [
            {
              ...managedChatGpt("antigravity_local", "Antigravity Local"),
              driver: ProviderDriverKind.make("antigravity"),
              quotaMode: "local_estimate",
              usageLimits: undefined,
              usageEstimate: {
                scope: "environment_local",
                state: "calibrating",
                confidence: "low",
                localCalls: 12,
                localTokens: 8300,
                calibrationCycles: 0,
                reset: { kind: "direct", retryAfterAt },
                updatedAt: checkedAt,
              },
            },
            {
              ...managedChatGpt("antigravity_official", "Antigravity Official"),
              driver: ProviderDriverKind.make("antigravity"),
              quotaMode: "provider_reported",
              usageLimits: {
                checkedAt,
                windows: [
                  {
                    id: "gemini-5h",
                    kind: "session",
                    label: "Gemini Models · 5-hour",
                    usedPercent: 35,
                  },
                  {
                    id: "3p-weekly",
                    kind: "weekly",
                    label: "Claude and GPT models · Weekly",
                    usedPercent: 10,
                  },
                ],
              },
            },
          ],
        },
      },
    ],
  ] as const);

  await using screen = await render(
    <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
  );
  await expect.element(screen.getByText("Calibrating · this environment only")).toBeVisible();
  await expect.element(screen.getByText("12 local calls · 8300 tokens")).toBeVisible();
  await expect.element(screen.getByText(/^Retry after /)).toBeVisible();
  await expect.element(screen.getByText("Antigravity · Provider-reported")).toBeVisible();
  await expect.element(screen.getByText(/^Last checked /)).toBeVisible();
  await expect.element(screen.getByText("Gemini Models · 5-hour")).toBeVisible();
  await expect.element(screen.getByText("Claude and GPT models · Weekly")).toBeVisible();
});

it("renders pooled CPA accounts as per-account cards with stacked windows and opens details on click", async () => {
  const sourceId = UsageLimitSourceId.make("phi-cpa");
  const presentations = new Map([
    [
      EnvironmentId.make("desk"),
      {
        entry: { target: { label: "Desk" } },
        serverConfig: {
          providers: [
            {
              ...managedChatGpt("phi-cpa-codex", "Codex"),
              quotaMode: "linked_source",
              linkedUsageSourceId: sourceId,
              usageLimits: undefined,
            },
          ],
          usageLimitSources: [
            {
              id: sourceId,
              label: "Phi CPA",
              kind: "cliproxy",
              checkedAt,
              accounts: [
                {
                  id: "seat-a",
                  driver: ProviderDriverKind.make("codex"),
                  email: "alpha@example.com",
                  plan: "Team",
                  usageLimits: {
                    checkedAt,
                    resetCredits: { availableCount: 2, nextCreditId: "credit-a" },
                    windows: [
                      {
                        id: "session",
                        label: "Session",
                        kind: "session",
                        usedPercent: 44,
                        resetsAt: "2026-10-25T17:07:00.000Z",
                      },
                      {
                        id: "weekly",
                        label: "Weekly",
                        kind: "weekly",
                        usedPercent: 14,
                        resetsAt: "2026-10-31T21:00:00.000Z",
                      },
                    ],
                  },
                },
                {
                  id: "seat-b",
                  driver: ProviderDriverKind.make("codex"),
                  email: "beta@example.com",
                  plan: "Team",
                  usageLimits: {
                    checkedAt,
                    resetCredits: { availableCount: 1, nextCreditId: "credit-b" },
                    windows: [
                      {
                        id: "session",
                        label: "Session",
                        kind: "session",
                        usedPercent: 32,
                        resetsAt: "2026-10-25T17:07:00.000Z",
                      },
                      {
                        id: "weekly",
                        label: "Weekly",
                        kind: "weekly",
                        usedPercent: 12,
                        resetsAt: "2026-10-31T21:00:00.000Z",
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
      },
    ],
  ] as const);

  await using screen = await render(
    <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
  );

  await expect.element(screen.getByText("alpha@example.com")).toBeVisible();
  await expect.element(screen.getByText("beta@example.com")).toBeVisible();
  await expect.element(screen.getByText("56% left")).toBeVisible();
  await expect.element(screen.getByText("68% left")).toBeVisible();
  await expect.element(screen.getByText("62%")).toBeVisible();
  await expect.element(screen.getByText("87%")).toBeVisible();

  await screen.getByRole("button", { name: /alpha@example\.com Session: 56% left/ }).click();
  await expect.element(page.getByText("Restores")).toBeVisible();
});
