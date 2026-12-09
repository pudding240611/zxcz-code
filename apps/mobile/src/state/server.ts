import { Atom } from "effect/reactivity";
import { createServerEnvironmentAtoms } from "@t3tools/client-runtime/state/server";
import {
  createOutdatedServerDescriptionCommand,
  createOutdatedServerUpdateCommand,
} from "@t3tools/client-runtime/state/outdatedServerUpdate";
import { createEnvironmentServerConfigsAtom } from "@t3tools/client-runtime/state/shell";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { environmentSession } from "./session";

export const serverEnvironment = createServerEnvironmentAtoms(connectionAtomRuntime, {
  initialConfigValueAtom: environmentSession.initialConfigValueAtom,
  usageLimitSources: true,
  usageLimitsCommand: true,
  providerCatalogsOnDemand: true,
  providerCatalogDigests: true,
  providerStatusDeltas: true,
  omitRefreshedProviders: true,
});
export const describeOutdatedServer = createOutdatedServerDescriptionCommand(connectionAtomRuntime);
export const updateOutdatedServer = createOutdatedServerUpdateCommand(connectionAtomRuntime);
export const environmentServerConfigsAtom = createEnvironmentServerConfigsAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});

export const activeEnvironmentTimeZoneAtom = Atom.make((get): string => {
  for (const config of get(environmentServerConfigsAtom).values()) {
    if (config.environment.timeZone) return config.environment.timeZone;
  }
  return "UTC";
}).pipe(Atom.withLabel("mobile-environment-timezone"));

export const activeEnvironmentLanguageAtom = Atom.make((get): string | null => {
  for (const config of get(environmentServerConfigsAtom).values()) {
    if (config.settings.language) return config.settings.language;
  }
  return null;
}).pipe(Atom.withLabel("mobile-environment-language"));
