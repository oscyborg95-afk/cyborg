import { isPrepaid } from "@/lib/payments";
import type { Order } from "@/lib/types";
import type { ConfirmOptions } from "../components/confirm-dialog";
import { orderRef, prepaidLabel, rs } from "./order-format";

export type SelfOutcome = "delivered" | "returned";

/** What to ask before closing a parcel the owner delivered. */
export function settlePrompt(order: Order, outcome: SelfOutcome): ConfirmOptions {
  if (outcome === "returned") {
    return {
      title: `${order.customer_name} didn’t take it?`,
      message: `${orderRef(order)} is marked returned and its stock goes back on the shelf.`,
      confirmLabel: "Mark returned",
    };
  }
  return {
    title: `Delivered to ${order.customer_name}?`,
    message: isPrepaid(order)
      ? `Nothing to collect: ${prepaidLabel(order)}.`
      : `You have the ${rs(order.total_cod)} in cash. The order is closed as paid.`,
    confirmLabel: isPrepaid(order) ? "Delivered" : "Delivered, cash received",
  };
}

export async function settleSelfDelivery(orderId: string, outcome: SelfOutcome): Promise<void> {
  const res = await fetch(`/api/orders/${orderId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ status: outcome }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `The order could not be updated (${res.status}).`);
  }
}
