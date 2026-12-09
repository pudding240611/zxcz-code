// Queue memory-heavy checks (vp staged, knip, browser tests) across every worktree on this machine.
// Usage: node scripts/with-heavy-check-lock.ts <command> [args...]
import { runWithHeavyCheckLock } from "./lib/heavy-check-lock.ts";

const command = process.argv.slice(2);
if (command.length === 0) {
  process.stderr.write("usage: node scripts/with-heavy-check-lock.ts <command> [args...]\n");
  process.exit(2);
}
process.exit(runWithHeavyCheckLock(command, command.join(" ")));
