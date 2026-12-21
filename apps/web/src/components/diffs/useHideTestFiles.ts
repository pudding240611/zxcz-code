import * as Schema from "effect/Schema";

import { useLocalStorage } from "~/hooks/useLocalStorage";

const HIDE_TEST_FILES_STORAGE_KEY = "zxcz:diff-hide-test-files";
const LEGACY_HIDE_TEST_FILES_STORAGE_KEYS = ["t3code.diffHideTestFiles"] as const;

export function useHideTestFiles() {
  return useLocalStorage(
    HIDE_TEST_FILES_STORAGE_KEY,
    false,
    Schema.Boolean,
    LEGACY_HIDE_TEST_FILES_STORAGE_KEYS,
  );
}
