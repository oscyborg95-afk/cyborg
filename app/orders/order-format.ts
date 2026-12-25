import type { AlertKind, Order, OrderStatus, ShippingManifest, TrackingEvent } from "@/lib/types";
import { codTotals } from "@/lib/order-list";
import { BANK_PAYMENT_META, PAYMENT_METHOD_META, bankPaymentOf, isPrepaid, orderValue, paymentMethodOf } from "@/lib/payments";

// Shared looks and small formatters for the Orders page components.

/** One line of the list: an order with everything the page knows about it. */
export interface OrderRow {
  order: Order;
  manifest?: ShippingManifest;
  latest?: TrackingEvent;
  /** Display name of the courier branch, "" when unknown. */
  branch: string;
  /** Has a timeline or a customer alert worth opening. */
  trackable: boolean;
  duplicate: boolean;
  /** The owner drops this parcel off; the courier has never heard of it. */
  selfDelivery: boolean;
  /** Sold on the owner's own account, so "Deliver myself" is allowed. */
  ownAccount: boolean;
  /** Only set when the business sells for more than one account. */
  sellerName?: string;
}

export const STATUS_STYLE: Record<OrderStatus, string> = {
  pending: "bg-gold/25 text-gold-dark",
  booked: "bg-sky-tint text-sky-dark",
  delivered: "bg-pond text-frog-dark",
  returned: "bg-flame-tint text-flame-dark",
  cancelled: "bg-surface-soft text-ink-soft line-through",
};

export const STATUS_LABEL: Record<OrderStatus, string> = {
  pending: "Pending",
  booked: "Booked",
  delivered: "Delivered",
  returned: "Returned",
  cancelled: "Cancelled",
};

// Customer tracking alerts — friendly label per kind, and which order status
// each one is naturally sent at (used to decide which send buttons to surface).
export const ALERT_LABELS: Record<AlertKind, string> = {
  out_for_delivery: "🛵 Out for delivery",
  delivered: "💚 Delivered thank-you",
  returned: "↩️ Redeliver offer",
};
export const ALERT_FOR_STATUS: Record<AlertKind, OrderStatus> = {
  out_for_delivery: "booked",
  delivered: "delivered",
  returned: "returned",
};

// Visual style for each timeline outcome.
export const OUTCOME_STYLE: Record<string, { dot: string; label: string; emoji: string }> = {
  booked: { dot: "bg-sky", label: "Booked", emoji: "📦" },
  in_transit: { dot: "bg-gold", label: "In transit", emoji: "🚚" },
  delivered: { dot: "bg-frog", label: "Delivered", emoji: "✅" },
  returned: { dot: "bg-flame", label: "Returned", emoji: "↩️" },
  cancelled: { dot: "bg-ink-soft", label: "Cancelled by courier", emoji: "⛔" },
};

export function fmtDateTime(iso: string): string {
  return new Date(iso).toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function fmtDay(iso: string): string {
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

export const rs = (amount: number | string) => `Rs. ${Number(amount || 0).toLocaleString("en-LK")}`;

/** What the row shows as its amount: a prepaid order shows its value, not Rs. 0. */
export const shownAmount = (order: Order) => rs(isPrepaid(order) ? orderValue(order) : order.total_cod);

export const orderRef = (order: Pick<Order, "id" | "order_no">) => order.order_no || order.id.slice(0, 8);

export const sumCod = (orders: Order[]) => orders.reduce((sum, o) => sum + Number(o.total_cod || 0), 0);

/** The COD in a set of orders, in words: only money that can really come in. */
export function codParts(orders: Order[]): string[] {
  const { toCollect, delivered } = codTotals(orders);
  const parts = [];
  if (toCollect > 0) parts.push(`${rs(toCollect)} to collect`);
  if (delivered > 0) parts.push(`${rs(delivered)} delivered`);
  return parts.length > 0 ? parts : ["No COD"];
}

/** How a prepaid or replacement order was settled; null for COD. */
export function prepaidLabel(order: Order): string | null {
  if (!isPrepaid(order)) return null;
  const meta = PAYMENT_METHOD_META[paymentMethodOf(order)];
  const bank = bankPaymentOf(order);
  return `${meta.emoji} ${meta.label}${bank ? ` · ${BANK_PAYMENT_META[bank].label}` : ""}`;
}

/** The amount for a sentence: a prepaid order is worth something, but collects nothing. */
export const amountInWords = (order: Order) =>
  isPrepaid(order) ? `worth ${rs(orderValue(order))}, courier collects Rs. 0` : rs(order.total_cod);

/** Why this order cannot be archived right now, or null when it can. */
export function archiveBlockedReason(order: Order): string | null {
  if (order.order_status === "booked") return "Wait until this order is delivered or returned";
  if (order.order_status === "delivered" && !order.remitted_at) return "Record the COD payout before archiving";
  return null;
}
