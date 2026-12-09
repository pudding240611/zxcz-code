import { requireOptionalNativeModule } from "expo";
import {
  subscriptionUsageTimeline,
  type SubscriptionUsageSnapshot,
} from "./subscriptionUsageSnapshot";

let publication = 0;

export async function publishSubscriptionUsage(snapshot: SubscriptionUsageSnapshot) {
  if (!requireOptionalNativeModule("ExpoWidgets")) return;
  const current = ++publication;
  const { default: widget } = await import("./SubscriptionUsage");
  if (current === publication) {
    widget.updateTimeline(subscriptionUsageTimeline(snapshot, Date.now()));
  }
}
