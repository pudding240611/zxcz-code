# zxcz Code artwork

The [original SVG mark](../.github/readme/zxcz-code.svg) is the source for the app icons, web favicons, social preview and mobile artwork.

```sh
vp run icons:export
vp run icons:check
```

The exporter uses the repository's pinned Sharp dependency and can run on macOS or Linux. It also generates the Icon Composer projects used by native iOS builds. Production uses an obsidian field (`#09090B`), development uses deep teal (`#13353B`), and preview uses deep violet (`#271B47`). All three share the 2×2 `ZXCZ` geometric glyph matrix with a sky-cyan (`#38BDF8`) accent on the `X`.

Android adaptive icons have a separate background and a centered foreground sized for launcher masks. Notifications, widgets and themed icons use a monochrome silhouette. The macOS desktop icon sits within Apple's 824px safe area on a 1024px transparent canvas.
