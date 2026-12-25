import type { Order, ShippingManifest } from "./types.ts";

// Parcels the owner drops off personally. They get a waybill and a label like
// any other order, but Trans Express never hears about them: no booking, no
// tracking lookups, no courier fee, and the cash is in hand at the door.

/** `courier_name` on the manifest. It is stored, printed on the label, and is
 *  what marks a parcel as self-delivered, so don't reword it. */
export const SELF_DELIVERY_COURIER = "Own delivery";

export function isSelfDelivery(manifest: Pick<ShippingManifest, "courier_name"> | null | undefined): boolean {
  return manifest?.courier_name === SELF_DELIVERY_COURIER;
}

export function selfDeliveryWaybill(order: Pick<Order, "id" | "order_no">): string {
  return `SELF-${order.order_no || order.id.slice(0, 8).toUpperCase()}`;
}
