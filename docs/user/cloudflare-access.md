# Cloudflare Access

If you expose your zxcz Code server behind **Cloudflare Access** on an HTTPS domain, the native mobile app can authenticate with a **Cloudflare Access Service Token** (`CF-Access-Client-Id` and `CF-Access-Client-Secret`).

## Prerequisites

- Your zxcz Code server must be reachable over **HTTPS** (`https://…`). Cloudflare Access Service Tokens are not sent over plain HTTP.
- In Cloudflare Zero Trust, create a **Service Token** and add a **Service Auth** policy to your zxcz Code Access application that allows that token.

## Add a Service Token while pairing (mobile)

1. Open **Add environment** on iOS or Android (from onboarding or **Settings → Environments**).
2. Scan the pairing QR code, or enter your server's HTTPS **Address** and **Code**.
3. Expand **Advanced · Cloudflare Access** and enter both **Client ID** (`CF-Access-Client-Id`) and **Secret** (`CF-Access-Client-Secret`).
4. Confirm to connect.

If you try to pair with a Cloudflare Access–protected address without a token, the app detects the Cloudflare Access challenge and expands **Advanced · Cloudflare Access** for you. Both fields must be filled together (or both left empty).

## View, update, or clear a Service Token (mobile)

1. Open **Settings → Environments** and expand the saved environment.
2. Expand **Cloudflare Access**. When a token is saved, it shows **Configured** with a masked Client ID (the secret is never displayed again).
3. To **replace** the token, enter both the new `CF-Access-Client-Id` and `CF-Access-Client-Secret`, then tap **Save**.
4. To **remove** the token, tap **Clear Service Token** (tap **Undo** before saving if you change your mind), then tap **Save**.

Changing an environment's URL to a different origin automatically clears any saved Service Token unless you provide a new one, so credentials are never sent to a different host.

> [!NOTE]
> T3 Connect–managed environments connect through T3 Connect tunnels and do not use Cloudflare Access Service Tokens.

## How credentials are protected

- Service Token credentials are stored in secure device storage (iOS Keychain / Android Keystore) alongside the environment session.
- Headers are bound to the environment's exact HTTPS origin and are never sent over plain HTTP, on learned LAN/Tailscale routes, or across cross-origin redirects.
- Tokens remain intact across automatic session renewals on the same origin and are redacted from diagnostic logs.

## Web, desktop, and CLI

- **Web browsers**: Do not configure a Service Token. Sign in normally through Cloudflare Access in your browser first; your browser's Cloudflare Access session cookie authorizes the connection.
- **Desktop app**: Does not currently expose Cloudflare Access Service Token fields in its pairing or environment settings. Connect via [T3 Connect](./remote-access.md#t3-connect-recommended), [Tailscale HTTPS](./remote-access.md#tailscale-https), [desktop-managed SSH](./remote-access.md#desktop-managed-ssh), or a browser session instead.
- **CLI (`zxcz`)**: Remote CLI commands (such as `zxcz environment link`) do not currently accept Cloudflare Access Service Token headers. Use a direct LAN/Tailscale address or T3 Connect.
