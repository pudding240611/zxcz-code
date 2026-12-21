import {
  makeThreadTriageOutboxStore,
  ThreadTriageOutboxStorageError,
} from "@t3tools/client-runtime/platform";
import * as Effect from "effect/Effect";

import { readMigratedStorageValue, writeMigratedStorageValue } from "../lib/zxczStorage";

const KEY = "zxcz:thread-triage-outbox";

/** In localStorage, so tabs share it and clearing the environment cache keeps unsynced changes. */
export const browserThreadTriageOutboxStore = makeThreadTriageOutboxStore((next) =>
  Effect.try({
    try: () => {
      const value = next(readMigratedStorageValue(window.localStorage, KEY));
      if (value !== null) writeMigratedStorageValue(window.localStorage, KEY, value);
    },
    catch: (cause) => new ThreadTriageOutboxStorageError({ cause }),
  }),
);
