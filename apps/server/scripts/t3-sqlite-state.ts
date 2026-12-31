#!/usr/bin/env node

// Legacy compatibility wrapper for callers invoking apps/server/scripts/t3-sqlite-state.ts.
import { runSqliteStateMain } from "./zxcz-sqlite-state.ts";

export * from "./zxcz-sqlite-state.ts";

if (import.meta.main) {
  runSqliteStateMain();
}
