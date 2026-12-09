#!/usr/bin/env node

// @effect-diagnostics nodeBuiltinImport:off - This maintenance entry point reads the original artwork.
import * as NodeFSP from "node:fs/promises";
import { checkOnly, renderBrandIcons, writeBrandOutputs } from "./lib/zxcz-code-icons.ts";

const source = await NodeFSP.readFile(
  new URL("../.github/readme/zxcz-code.svg", import.meta.url),
  "utf8",
);
await writeBrandOutputs(await renderBrandIcons(source), checkOnly());
