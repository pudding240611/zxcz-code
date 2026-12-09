// Vitest global setup: queue test runs (including Playwright browser tests) behind other worktrees' heavy checks.
import { acquireHeavyCheckLock } from "./lib/heavy-check-lock.ts";

export default async function setup() {
  const release = await acquireHeavyCheckLock("vitest");
  return release;
}
