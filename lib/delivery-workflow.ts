import {
  getSettings,
  getTrackedOrderByWaybill,
  hasSentAlert,
  ingestDeliveryEvent,
  type DeliveryNotificationInput,
} from "./db.ts";
import {
  isRecentCourierEvent,
  ownerCallDueAt,
  type NormalizedDeliveryEvent,
} from "./delivery-events.ts";
import { bankPaymentOf, orderValue, owesRefund } from "./payments.ts";
import { phoneToChatId } from "./phone.ts";
import { makeTemplates } from "./templates.ts";
import type { BusinessSettings, Order, ShippingManifest } from "./types.ts";

function displayDate(value: string | null): string {
  if (!value) return "date not confirmed";
  return new Intl.DateTimeFormat("en-LK", {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "Asia/Colombo",
  }).format(new Date(`${value}T12:00:00+05:30`));
}

function cleanReason(reason: string): string {
  return reason
    .replace(
      /\s*(?:re-?schedule(?:d)?|next\s*delivery|re-?delivery|delivery)\s*(?:date|on|to|for)?\s*[:\-=]?\s*\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}\s*/gi,
      " "
    )
    .replace(/\s+/g, " ")
    .trim();
}

function isReschedule(status: NormalizedDeliveryEvent["status"]): boolean {
  return status === "rescheduled" || status === "branch_rescheduled";
}

function ownerAlertBody(
  order: Order,
  event: NormalizedDeliveryEvent
): string {
  const urgency = event.attemptNo >= 3
    ? "🚨 FINAL ATTEMPT RISK"
    : event.attemptNo === 2
      ? "⚠️ SECOND ATTEMPT"
      : "⚠️ DELIVERY RESCHEDULED";
  return [
    urgency,
    `Order: ${order.order_no ?? order.id}`,
    `Customer: ${order.customer_name}`,
    `Phone: ${order.phone_number}`,
    order.phone_2 ? `Phone 2: ${order.phone_2}` : "",
    `Tracking: ${event.trackingId}`,
    `Attempt: ${event.attemptNo}`,
    `Next delivery: ${displayDate(event.nextDeliveryDate)}`,
    cleanReason(event.reason) ? `Courier note: ${cleanReason(event.reason)}` : "",
    "",
    event.nextDeliveryDate
      ? "Please call the customer and confirm they will answer the courier."
      : "Please call now and set/confirm the next delivery date.",
  ].filter(Boolean).join("\n");
}

// Returns are the one event that costs real money, so they get a format nothing
// else uses: the owner should be able to tell it from a reschedule at a glance,
// without reading a word. Reschedules are frequent and batched into the daily
// digest; this stays immediate and per-parcel.
function returnAlertBody(order: Order, event: NormalizedDeliveryEvent): string {
  // A returned COD parcel just costs the courier legs. A returned bank-transfer
  // parcel means we are sitting on the customer's money and owe it back — a
  // different, louder problem, so it gets its own line.
  const refundDue = owesRefund(order) ? orderValue(order) : 0;
  const value = Number(order.total_cod);
  return [
    "🔴🔴🔴 PARCEL RETURNED 🔴🔴🔴",
    "",
    `Tracking: ${event.trackingId}`,
    `Customer: ${order.customer_name}`,
    `Phone: ${order.phone_number}`,
    `Order: ${order.order_no ?? order.id}`,
    Number.isFinite(value) && value > 0 ? `COD value lost: Rs. ${value.toLocaleString("en-LK")}` : "",
    refundDue > 0
      ? `💸 REFUND OWED: Rs. ${refundDue.toLocaleString("en-LK")} — they paid by bank transfer.`
      : "",
    `Attempts made: ${event.attemptNo}`,
    cleanReason(event.reason) ? `Courier reason: ${cleanReason(event.reason)}` : "",
    "",
    "The parcel is on its way back to you. Call the customer if you want to re-book it.",
  ].filter(Boolean).join("\n");
}

