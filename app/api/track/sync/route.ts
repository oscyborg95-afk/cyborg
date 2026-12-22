import { NextResponse } from "next/server";
import {
  getSettings,
  listExistingDeliveryEventKeys,
  listInFlightTrackedOrders,
  updateManifestBranch,
  withExclusiveTrackingSync,
} from "@/lib/db";
import { getCourierTrackingHistory } from "@/lib/couriers";
import { eventsAfterReturn, normalizeCourierHistory } from "@/lib/delivery-events";
import { processDeliveryEvent } from "@/lib/delivery-workflow";
import { processTrackingNotificationQueue } from "@/lib/tracking-notifications";

// Reconcile the courier's complete public history, not only its latest status.
// This recovers reschedules that happened between polls and makes webhook
// delivery a low-latency optimization rather than a single point of failure.
// Only these statuses are worth a WhatsApp; everything else is a silent
// checkpoint update. Branch movements alert the owner but never the customer
// (see delivery-workflow), so they still count as actionable here.
const ACTIONABLE = new Set([
  "out_for_delivery",
  "rescheduled",
  "branch_rescheduled",
  "failed_to_deliver",
  "branch_failed",
  "delivered",
  "returned_to_ho",
  "cancelled",
]);

// One courier round trip per parcel, so a shop with hundreds in flight cannot
// be walked serially inside a serverless function's lifetime. The courier's
// portal answers only ~3 lookups a second however many we send at once, so a run
// may not reach every parcel. Each run therefore starts at a random parcel and
// wraps around; a fixed order would skip the same ones every time.
const SYNC_CONCURRENCY = 5;
const SYNC_BUDGET_MS = (() => {
  const configured = Number(process.env.TRACKING_SYNC_BUDGET_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : 45_000;
})();

export async function runTrackingSync(budgetMs = SYNC_BUDGET_MS) {
  const [parcels, settings] = await Promise.all([listInFlightTrackedOrders(), getSettings()]);
  const start = Math.floor(Math.random() * parcels.length);
  const inFlight = [...parcels.slice(start), ...parcels.slice(0, start)];
  const knownEventKeys = await listExistingDeliveryEventKeys(inFlight.map((t) => t.order.id));
  const deadline = Date.now() + budgetMs;

  let delivered = 0;
  let returned = 0;
  let cancelled = 0;
  let inTransit = 0;
  let eventsAccepted = 0;
  let checked = 0;
  const failures: string[] = [];

  let cursor = 0;
  async function worker() {
    while (cursor < inFlight.length && Date.now() < deadline) {
      const tracked = inFlight[cursor++];
      const { manifest } = tracked;
      checked++;
      try {
        const { history, branch } = await getCourierTrackingHistory(manifest.tracking_id);
        if (branch && branch !== manifest.courier_branch) {
          // Cosmetic: a failed write must not cost this parcel its status sync.
          await updateManifestBranch(manifest.id, branch).catch((error) =>
            console.error(`Branch update failed for ${manifest.tracking_id}`, error)
          );
        }
        const fullHistory = normalizeCourierHistory(manifest.tracking_id, history);
        const events = tracked.returnedAt
          ? eventsAfterReturn(fullHistory, tracked.returnedAt)
          : fullHistory;
        // Still returned: nothing new to record.
        if (tracked.returnedAt && events.length === 0) continue;
        let notificationIndex = -1;
        for (let index = events.length - 1; index >= 0; index--) {
          if (ACTIONABLE.has(events[index].status)) {
            notificationIndex = index;
            break;
          }
        }
        for (const [index, event] of events.entries()) {
          if (knownEventKeys.has(event.eventKey)) continue;
          const result = await processDeliveryEvent(event, "poll", index === notificationIndex, {
            tracked,
            settings,
          });
          knownEventKeys.add(event.eventKey);
          if (!result.duplicate) eventsAccepted++;
        }
        const latest = events.at(-1);
        if (latest?.status === "delivered") delivered++;
        else if (latest?.status === "returned_to_ho") returned++;
        else if (latest?.status === "cancelled") cancelled++;
        else inTransit++;
      } catch (error) {
        failures.push(
          `${manifest.tracking_id}: ${error instanceof Error ? error.message : "failed"}`
        );
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(SYNC_CONCURRENCY, inFlight.length) }, worker)
  );

  return {
    checked,
    delivered,
    returned,
    cancelled,
    inTransit,
    eventsAccepted,
    alertsSent: 0,
    // A non-zero remaining count is normal on a large shop: later runs start
    // elsewhere in the list and reach these.
    remaining: Math.max(inFlight.length - checked, 0),
    failures,
  };
}

export async function POST() {
  try {
    const result = await withExclusiveTrackingSync(() => runTrackingSync());
    if (result === null) {
      return NextResponse.json({
        skipped: true,
        checked: 0,
        delivered: 0,
        returned: 0,
        cancelled: 0,
        inTransit: 0,
        eventsAccepted: 0,
        alertsSent: 0,
        remaining: 0,
        failures: [],
      });
    }
    const notifications = await processTrackingNotificationQueue(100);
    return NextResponse.json({
      ...result,
      alertsSent: notifications.sent,
      notificationFailures: notifications.failed,
      skipped: false,
    });
  } catch (error) {
    console.error("Tracking sync failed", error);
    return NextResponse.json(
      { error: "Courier tracking could not be refreshed. Please try again shortly." },
      { status: 500 }
    );
  }
}
