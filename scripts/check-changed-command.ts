// @effect-diagnostics nodeBuiltinImport:off
import * as NodeURL from "node:url";

export function vitePlusCommand(
  args: ReadonlyArray<string>,
): [command: string, args: Array<string>] {
  // Prefer the workspace CLI over PATH, even when the command runs in a temporary install.
  // Using Node also avoids spawning a Windows .cmd shim through a shell.
  let entry: string;
  try {
    entry = import.meta.resolve("vite-plus/bin");
  } catch {
    return ["vp", [...args]];
  }
  return [process.execPath, [NodeURL.fileURLToPath(entry), ...args]];
}

export const vitePlusCacheFlag = (value: string | undefined): "--cache" | "--no-cache" =>
  value === "0" ? "--no-cache" : "--cache";