// The courier voided the waybill, almost always because it never collected
// the parcel. Unlike a return nothing was lost in transit, but the customer is
// still waiting for an order that never left, so the owner has to act.
function courierCancelAlertBody(order: Order, event: NormalizedDeliveryEvent): string {
  const value = Number(order.total_cod);
  // A prepaid order that never shipped is money we hold for nothing.
  const bank = bankPaymentOf(order);
  const prepaid = bank && bank !== "unpaid" ? orderValue(order) : 0;
  return [
    "⛔ COURIER CANCELLED THE BOOKING",
    "",
    `Tracking: ${event.trackingId}`,
    `Customer: ${order.customer_name}`,
    `Phone: ${order.phone_number}`,
    `Order: ${order.order_no ?? order.id}`,
    Number.isFinite(value) && value > 0 ? `COD value: Rs. ${value.toLocaleString("en-LK")}` : "",
    prepaid > 0
      ? `💸 PAID BY BANK TRANSFER: Rs. ${prepaid.toLocaleString("en-LK")} — re-book it or refund them.`
      : "",
    cleanReason(event.reason) ? `Courier note: ${cleanReason(event.reason)}` : "",
    "",
    "The order is now marked cancelled and its stock is back on the shelf. " +
      "If the parcel is still with you and the customer still wants it, book it again.",
  ].filter(Boolean).join("\n");
}

function customerRescheduleBody(
  base: string,
  event: NormalizedDeliveryEvent
): string {
  const details = [
    `📅 Next delivery: ${displayDate(event.nextDeliveryDate)}`,
    event.attemptNo >= 2 ? `⚠️ Delivery attempt ${event.attemptNo + 1} will be the next attempt.` : "",
  ].filter(Boolean);
  return [base, ...details].join("\n");
}

