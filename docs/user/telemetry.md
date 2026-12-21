# Product usage data and diagnostics

zxcz Code servers can send lightweight product usage events and relay connection traces. Prompts, responses, file contents, and credentials are never included (unless you explicitly approve an [agent feedback](#agent-feedback) card with conversation text attached).

On upload, zxcz Code removes metadata such as GPS location and camera details from JPEG, PNG, WebP, and GIF chat attachments while preserving image orientation.
Original HEIC or HEIF files uploaded as generic files can still contain metadata.

The iOS and Android apps send no crash reports, connection traces, or product analytics. You can view startup crash logs on your device under **Settings → About zxcz Code → Diagnostics** and copy a report if you want to share it yourself. Install a new native build to remove crash reporting from an older installation. Update your paired server to have it honor the mobile app's opt-out from client usage events.

## Product usage events

This fork ships without a product analytics endpoint or key. To deliver events to your own compatible receiver, set both `ZXCZ_TELEMETRY_HOST` and `ZXCZ_TELEMETRY_KEY`. When enabled, events are sent under a hashed random install ID (plus a hashed T3 Connect account ID when signed in, and random client device IDs). Events contain provider, catalog model name (non-catalog models report as custom), reasoning effort, permission mode, turn/request outcome, duration, release channel, and token counts.

For all `ZXCZ_*` environment variables in this guide, legacy `T3CODE_*` names continue to work as fallbacks when the corresponding `ZXCZ_*` value is unset or blank.

## Disable telemetry

- **Server / CLI**: Set `ZXCZ_TELEMETRY_ENABLED=false` or `DO_NOT_TRACK=1` before starting (`DO_NOT_TRACK=1` takes precedence). CI environments (`CI`, `GITHUB_ACTIONS`, `GITLAB_CI`, `JENKINS_URL`) disable telemetry by default unless `ZXCZ_TELEMETRY_ENABLED=true`.
- **Desktop app**: Export `ZXCZ_TELEMETRY_ENABLED=false` or `DO_NOT_TRACK=1` in your shell profile (macOS/Linux) or user environment variables (Windows) and restart.
- **Managed policy**: Administrators can set `"telemetry": false` in [managed policy](./managed-policy.md#other-capabilities) for servers and desktop apps.

## Relay connection diagnostics

T3 Connect sends connection timings, request paths, environment/thread IDs, and error types (no addresses, logs, or stack frames) to Axiom. Disabled by the server telemetry opt-outs above or by `ZXCZ_OTEL_SDK_DISABLED` / `OTEL_SDK_DISABLED`.

## Agent feedback

The server stores feedback locally. Delivery uses the operator’s configured product analytics receiver when enabled. Configure in **Settings → Labs → Agent feedback**:

- **Off** (default): Feedback tools and `zxcz feedback` are disabled.
- **When I ask**: Agents submit a report only when you ask, shown as an interactive approval card before anything leaves your machine.
- **Automatic**: Also sends minimal automated reports (problem kind + tool/command name only—no text or conversation) when an agent hits a zxcz Code tool failure; enables `zxcz feedback` CLI reporting (up to 10/hour).

Approval cards show exact payloads (expected/actual/workaround, turn outline with no text, and optional **Include the conversation** up to 16 KB). File paths, usernames, hostnames, git remotes, and secret-like strings are scrubbed before saving, and reports use one-off random IDs. Inspect local reports with `zxcz feedback list [--json]`.

## Agent activity for mobile notifications

**Settings → Sharing & access → Publish agent activity** sends project/thread titles, model names, and turn status to the T3 Connect relay for [mobile notifications and live activities](./mobile-notifications.md). This is independent of telemetry—turn it off directly on the host if you don't want it.

## Export diagnostics to your own OpenTelemetry receiver

Open **Settings → Maintenance → Diagnostics** (per environment) and enter OTLP HTTP endpoints (e.g. `http://localhost:4318/v1/traces`), save, and restart the server. Use **Test** to verify connectivity.

`ZXCZ_OTLP_*_URL` and standard `OTEL_EXPORTER_OTLP_*` env vars override saved settings (use `ZXCZ_OTLP_HEADERS` / `ZXCZ_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents for auth and protobuf).
