# Mobile notifications

Get push alerts, Live Activities, and home-screen widgets on iOS and Android when agents finish, fail, or need your approval or input.

## Prerequisites

- Sign in to **T3 Connect** on both your phone and host machine (direct/Tailscale connections alone do not deliver background push notifications).
- Enable **Publish agent activity** in **Settings → Sharing & access** on the host.
- Enable **Device Notifications** in **Settings → Notifications** on mobile (Android requires Android 7.0+ and Google Play services).

## Live updates and widgets

- **Live progress**: Enable **Live Activity Updates** (iOS), **Agent Live Updates** (Android 16+, check **Live Update Settings** if missing), or **Ongoing Agent Activity** (older Android). Finished results stay visible for up to 15 minutes.
- **Silent live updates (Android 8+)**: Keep **Ongoing agent activity** on and disable **Agent alerts** in Android system notification settings.
- **iOS widget**: Add the **Agent Activity** widget to your Home Screen or Lock Screen (refreshes when you open T3; marks unfinished work stale after 10 minutes).

## Hide notification content

Turn on **Hide notification content** in **Settings → Notifications** on mobile or in the **Notifications** section of **Settings → General** on web and desktop. Alerts show generic text and still open the relevant thread when tapped. The preference also hides details in mobile live updates and widgets, browser tabs, and desktop window titles. It is off by default and applies only to the device or browser profile where you set it.

If your phone is signed in to T3 Connect, it syncs the preference before turning it on. A push already handed off for delivery can still arrive with its original text.

## Notes

- Ordinary alerts are muted while the mobile app is in the foreground, though viewing a thread on another device does not silence your phone.
- Force-stopping zxcz Code in Android system Settings pauses push delivery until you reopen the app.