export async function processDeliveryEvent(
  event: NormalizedDeliveryEvent,
  source: "webhook" | "poll" = "poll",
  sendNotifications = true,
  // The poller replays a parcel's whole courier history on every sync; passing
  // the order it already loaded and one settings read for the run avoids
  // re-fetching both for every historical event (most of the DB egress).
  preloaded?: {
    tracked: { order: Order; manifest: ShippingManifest };
    settings: BusinessSettings;
  }
) {
  const [tracked, settings] = preloaded
    ? [preloaded.tracked, preloaded.settings]
    : await Promise.all([getTrackedOrderByWaybill(event.trackingId), getSettings()]);
  if (!tracked) throw new Error(`Unknown waybill ${event.trackingId}`);
  const templates = makeTemplates(settings.templates, settings.business_name);
  const notifications: DeliveryNotificationInput[] = [];
  const customerChat = phoneToChatId(tracked.order.phone_number);
  const ownerPhone = settings.business_phone_1.trim();
  const ownerChat = ownerPhone ? phoneToChatId(ownerPhone) : "";
  const prefix = `delivery:${tracked.order.id}:attempt:${event.attemptNo}`;
  // Owner alerts stay per-date: a new delivery date is genuinely new information
  // worth a second alert. Where the courier gave no date they collapse onto one
  // key per attempt, as before.
  const exceptionPrefix =
    isReschedule(event.status) && event.nextDeliveryDate
      ? `delivery:${tracked.order.id}:reschedule:${event.nextDeliveryDate}`
      : prefix;
  // The customer-facing key deliberately carries no attempt number. The webhook
  // reads the attempt from a payload field while the poller re-derives it from
  // history on every run, so the two disagree constantly and a key built from
  // either one lets the same reschedule through twice. Order + date is stable
  // across both paths, and the queue's per-order cooldown catches the rest.
  const customerRescheduleKey =
    `delivery:${tracked.order.id}:customer_rescheduled:${event.nextDeliveryDate ?? "pending"}`;
  const now = new Date();
  const callDueAt = isReschedule(event.status)
    ? ownerCallDueAt(event.nextDeliveryDate, event.occurredAt, now)
    : null;

  const legacyAlreadySent =
    event.status === "out_for_delivery" && event.attemptNo === 1
      ? await hasSentAlert(tracked.order.id, "out_for_delivery")
      : event.status === "delivered"
        ? await hasSentAlert(tracked.order.id, "delivered")
        : event.status === "returned_to_ho"
          ? await hasSentAlert(tracked.order.id, "returned")
          : false;

  if (event.status === "out_for_delivery" && !legacyAlreadySent) {
    notifications.push({
      recipient: "customer",
      chat_id: customerChat,
      body: templates.outForDelivery(event.trackingId),
      notification_type: "customer_out_for_delivery",
      dedupe_key: `${prefix}:customer_out_for_delivery`,
    });
  }

  if (isReschedule(event.status)) {
    // A parcel that went back to the branch is an internal courier movement;
    // the customer hears about it only once it is rescheduled for real.
    if (event.status === "rescheduled") {
      notifications.push({
        recipient: "customer",
        chat_id: customerChat,
        body: customerRescheduleBody(
          templates.rescheduledDelivery(event.trackingId),
          event
        ),
        notification_type: "customer_rescheduled",
        dedupe_key: customerRescheduleKey,
      });
    }
    if (ownerChat) {
      notifications.push({
        recipient: "owner",
        chat_id: ownerChat,
        body: ownerAlertBody(tracked.order, event),
        notification_type: "owner_reschedule_alert",
        dedupe_key: `${exceptionPrefix}:owner_reschedule_alert`,
      });
    }
  }

  if ((event.status === "failed_to_deliver" || event.status === "branch_failed") && ownerChat) {
    notifications.push({
      recipient: "owner",
      chat_id: ownerChat,
      body: ownerAlertBody(tracked.order, event),
      notification_type: "owner_delivery_failed",
      dedupe_key: `${prefix}:owner_delivery_failed`,
    });
  }

  if (event.status === "delivered" && !legacyAlreadySent) {
    notifications.push({
      recipient: "customer",
      chat_id: customerChat,
      body: templates.deliveredThanks(),
      notification_type: "customer_delivered",
      dedupe_key: `delivery:${tracked.order.id}:customer_delivered`,
    });
  }

  if (event.status === "returned_to_ho") {
    if (!legacyAlreadySent) {
    notifications.push({
      recipient: "customer",
      chat_id: customerChat,
      body: templates.returnedApology(),
      notification_type: "customer_returned",
      dedupe_key: `delivery:${tracked.order.id}:customer_returned`,
    });
    }
    if (ownerChat) {
      notifications.push({
        recipient: "owner",
        chat_id: ownerChat,
        body: returnAlertBody(tracked.order, event),
        notification_type: "owner_terminal_return",
        dedupe_key: `delivery:${tracked.order.id}:owner_terminal_return`,
      });
    }
  }

  // Never a customer message: the parcel was not sent, so the "returned"
  // apology would be false, and these surface weeks late. The owner hears
  // only about a recent one; a backlog found late is just closed quietly.
  if (event.status === "cancelled" && ownerChat && isRecentCourierEvent(event.occurredAt, now)) {
    notifications.push({
      recipient: "owner",
      chat_id: ownerChat,
      body: courierCancelAlertBody(tracked.order, event),
      notification_type: "owner_courier_cancelled",
      dedupe_key: `delivery:${tracked.order.id}:owner_courier_cancelled`,
    });
  }

  return ingestDeliveryEvent({
    event_key: event.eventKey,
    tracking_id: event.trackingId,
    status: event.status,
    attempt_no: event.attemptNo,
    reason: event.reason,
    occurred_at: event.occurredAt,
    next_delivery_date: event.nextDeliveryDate,
    call_due_at: callDueAt,
    source,
    raw_payload: event.raw as unknown as Record<string, unknown>,
    notifications: sendNotifications ? notifications : [],
  });
}
