import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-untranslated-copy", {
  filename: "apps/web/src/components/Example.tsx",
});

describe("t3code/no-untranslated-copy", () => {
  rule.valid("allows the product name alone", "const node = <p>zxcz Code</p>;");

  rule.invalid(
    "requires translation for instructions containing the product name",
    "const node = <p>Open zxcz Code to connect</p>;",
  );

  rule.invalid(
    "requires translation for the words outside the product name",
    "const node = <p>Build code inside the workspace</p>;",
  );
});
