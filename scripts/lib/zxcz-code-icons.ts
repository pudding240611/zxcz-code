// @effect-diagnostics nodeBuiltinImport:off - This asset exporter runs during repository maintenance.
import * as NodeFSP from "node:fs/promises";
import * as NodeProcess from "node:process";
import * as NodeUtil from "node:util";
import sharp from "sharp";
import { resolveWebIconOverrides, type WebAssetBrand } from "./brand-assets.ts";
import { encodePngIco, WINDOWS_ICON_SIZES } from "./icon-export.ts";

const root = new URL("../../", import.meta.url);
const channels = [
  {
    dir: "dev",
    prefix: "blueprint",
    webPrefix: "blueprint",
    color: "#13353B",
    brand: "development",
  },
  { dir: "nightly", prefix: "nightly", webPrefix: "nightly", color: "#271B47", brand: "nightly" },
  { dir: "prod", prefix: "black", webPrefix: "zxcz-black", color: "#09090B", brand: "production" },
] as const satisfies ReadonlyArray<{
  dir: string;
  prefix: string;
  webPrefix: string;
  color: string;
  brand: WebAssetBrand;
}>;

const production = channels[2];
const outputsRoot = "apps/mobile/assets";
const silhouette =
  "M20 20H44V25L28 39H44V44H20V39L36 25H20ZM52 20H58L64 28L70 20H76L67 32L76 44H70L64 36L58 44H52L61 32ZM20 52H44V57H25V71H44V76H20ZM52 52H76V57L60 71H76V76H52V71L68 57H52Z";

function svg(body: string, viewBox = "0 0 96 96") {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}">${body}</svg>`;
}

function foreground(source: string) {
  const paths = source.match(/<path\b[^>]*\/>/g);
  if (!paths || paths.length < 2 || !paths[0]?.includes(production.color)) {
    throw new Error("The brand SVG must contain a background path followed by the colored mark.");
  }
  return paths.slice(1).join("\n");
}

function raster(source: string, size: number) {
  return sharp(Buffer.from(source), { density: 384 }).resize(size, size).png().toBuffer();
}

const mono = `<path fill="white" fill-rule="evenodd" d="${silhouette}"/>`;
const backdrop = (color: string) => `<rect width="96" height="96" fill="${color}"/>`;

export async function renderAndroidIcons(source: string) {
  const outputs = new Map<string, Buffer>();
  const mark = foreground(source);
  const padded = (paths: string) => `<g transform="translate(14.4 14.4) scale(.7)">${paths}</g>`;
  outputs.set(`${outputsRoot}/android-icon-foreground.png`, await raster(svg(padded(mark)), 432));
  outputs.set(`${outputsRoot}/android-icon-mark.png`, await raster(svg(padded(mono)), 432));
  outputs.set(
    `${outputsRoot}/android-notification-icon.png`,
    await raster(svg(mono, "14 14 68 68"), 96),
  );

  for (const channel of channels) {
    const background = backdrop(channel.color);
    if (channel.dir !== "prod") {
      outputs.set(
        `${outputsRoot}/android-icon-background-${channel.dir}.png`,
        await raster(svg(background), 432),
      );
    }
    outputs.set(
      `${outputsRoot}/android-splash-icon-${channel.dir}.png`,
      await raster(svg(background + padded(mark)), 1152),
    );
  }

  outputs.set(
    `${outputsRoot}/widget/T3Mark.svg`,
    Buffer.from(svg(mono.replace("white", "black"), "14 14 68 68") + "\n"),
  );
  const drawable = `<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="24dp" android:height="24dp" android:viewportWidth="68" android:viewportHeight="68">
    <group android:translateX="-14" android:translateY="-14">
        <path android:fillColor="#FFFFFFFF" android:fillType="evenOdd" android:pathData="${silhouette}" />
    </group>
</vector>\n`;
  outputs.set(
    "apps/mobile/modules/t3-agent-notifications/android/src/main/res/drawable/agent_activity_mark.xml",
    Buffer.from(drawable),
  );
  return outputs;
}

