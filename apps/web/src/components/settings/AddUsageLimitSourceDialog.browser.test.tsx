import { EnvironmentId, ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
// The popup sits above the dialog's backdrop only with the app's styles.
import "../../index.css";

const updateSettings = vi.hoisted(() => vi.fn());

vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useUpdateEnvironmentSettings: (() => updateSettings) as never,
}));
vi.mock(import("./SecretSourceInput"), async (original) => ({
  ...(await original()),
  useSecretSources: () => [],
}));

import { AddUsageLimitSourceDialog } from "./AddUsageLimitSourceDialog";

describe("AddUsageLimitSourceDialog", () => {
  it("adds the hub when Enter is pressed in a field", async () => {
    updateSettings.mockClear();
    const onOpenChange = vi.fn();
    await using _screen = await render(
      <AddUsageLimitSourceDialog
        open
        onOpenChange={onOpenChange}
        environmentId={EnvironmentId.make("local")}
        environmentLabel="This Mac"
        sources={{}}
      />,
    );

    await userEvent.type(page.getByLabelText("Hub URL"), "https://hub.example.ts.net:8318");
    await userEvent.type(page.getByLabelText("Management key"), "secret-key{Enter}");

    expect(updateSettings).toHaveBeenCalledOnce();
    expect(updateSettings).toHaveBeenCalledWith({
      usageLimitSources: {
        "cliproxy-hub.example.ts.net-8318": expect.objectContaining({
          url: "https://hub.example.ts.net:8318",
          managementKey: "secret-key",
        }),
      },
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("validates HTTP protocol rules and omits httpProtocol for zxcz_http_v1", async () => {
    updateSettings.mockClear();
    const onOpenChange = vi.fn();
    await using _screen = await render(
      <AddUsageLimitSourceDialog
        open
        kind="http"
        onOpenChange={onOpenChange}
        environmentId={EnvironmentId.make("local")}
        environmentLabel="This Mac"
        sources={{}}
        providerInstances={{
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Work Codex",
          },
        }}
      />,
    );

    const submit = page.getByRole("button", { name: "Add source" });
    await userEvent.type(page.getByLabelText("Endpoint URL"), "https://quota.example.com#frag");
    await expect.element(submit).toBeDisabled();
    await userEvent.clear(page.getByLabelText("Endpoint URL"));
    await userEvent.type(page.getByLabelText("Endpoint URL"), "https://quota.example.com/limits");
    await userEvent.click(submit);

    expect(updateSettings).toHaveBeenCalledOnce();
    const saved = updateSettings.mock.calls[0]![0].usageLimitSources["http-quota.example.com"];
    expect(saved).toMatchObject({
      kind: "http",
      url: "https://quota.example.com/limits",
      enabled: true,
    });
    expect(saved).not.toHaveProperty("httpProtocol");
  });

  it("requires an API key and rejects query strings for openai_billing", async () => {
    updateSettings.mockClear();
    const onOpenChange = vi.fn();
    await using _screen = await render(
      <AddUsageLimitSourceDialog
        open
        kind="http"
        onOpenChange={onOpenChange}
        environmentId={EnvironmentId.make("local")}
        environmentLabel="This Mac"
        sources={{}}
        providerInstances={{
          [ProviderInstanceId.make("relay")]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Relay",
            billingKind: "subscription",
          },
        }}
      />,
    );

    await page.getByRole("combobox", { name: "Protocol" }).click();
    await page.getByRole("option", { name: "OpenAI-compatible billing" }).click();
    await userEvent.type(page.getByLabelText("Endpoint URL"), "https://relay.example.com?foo=1");
    await expect
      .element(
        page.getByText("Query strings (?...) are not allowed for OpenAI-compatible billing."),
      )
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "Add source" })).toBeDisabled();

    await userEvent.clear(page.getByLabelText("Endpoint URL"));
    await userEvent.type(page.getByLabelText("Endpoint URL"), "https://relay.example.com");
    await expect.element(page.getByRole("button", { name: "Add source" })).toBeDisabled();

    await userEvent.type(page.getByLabelText("API key"), "sk-test");
    await page.getByRole("combobox", { name: "Target provider instance" }).click();
    await page.getByRole("option", { name: "Relay" }).click();
    await expect.element(page.getByText(/not marked as a balance relay/)).toBeVisible();
    await userEvent.type(page.getByLabelText("Low balance threshold (USD, optional)"), "5.5");
    await page.getByRole("button", { name: "Add source" }).click();

    expect(updateSettings).toHaveBeenCalledWith({
      usageLimitSources: {
        "http-relay.example.com": {
          kind: "http",
          httpProtocol: "openai_billing",
          url: "https://relay.example.com",
          managementKey: "sk-test",
          enabled: true,
          targetInstanceId: "relay",
          lowBalanceThresholdUsd: 5.5,
        },
      },
    });
  });
});
