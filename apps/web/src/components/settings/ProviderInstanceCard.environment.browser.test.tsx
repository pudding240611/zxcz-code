import { userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";

import { render } from "../../../test/render";
import { ProviderEnvironmentSection, ProviderInstanceCard } from "./ProviderInstanceCard";

const savedSecret = {
  name: "FAKE_API_KEY",
  value: "",
  sensitive: true,
  valueRedacted: true,
} as const;

describe("ProviderEnvironmentSection saved secrets", () => {
  it("requires a replacement before renaming or unlocking a stored secret", async () => {
    const onChange = vi.fn();
    await using screen = await render(
      <ProviderEnvironmentSection environment={[savedSecret]} onChange={onChange} />,
    );
    const name = screen.getByRole("textbox", { name: "Environment variable name 1" });
    const value = screen.getByLabelText("Environment variable value 1");
    const lock = screen.getByRole("button", {
      name: "Mark environment variable FAKE_API_KEY as sensitive",
    });

    await expect.element(name).toBeDisabled();
    await expect.element(lock).toBeDisabled();
    await userEvent.fill(value, "unused-draft");
    await userEvent.clear(value);
    await userEvent.tab();
    expect(onChange).not.toHaveBeenCalled();
    await expect.element(name).toBeDisabled();
    await expect.element(lock).toBeDisabled();

    await userEvent.fill(value, "fake-replacement");
    await userEvent.tab();
    expect(onChange).toHaveBeenLastCalledWith([
      { ...savedSecret, value: "fake-replacement", valueRedacted: false },
    ]);
    await expect.element(name).toBeEnabled();
    await expect.element(lock).toBeEnabled();
    await userEvent.fill(name, "RENAMED_KEY");
    await userEvent.tab();
    await userEvent.click(
      screen.getByRole("button", { name: "Mark environment variable RENAMED_KEY as sensitive" }),
    );
    expect(onChange).toHaveBeenLastCalledWith([
      { name: "RENAMED_KEY", value: "fake-replacement", sensitive: false, valueRedacted: false },
    ]);
    await userEvent.click(
      screen.getByRole("button", { name: "Remove environment variable RENAMED_KEY" }),
    );
    expect(onChange).toHaveBeenLastCalledWith([]);
  });
});

describe("ProviderEnvironmentSection external settings writes", () => {
  it("keeps a typed unpublished row when an external write redelivers the environment", async () => {
    const onChange = vi.fn();
    await using screen = await render(
      <ProviderEnvironmentSection environment={[]} onChange={onChange} />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Add variable" }));
    await userEvent.type(
      screen.getByRole("textbox", { name: "Environment variable name 1" }),
      "KEEP_ME_TYPED",
    );
    expect(onChange).not.toHaveBeenCalled();

    // A settings write from elsewhere on the instance redelivers a redacted, stored variable.
    await screen.rerender(
      <ProviderEnvironmentSection
        environment={[{ name: "OTHER_VAR", value: "", sensitive: true, valueRedacted: true }]}
        onChange={onChange}
      />,
    );

    await expect
      .element(screen.getByRole("textbox", { name: "Environment variable name 2" }))
      .toHaveValue("KEEP_ME_TYPED");
  });

  it("does not duplicate a redacted published row on the sibling reseed", async () => {
    const onChange = vi.fn();
    await using screen = await render(
      <ProviderEnvironmentSection environment={[]} onChange={onChange} />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Add variable" }));
    await userEvent.fill(
      screen.getByRole("textbox", { name: "Environment variable name 1" }),
      "STORE_ME",
    );
    await userEvent.fill(screen.getByLabelText("Environment variable value 1"), "fake-secret");
    await userEvent.tab();
    expect(onChange).toHaveBeenLastCalledWith([
      { name: "STORE_ME", value: "fake-secret", sensitive: true, valueRedacted: false },
    ]);

    await userEvent.click(screen.getByRole("button", { name: "Add variable" }));
    await userEvent.type(
      screen.getByRole("textbox", { name: "Environment variable name 2" }),
      "UNPUBLISHED_ONE",
    );

    // The stored secret comes back redacted, so the rows reseed without matching the echo.
    await screen.rerender(
      <ProviderEnvironmentSection
        environment={[{ name: "STORE_ME", value: "", sensitive: true, valueRedacted: true }]}
        onChange={onChange}
      />,
    );

    await expect
      .element(screen.getByRole("textbox", { name: "Environment variable name 1" }))
      .toHaveValue("STORE_ME");
    await expect
      .element(screen.getByRole("textbox", { name: "Environment variable name 2" }))
      .toHaveValue("UNPUBLISHED_ONE");
  });

  it("keeps a committed but unpublishable row across an external write", async () => {
    const onChange = vi.fn();
    await using screen = await render(
      <ProviderEnvironmentSection environment={[]} onChange={onChange} />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Add variable" }));
    await userEvent.fill(
      screen.getByRole("textbox", { name: "Environment variable name 1" }),
      "KEEP-ME",
    );
    await userEvent.tab();
    expect(onChange).not.toHaveBeenCalled();

    await screen.rerender(
      <ProviderEnvironmentSection
        environment={[{ name: "OTHER_VAR", value: "", sensitive: true, valueRedacted: true }]}
        onChange={onChange}
      />,
    );
    await expect
      .element(screen.getByRole("textbox", { name: "Environment variable name 2" }))
      .toHaveValue("KEEP-ME");
  });

  it("drops an acknowledged row when an external write removes it", async () => {
    const onChange = vi.fn();
    await using screen = await render(
      <ProviderEnvironmentSection environment={[]} onChange={onChange} />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Add variable" }));
    await userEvent.fill(
      screen.getByRole("textbox", { name: "Environment variable name 1" }),
      "PUBLISH_ME",
    );
    await userEvent.tab();
    expect(onChange).toHaveBeenLastCalledWith([{ name: "PUBLISH_ME", value: "", sensitive: true }]);

    // The server echo acknowledges the publish and keeps the rows; nothing is republished.
    await screen.rerender(
      <ProviderEnvironmentSection
        environment={[{ name: "PUBLISH_ME", value: "", sensitive: true }]}
        onChange={onChange}
      />,
    );
    expect(onChange).toHaveBeenCalledTimes(1);
    const acknowledged = screen.getByRole("textbox", { name: "Environment variable name 1" });

    // Another client deletes the variable. The row must not come back.
    await screen.rerender(<ProviderEnvironmentSection environment={[]} onChange={onChange} />);
    await expect.element(acknowledged).not.toBeInTheDocument();
  });
});

function makeLiveCodexProvider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    provider: "codex",
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "0.100.0",
    status: "ready",
    auth: { status: "authenticated", label: "ChatGPT Plus", email: "user@example.com" },
    checkedAt: "2026-12-28T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    setup: { canAuthenticate: true, canInstall: false },
    ...overrides,
  } as ServerProvider;
}

describe("ProviderInstanceCard re-authentication affordances", () => {
  it("shows a direct Re-authenticate button on the list card when a session is revoked", async () => {
    const onSelect = vi.fn();
    const onQuickAuthenticate = vi.fn();
    const revokedProvider = makeLiveCodexProvider({
      status: "error",
      auth: { status: "unauthenticated", label: "ChatGPT Plus", email: "user@example.com" },
      message:
        "Codex authentication expired or was revoked. Re-authenticate to refresh credentials.",
    });

    await using screen = await render(
      <ProviderInstanceCard
        instanceId={ProviderInstanceId.make("codex")}
        instance={{ driver: ProviderDriverKind.make("codex"), enabled: true }}
        driverOption={undefined}
        liveProvider={revokedProvider}
        mode="list"
        onSelect={onSelect}
        onQuickAuthenticate={onQuickAuthenticate}
        onUpdate={() => Promise.resolve(true)}
        hiddenModels={[]}
        favoriteModels={[]}
        modelOrder={[]}
        onHiddenModelsChange={() => {}}
        onFavoriteModelsChange={() => {}}
        onToggleFavorite={() => {}}
        onModelOrderChange={() => {}}
      />,
    );

    const reauthButton = screen.getByRole("button", { name: "Re-authenticate" });
    await expect.element(reauthButton).toBeVisible();
    await userEvent.click(reauthButton);
    expect(onQuickAuthenticate).toHaveBeenCalledTimes(1);
  });

  it("shows a visible Re-authenticate / Switch account button in the editor status row for signed-in Codex", async () => {
    const onQuickAuthenticate = vi.fn();
    await using screen = await render(
      <ProviderInstanceCard
        instanceId={ProviderInstanceId.make("codex")}
        instance={{ driver: ProviderDriverKind.make("codex"), enabled: true }}
        driverOption={undefined}
        liveProvider={makeLiveCodexProvider()}
        mode="editor"
        onQuickAuthenticate={onQuickAuthenticate}
        onUpdate={() => Promise.resolve(true)}
        hiddenModels={[]}
        favoriteModels={[]}
        modelOrder={[]}
        onHiddenModelsChange={() => {}}
        onFavoriteModelsChange={() => {}}
        onToggleFavorite={() => {}}
        onModelOrderChange={() => {}}
      />,
    );

    const switchButton = screen.getByRole("button", { name: "Re-authenticate / Switch account" });
    await expect.element(switchButton).toBeVisible();
    await userEvent.click(switchButton);
    expect(onQuickAuthenticate).toHaveBeenCalledTimes(1);
  });

  it("recovers immediately from revoked Antigravity state to healthy state without residual Re-authenticate button", async () => {
    const onQuickAuthenticate = vi.fn();
    const expiredAntigravity = {
      ...makeLiveCodexProvider({
        instanceId: ProviderInstanceId.make("antigravity"),
        driver: ProviderDriverKind.make("antigravity"),
        status: "error",
        auth: { status: "unauthenticated", type: "oauth-personal", label: "Google account" },
        message:
          "Antigravity authentication expired or was revoked. Re-authenticate to refresh credentials.",
      }),
      provider: "antigravity",
    } as ServerProvider;

    await using screen = await render(
      <ProviderInstanceCard
        instanceId={ProviderInstanceId.make("antigravity")}
        instance={{ driver: ProviderDriverKind.make("antigravity"), enabled: true }}
        driverOption={undefined}
        liveProvider={expiredAntigravity}
        mode="list"
        onQuickAuthenticate={onQuickAuthenticate}
        onUpdate={() => Promise.resolve(true)}
        hiddenModels={[]}
        favoriteModels={[]}
        modelOrder={[]}
        onHiddenModelsChange={() => {}}
        onFavoriteModelsChange={() => {}}
        onToggleFavorite={() => {}}
        onModelOrderChange={() => {}}
      />,
    );

    const reauthButton = screen.getByRole("button", { name: "Re-authenticate" });
    await expect.element(reauthButton).toBeVisible();
    await userEvent.click(reauthButton);
    expect(onQuickAuthenticate).toHaveBeenCalledTimes(1);

    await screen.rerender(
      <ProviderInstanceCard
        instanceId={ProviderInstanceId.make("antigravity")}
        instance={{ driver: ProviderDriverKind.make("antigravity"), enabled: true }}
        driverOption={undefined}
        liveProvider={{
          ...expiredAntigravity,
          status: "ready",
          auth: { status: "authenticated", type: "oauth-personal", label: "Google account" },
          message: undefined,
        }}
        mode="list"
        onQuickAuthenticate={onQuickAuthenticate}
        onUpdate={() => Promise.resolve(true)}
        hiddenModels={[]}
        favoriteModels={[]}
        modelOrder={[]}
        onHiddenModelsChange={() => {}}
        onFavoriteModelsChange={() => {}}
        onToggleFavorite={() => {}}
        onModelOrderChange={() => {}}
      />,
    );

    await expect
      .element(screen.getByRole("button", { name: "Re-authenticate" }))
      .not.toBeInTheDocument();
  });

  it("displays Antigravity account email in the editor status row when signed in and when re-auth is required", async () => {
    const antigravitySignedIn = {
      ...makeLiveCodexProvider({
        instanceId: ProviderInstanceId.make("antigravity"),
        driver: ProviderDriverKind.make("antigravity"),
        status: "ready",
        auth: {
          status: "authenticated",
          type: "oauth-personal",
          label: "Google account",
          email: "alice@gmail.com",
        },
      }),
      provider: "antigravity",
    } as ServerProvider;

    await using screen = await render(
      <ProviderInstanceCard
        instanceId={ProviderInstanceId.make("antigravity")}
        instance={{ driver: ProviderDriverKind.make("antigravity"), enabled: true }}
        driverOption={undefined}
        liveProvider={antigravitySignedIn}
        mode="editor"
        onUpdate={() => Promise.resolve(true)}
        hiddenModels={[]}
        favoriteModels={[]}
        modelOrder={[]}
        onHiddenModelsChange={() => {}}
        onFavoriteModelsChange={() => {}}
        onToggleFavorite={() => {}}
        onModelOrderChange={() => {}}
      />,
    );

    const toggle = screen.getByRole("button", { name: "Toggle account email visibility" });
    await expect.element(toggle).toBeVisible();
    await userEvent.click(toggle);
    await expect.element(screen.getByText("alice@gmail.com")).toBeVisible();

    await screen.rerender(
      <ProviderInstanceCard
        instanceId={ProviderInstanceId.make("antigravity")}
        instance={{ driver: ProviderDriverKind.make("antigravity"), enabled: true }}
        driverOption={undefined}
        liveProvider={{
          ...antigravitySignedIn,
          status: "error",
          auth: {
            status: "unauthenticated",
            type: "oauth-personal",
            label: "Google account",
            email: "alice@gmail.com",
          },
          message:
            "Antigravity authentication expired or was revoked. Re-authenticate to refresh credentials.",
        }}
        mode="editor"
        onUpdate={() => Promise.resolve(true)}
        hiddenModels={[]}
        favoriteModels={[]}
        modelOrder={[]}
        onHiddenModelsChange={() => {}}
        onFavoriteModelsChange={() => {}}
        onToggleFavorite={() => {}}
        onModelOrderChange={() => {}}
      />,
    );

    await expect
      .element(screen.getByRole("button", { name: "Toggle account email visibility" }))
      .toBeVisible();
  });
});