export async function renderBrandIcons(source: string) {
  const outputs = await renderAndroidIcons(source);
  const mark = foreground(source);
  outputs.set("assets/prod/logo.svg", Buffer.from(source));

  for (const channel of channels) {
    const directory = `assets/${channel.dir}/`;
    const pngBase = directory + channel.prefix;
    const webBase = directory + channel.webPrefix;
    const composer = directory + "app-icon.icon/";
    const appIcon = svg(backdrop(channel.color) + mark);
    const rounded = source.replace(production.color, channel.color);

    // Icon Composer centers each SVG at its declared point size on a 1024pt canvas.
    outputs.set(
      composer + "Assets/text.svg",
      Buffer.from(svg(mark).replace("<svg ", '<svg width="1024" height="1024" ') + "\n"),
    );
    const rgb = [1, 3, 5]
      .map((offset) => (parseInt(channel.color.slice(offset, offset + 2), 16) / 255).toFixed(5))
      .join(",");
    const project = `{
  "fill": {
    "solid": "srgb:${rgb},1.00000"
  },
  "groups": [
    {
      "layers": [
        {
          "image-name": "text.svg",
          "name": "zxcz Code",
          "glass": false
        }
      ]
    }
  ],
  "supported-platforms": {
    "circles": ["watchOS"],
    "squares": "shared"
  }
}
`;
    outputs.set(composer + "icon.json", Buffer.from(project));

    const render = (size: number) => raster(rounded, size);
    const ico = encodePngIco(
      await Promise.all(
        WINDOWS_ICON_SIZES.map(async (size) => ({ size, contents: await render(size) })),
      ),
    );
    outputs.set(pngBase + "-ios-1024.png", await raster(appIcon, 1024));
    outputs.set(pngBase + "-universal-1024.png", await render(1024));
    // Apple's desktop safe area is an 824px icon centered in a transparent 1024px square.
    const mac = await sharp({
      create: { width: 1024, height: 1024, channels: 4, background: "#00000000" },
    })
      .composite([{ input: await render(824), left: 100, top: 100 }])
      .png()
      .toBuffer();
    outputs.set(pngBase + "-macos-1024.png", mac);
    outputs.set(webBase + "-windows.ico", ico);
    outputs.set(webBase + "-web-favicon.ico", ico);
    for (const [suffix, size] of [
      ["apple-touch-180", 180],
      ["favicon-16x16", 16],
      ["favicon-32x32", 32],
      ["icon-192x192", 192],
      ["icon-512x512", 512],
    ] as const) {
      outputs.set(
        `${webBase}-web-${suffix}.png`,
        await (suffix === "apple-touch-180" ? raster(appIcon, size) : render(size)),
      );
    }
    const publicDir = channel.dir === "dev" ? "apps/web/public" : "apps/marketing/public";
    if (channel.dir !== "nightly") {
      for (const entry of resolveWebIconOverrides(channel.brand, publicDir)) {
        if (channel.dir === "prod" && entry.targetRelativePath.includes("/icon-")) continue;
        const data = outputs.get(entry.sourceRelativePath);
        if (!data) throw new Error(`Missing generated icon ${entry.sourceRelativePath}`);
        outputs.set(entry.targetRelativePath, data);
      }
    }
  }

  const card = svg(
    `<rect width="1200" height="630" fill="#09090B"/><path d="M0 315H360m480 0h360" stroke="#27272A" stroke-width="2"/><circle cx="360" cy="315" r="6" fill="#38BDF8"/><circle cx="840" cy="315" r="6" fill="#FAFAFA"/><g transform="translate(456 171) scale(3)">${source.replace(/^[\s\S]*?<svg[^>]*>|<\/svg>[\s\S]*$/g, "")}</g>`,
    "0 0 1200 630",
  );
  outputs.set(
    "apps/marketing/src/assets/social-card.webp",
    await sharp(Buffer.from(card)).resize(1200, 630).webp({ lossless: true }).toBuffer(),
  );
  return outputs;
}

export async function writeBrandOutputs(outputs: ReadonlyMap<string, Buffer>, check: boolean) {
  for (const [path, contents] of outputs) {
    const url = new URL(path, root);
    if (check) {
      if (!(await NodeFSP.readFile(url)).equals(contents))
        throw new Error(`Stale brand asset: ${path}`);
    } else {
      await NodeFSP.writeFile(url, contents);
    }
  }
  NodeProcess.stdout.write(
    `${check ? "Verified" : "Wrote"} ${outputs.size} zxcz Code brand assets.\n`,
  );
}

export function checkOnly() {
  return (
    NodeUtil.parseArgs({ options: { check: { type: "boolean", default: false } } }).values.check ===
    true
  );
}
