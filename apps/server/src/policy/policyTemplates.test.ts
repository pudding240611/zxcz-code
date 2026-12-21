import { assert, it } from "@effect/vitest";
import {
  WINDOWS_POLICY_GROUPS,
  WINDOWS_POLICY_LISTS,
  WINDOWS_POLICY_VALUES,
} from "@t3tools/shared/managedPolicyFile";

import { macosProfile, windowsAdml, windowsAdmx } from "./policyTemplates.ts";

it("gives every registry value the Windows reader accepts a Group Policy control", () => {
  const admx = windowsAdmx();
  const adml = windowsAdml();
  assert.include(admx, '<target prefix="zxcz" namespace="Zxcz.Policies.Code" />');
  assert.notInclude(admx, "T3Tools");
  assert.notInclude(admx, "T3Code");
  assert.include(adml, '<string id="ZxczCode">zxcz Code</string>');
  assert.include(adml, '<string id="SUPPORTED_ZxczCode">');
  assert.notInclude(adml, "T3Code");
  for (const name of Object.keys(WINDOWS_POLICY_VALUES)) {
    assert.include(admx, `valueName="${name}"`);
  }
  for (const key of Object.keys(WINDOWS_POLICY_LISTS)) {
    assert.include(admx, `key="SOFTWARE\\Policies\\zxcz\\Code\\${key}"`);
  }
  for (const name of Object.keys(WINDOWS_POLICY_GROUPS)) {
    assert.include(admx, `valueName="${name}"`);
  }
});

it("writes a macOS configuration profile targeting the de.zxcz.code domain", () => {
  const result = macosProfile(
    {
      schemaVersion: 1,
      organization: "Example Corp",
      limits: { telemetry: false },
    },
    { profile: "profile-uuid", payload: "payload-uuid" },
  );
  assert.equal(result._tag, "Valid");
  if (result._tag !== "Valid") return;
  assert.include(result.profile, "<key>PayloadType</key>\n      <string>de.zxcz.code</string>");
  assert.include(
    result.profile,
    "<key>PayloadIdentifier</key>\n      <string>de.zxcz.code.policy.payload-uuid</string>",
  );
  assert.include(
    result.profile,
    "<key>PayloadIdentifier</key>\n  <string>de.zxcz.code.policy</string>",
  );
  assert.notInclude(result.profile, "com.t3tools.t3code");
});

it("refuses a profile for a policy with a null value, which a plist cannot hold", () => {
  const profile = macosProfile(
    {
      schemaVersion: 1,
      organization: "Example Corp",
      settings: { defaultModelSelection: { value: null, locked: true } },
    },
    { profile: "profile-uuid", payload: "payload-uuid" },
  );
  assert.deepStrictEqual(profile, {
    _tag: "Invalid",
    reason:
      "settings.defaultModelSelection is null, which a configuration profile cannot hold; deploy this policy as a file.",
  });
});
