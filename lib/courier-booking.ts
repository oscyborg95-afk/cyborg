/**
 * The waybill in a Trans Express booking answer. The key around the booked
 * order has changed before: it was `order`, and since 2026-12-22 it is
 * `orders`. Missing the waybill of an accepted booking leaves the order
 * pending, and booking it again would create a second real parcel, so every
 * known wrapper is accepted.
 */
export function extractBookedWaybill(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  if (Array.isArray(data)) return data.length === 1 ? extractBookedWaybill(data[0]) : null;
  const obj = data as Record<string, unknown>;
  const id = obj.waybill_id;
  if (typeof id === "string" && id.trim()) return id.trim();
  if (typeof id === "number") return String(id);
  for (const key of ["order", "orders", "data"]) {
    const found = extractBookedWaybill(obj[key]);
    if (found) return found;
  }
  return null;
}
