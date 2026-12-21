# Remote access

Drive zxcz Code from your phone, browser (`app.t3.codes`), or another desktop app while your agents run on a host computer or server. The host must stay awake and running while you work.

## T3 Connect (recommended)

T3 Connect links your host to your other devices without router port-forwarding.

- **Desktop host**: Open **Settings → Sharing & access**, sign in, and turn on **T3 Connect** (note: closing the desktop app's last window stops its local server—use the [background service](./background-service.md) for unattended access).
- **CLI / headless host**: Run `zxcz up` (or `zxcz connect` / `zxcz up --connect --lan --yes` for non-interactive scripts) and complete the printed sign-in link on any device. Check status with `zxcz status [--json]`.
- **Other devices**: Sign in to the same T3 Connect account and pick the environment.

### Approve new devices

By default, any device signed into your T3 Connect account can connect. Turn on **Require approval for new devices** in **Settings → Sharing & access** on the host so new devices must present a short code (valid 10 minutes) that you approve from an existing device or via `zxcz auth connect-device approve <code>`. Revoke devices anytime in **Settings → Sharing & access** or `zxcz auth connect-device revoke <code>`.

### More machines with T3 Chat

Free T3 Connect accounts can link up to **3 host machines** (phones and browsers don't count). Link a paid T3 Chat account from your account menu → **T3 Chat → Link T3 Chat** to raise the limit to **10** (Pro) or **100** (Premier).

## Pair over a LAN or private network

- **Desktop host**: Enable **Settings → Sharing & access → Network access** (restarts desktop) and create a one-time pairing link.
- **CLI host**: Run `zxcz up --lan` (background service) or `zxcz serve --lan` (foreground), then run `zxcz pair` to generate a QR code / pairing URL (`t3code://pair` opens directly in the desktop app).
- **Hosted web app (`app.t3.codes`)**: Requires an HTTPS endpoint (T3 Connect or Tailscale HTTPS). For plain HTTP on a LAN, open the direct pairing URL in a local browser or pair from the desktop/mobile app. For custom CAs on Android, install the CA certificate in Android security settings.
- **Cloudflare Access**: If your HTTPS endpoint sits behind Cloudflare Access, sign in normally in a web browser, or configure a Service Token in the mobile app ([Cloudflare Access](./cloudflare-access.md)).
- **Session lifetime**: Paired devices stay signed in while active; sessions unused for 30 days must re-pair.

### Reach one machine several ways

A host can have multiple routes (LAN, Tailscale, VPN, public URL, SSH, T3 Connect). zxcz Code automatically learns LAN and Tailscale routes when network access is enabled, connects over the fastest working route, and switches back to higher-priority routes when you return home. Reorder or add routes in **Settings → Environments** (**Add route**).

### Tailscale HTTPS

Join both devices to a tailnet with [MagicDNS and HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) enabled (on Linux, grant [operator permission](https://tailscale.com/docs/reference/troubleshooting/linux/linux-operator-permission)).

- **Desktop**: Enable **Settings → Sharing & access → Tailscale HTTPS**.
- **CLI**: Run `zxcz serve --tailscale-serve` or `zxcz pair --tailscale` (use `--tailscale-serve-port` if 443 is taken; remove with `tailscale serve --https=443 --set-path=/ off`).

### Balance new threads across machines

On web and desktop with 2+ connected machines, enable **Settings → Environments → Load balancing** (per client) to auto-select a host for new threads in shared projects. Set each machine to **Prefer**, **Normal**, **Less often**, or **Manual only**.

## Desktop-managed SSH

In the desktop app, open **Settings → Environments → Add environment → SSH** and enter a host or SSH alias (e.g. `user@example.com`). zxcz Code downloads its runtime to `~/.t3/runtime` on the Linux or Apple Silicon macOS host, starts or reuses a server, and manages port forwarding automatically.

- Provider CLIs must be on a non-interactive login shell's `PATH` (check with `ssh user@example.com 'sh -lc "command -v claude codex"'`).
- For 2FA/Duo hosts on macOS/Linux, enable SSH `ControlMaster` in `~/.ssh/config` and open a terminal SSH session first.
- Revoke unused SSH sessions in **Settings → Sharing & access** or `zxcz auth session revoke <id>`.

## Isolate an execution host

Run the native server (`zxcz serve`) and its Provider CLIs inside a rootless container on Linux or a lightweight Linux VM on macOS. Use an unprivileged account such as `dev`, mount only the projects you want to share at `/workspace`, and keep server state and Provider credentials in a dedicated volume inside the environment. Avoid mounting your host home, keychain, agent or container sockets. Sign in to Providers inside the isolated environment; host logins are not shared with it. A container limits what is mounted; use a VM if you also need a separate kernel.

For a fixed outbound IP, route the environment through a trusted VPS gateway or proxy. Enforce egress on the container network or VM firewall: allow connections only to your approved gateway, enforce destination domains there, and deny direct outbound connections. Setting `HTTPS_PROXY` alone is not enforcement: a Provider CLI may ignore it, and [Node's built-in proxy support](https://nodejs.org/api/cli.html#--use-env-proxy) is version-dependent and opt-in. Keep the allowlist specific to the services you use, including your Providers and the remote access service you enable.

## Browser on a remote environment

Browser tabs belong to the host environment so you and your agents share them from any device.

- **Streaming & local loading**: Web and mobile stream tabs from the host. In the desktop app, tabs you open for a remote environment load locally while routing `localhost` requests to the host over the **preview tunnel** (so element picker and annotations work locally).
- **Port forwarding (desktop)**: Forward any remote host port to your local `localhost` via the thread's **Servers** list or **Forwarded ports** in the command palette (`Cmd/Ctrl-click` forwards and opens in your browser).
- **Open on this device (mobile)**: Tap **Open on this device** on a streamed `localhost` tab or long-press a `localhost` link in chat for native touch scrolling.
- **Disable preview tunnel**: Turn off **Settings → Sharing & access → Preview tunnel** on the host (or via [managed policy](./managed-policy.md#other-capabilities)) to disable port forwarding and **Open on this device** (streamed tabs continue working).
- **Take control**: Click **Take control** before typing into an agent's tab, and release control when done.
- **Local servers**: zxcz Code lists listening ports from your terminals and agents as `http://localhost:<port>` (set a script's **Preview URL** for HTTPS or subpaths). Disable discovery with `ZXCZ_PORT_DISCOVERY=0` (legacy `T3CODE_PORT_DISCOVERY` still works as a fallback).

### Browser host setup

The first server browser tab downloads ~120 MB headless Chromium (shared with [HTML renders](./html-renders.md)). On Ubuntu 23.10+ or minimal Linux containers, run the one-time setup command on the host:

```sh
zxcz browser setup
```

If setup is needed, follow the printed command to run it with `sudo`. This installs an AppArmor profile for Chrome's sandbox plus missing libraries and fonts. Never run the zxcz Code server as root (Chrome's sandbox rejects root); if sandboxing is impossible on your host, set `ZXCZ_SERVER_BROWSER_SANDBOX=0` (legacy `T3CODE_SERVER_BROWSER_SANDBOX` still works as a fallback) in the server environment and restart.

## Link another environment

Link two zxcz Code machines (beta) so agents on one can launch, message, delegate to, and manage threads on the other.

1. Enable **Settings → Labs → Linked environments** on **both** machines (or `"linkedEnvironmentsEnabled": true` in `userdata/settings.json`).
2. On the source machine, open **Settings → Environments → Linked environments → Link** (or drag from one machine's `+` to another on the Environments map, or run `zxcz environment link <address> --pairing-code <code> --access <mode>`). Use **Link several…** or `--from <file>` for batch linking.
3. Links are one-way (tick **Also link … back** for two-way) and do not chain. Links expire after 30 days of inactivity and can be revoked in **Settings → Sharing & access** or **Forget**.

- **Access boundary**: Agents never get more permissions on the target than the link's access level or their own thread mode. Below Full access, linked agents can only modify threads they started and skip project setup scripts.
- **Delegation**: Agents can target a linked machine with `delegate_task`, or ask you to link an unlinked machine via an in-thread approval card.

### View and control a linked machine's threads

Open a delegated task or thread link on a linked machine to follow it live in the right panel without pairing your client directly. When the link permits control (above Read-only, and within `linkOrigin` and mode limits), you can send follow-up messages, stop active runs, answer user-input questions, and (over a Full access link) answer permission approvals directly through the hub. Click **Connect directly** / **Connect to interact** to pair your client for local files, images, terminals, and HTML renders.

## Manage or revoke access

Manage pairing links and active client sessions in **Settings → Sharing & access** or via `zxcz auth --help`.

- **Scoped tokens**: Pass `--scope <scope>` (repeatable) to `zxcz pair`, `zxcz auth pairing create`, or `zxcz auth session issue` to restrict permissions (e.g. `orchestration:read`, `source-control:write`, `filesystem:read`, `filesystem:write`, `terminal:operate`, `relay:configure`). Re-pair with a fresh link to change an existing client's scopes.
- **Deregister from T3 Connect**: Open your account menu → **T3 Connect → Deregister** (or `zxcz connect unlink` / `zxcz connect logout` on CLI hosts). Idle tunnels are automatically cleaned up after 5–10 minutes offline and recreated on reconnect (hosts on older versions offline for 7+ days need an update first).
- Treat pairing URLs and codes as passwords—never paste them into logs or screenshots.

## Desktop app as a remote only

Switch off **Settings → Environments → Local environment** in the desktop app to run with no local server, WSL backend, or incoming connections while continuing to drive remote hosts (if a local background service uses the same zxcz Code home, **Open in** still works locally).

## Troubleshooting

See [T3 Connect troubleshooting](./t3-connect-troubleshooting.md) for step-by-step connection diagnostics, [Cloudflare Access](./cloudflare-access.md) for Service Token setup on mobile, and [Outside agents](./outside-agents.md) for MCP connections.
