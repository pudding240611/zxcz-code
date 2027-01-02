# Usage and limits

Track token usage, cache hit rates, estimated API-equivalent costs, and pooled subscription quotas across all connected environments.

- **Open Usage**: Click **Usage** in the sidebar, press `mod+u` (web/desktop outside terminals), or pick **Usage** on mobile.
- **Quick shortcuts** (web/desktop on Usage): `C` (Cost), `T` (Tokens), `L` (Limits), `mod+Shift+1/2/3/4` (24h / 7d / 30d / 90d), `Esc` (back).

## Understand your usage

Usage aggregates history across Codex, Claude Code, Grok Build, OpenCode, Antigravity, Pi, Muse Code, and Cursor from your selected environments. Estimates reflect API-equivalent rates (not your subscription bill); **Premium** shows Fast/Ultrafast surcharge, and **Other** shows unsplit provider-reported costs.

- **History access** requires consent for each enabled provider instance. Open **Settings → Providers** on web, desktop, or mobile to grant or revoke access. When several instances share a history directory, an allowed instance can still read that directory. Managed Antigravity profiles are scoped to their own instance.
- **Retention**: Servers keep scanned usage history for **92 days** by default (preserving Claude history after Claude's 30-day cleanup). Change `usageHistoryRetentionDays` in `<t3-home>/userdata/settings.json` (e.g. `365` or `"unlimited"`; views show up to 90 days).
- **Custom data directories**: Honors `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GROK_HOME`, `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR`, `OPENCODE_DATA_DIR`, `ANTIGRAVITY_DATA_DIR`, and `XDG_DATA_HOME` (Muse). Use absolute or `~/` paths. Set `ZXCZ_HOST_ID` (legacy `T3CODE_HOST_ID` still works as a fallback) to pin a container's host identity.
- **Exclusions**: Codex and Claude Code 2.0.63+ text-generation runs (titles, commits, PR text, review guides) and Grok turns without a saved completed-turn record are not included.

## Custom model prices and filtering

- **Custom prices & model mapping**: Open the environment dropdown on **Usage → Model prices** (or click **Set price** on an unpriced model) to set USD per million input/output/cache tokens, or set **Map to** to merge a preview/alias model ID into a target model's totals.
- **Filter models**: Add `usageModelFilter` to `<t3-home>/userdata/settings.json` (applied before **Map to**):

```json
{
  "usageModelFilter": {
    "include": [{ "provider": "claude", "model": "orbit-1" }, { "model": "orbit-2" }],
    "exclude": [{ "model": "drift-9" }]
  }
}
```

## Subscription limits

**Usage → Limits** pools subscription quotas per provider across connected environments and hubs (deduplicating the same account signed in on multiple machines).

- **Quota mode** is set per provider instance in **Settings → Providers**, independently of history access. The available modes depend on the provider.
- **In chat**: Run `/usage-limits` in the composer to view limits or a local estimate without running the agent, or enable **Settings → Appearance → Thread details → Usage limits** (web/desktop).
- **Reset credits**: Click an account segment/row to inspect plan details and redeem banked Codex reset credits via **Use reset**. Redeem Claude resets in Claude Code itself. You can also enable **Auto-redeem reset credits** on provider-reported Codex subscription accounts in **Settings → Providers**, or on Codex-enabled CLIProxyAPI hubs in **Settings → Providers → Usage providers**.
- **Billing kind and routing priority**: For Codex, Claude, and Antigravity instances, **Settings → Providers** lets you classify each account as **Subscription** or **Balance relay** (automatic by default for Antigravity API-key and Agent Platform auth) and set a **Routing priority** (`-100` to `100`) as a tie-breaker within the same quota tier.
- **When an account is limited**: Threads move to another account with quota for the same model. To let them change models too, set up [fallback models](./subagents.md). If nothing has quota, turn on **Settings → Threads → Resume after usage limits** to continue as soon as any of those accounts or models recovers.
- **Accounts with different models**: Work on a Flash-class model uses accounts that only have Flash-class models first, so accounts with stronger models keep their quota for harder work.
- **Provider notes**:
  - **OpenCode**: OpenCode 2 servers with usage reporting show Go allowances and Console budgets for the connected workspace. Local servers can also report Go usage from a Go API key (`OPENCODE_API_KEY`).
  - **Cursor**: Reports monthly Auto + API quotas via `CURSOR_AUTH_TOKEN` or default-endpoint sign-in/`CURSOR_API_KEY`.
  - **Grok**: Reports billing-period quotas for `grok login` (not `XAI_API_KEY`).
  - **Muse Code**: Reports session/weekly limits after running in a thread (not persisted across restarts).
  - Pure API-key accounts generally do not report subscription limits.
- **Mobile widget**: Add the **Subscription usage** widget on iOS or Android to monitor Codex and Claude quotas from your home screen.

### Antigravity quota modes

- **Off** is the default and makes no quota checks.
- **Local estimate** uses activity and quota failures observed in this environment and makes zero quota requests. It shows local counters while calibrating and an approximate percentage once it has observed enough comparable cycles. Other devices or apps can consume the same Google quota, so the estimate appears outside the subscription pools.
- **Provider-reported** opts in to Google quota checks through the official `agy usage --json` command. Sign in with a Google account and use Antigravity CLI 1.5.22 or later to see the 5-hour and weekly readings and when they were last checked.

## Connect a CLIProxyAPI hub

In **Settings → Providers**, open a Codex or Claude instance routed through CLIProxyAPI and choose **Link quota source**. Select a hub on the same environment or add one on web or desktop. A new hub needs its own management address and management key or secret reference. **Connect and sync** saves the link and checks the allowed accounts. **Pause sync** pauses that hub for every linked instance on the environment.

To change which accounts a hub can check, open **Settings → Providers → Usage providers** on web or desktop and edit **Allowed providers**.

In **Usage → Limits**, select a hub in the source filter to see its latest check, quota coverage, and per-account readings. Use **All sources** to return to the global pool or **Native providers** for readings from your provider instances.

## Connect an HTTP quota source

Open **Settings → Providers → Usage providers → Add HTTP source** with a GET endpoint (and optional bearer token) returning:

```json
{
  "version": 1,
  "accounts": [
    {
      "id": "primary",
      "label": "My coding plan",
      "providerInstanceId": "work-codex",
      "windows": [
        {
          "id": "monthly",
          "kind": "monthly",
          "label": "Monthly budget",
          "usedPercent": 35,
          "resetsAt": "2026-12-01T00:00:00Z"
        }
      ]
    }
  ]
}
```

`kind` is `session`, `weekly`, `monthly`, or `other`. Setting `providerInstanceId` binds the quota windows to that instance's thread details card.

For OpenAI-compatible balance relays, pick **OpenAI-compatible billing** when adding an HTTP quota source, enter the relay base URL (without query strings or `#` fragments) and API key, and optionally choose a **Target provider instance** and **Low balance threshold (USD)**. Remaining balances appear on **Usage → Limits** and in the web/desktop thread details card and telemetry HUD.
