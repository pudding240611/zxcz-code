import { withProviderPrivacyDefaults } from "@t3tools/provider-core/server/instanceEnvironment";
import { providerProbeEnvironment } from "@t3tools/provider-core/server/snapshotProbe";

/** Keep driver defaults below explicit update settings, including for probes. */
export function grokProbeEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return withProviderPrivacyDefaults("grok", providerProbeEnvironment(environment));
}
