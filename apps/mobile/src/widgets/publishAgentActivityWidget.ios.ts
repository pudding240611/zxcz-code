import { requireOptionalNativeModule } from "expo";

import { m, type MessageResolver } from "../i18n/messages";
import { loadPreferences } from "../persistence/imperative";
import {
  agentActivityWidgetTimeline,
  type AgentActivityWidgetSource,
} from "./agentActivityWidgetTimeline";

let last: { readonly source: AgentActivityWidgetSource; readonly publishedAt: number } | null =
  null;
let hideContentOverride: boolean | undefined;
let publication = 0;

export async function publishAgentActivityWidget(
  source: AgentActivityWidgetSource,
  resolve: MessageResolver = m,
) {
  const publishedAt = Date.now();
  last = { source, publishedAt };
  await updateTimeline(source, publishedAt, resolve);
}

/** Re-renders the last published state for a UI language switch, keeping its stale deadline. */
export async function republishAgentActivityWidget(resolve: MessageResolver) {
  if (last !== null) await updateTimeline(last.source, last.publishedAt, resolve);
}

export async function setAgentActivityWidgetPrivacy(hide: boolean) {
  hideContentOverride = hide;
  if (last === null) await publishAgentActivityWidget({ kind: "loading" });
  else await republishAgentActivityWidget(m);
}

async function updateTimeline(
  source: AgentActivityWidgetSource,
  publishedAt: number,
  resolve: MessageResolver,
) {
  if (!requireOptionalNativeModule("ExpoWidgets")) return;
  const current = ++publication;
  const preferences =
    hideContentOverride === undefined ? await loadPreferences().catch(() => null) : null;
  const hideContent =
    hideContentOverride ?? (preferences === null || preferences.hideNotificationContent === true);
  const { default: widget } = await import("./AgentActivityWidget");
  if (current === publication) {
    widget.updateTimeline(agentActivityWidgetTimeline(source, publishedAt, resolve, hideContent));
  }
}
