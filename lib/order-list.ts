import type { Order, ShippingManifest } from "./types.ts";
import { findDuplicates, type DuplicateMatch } from "./risk.ts";

// Pure rules behind the Orders list: what the search box matches, which ticks
// survive a filter change, and what "Book selected" / "Print selected" may
// touch. Booking sends real couriers and moves real money, so the rules live
// here where they can be tested.

// ---- Search ------------------------------------------------------------------

type SearchableOrder = Pick<
  Order,
  "order_no" | "customer_name" | "phone_number" | "phone_2" | "city" | "district" | "item_name" | "order_status"
>;

export function matchesOrderSearch(
  order: SearchableOrder,
  query: string,
  extra: { trackingId?: string | null; branch?: string | null } = {}
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [
    order.order_no ?? "",
    extra.branch ?? "",
    order.customer_name,
    order.phone_number,
    order.phone_2,
    order.city,
    order.district,
    order.item_name,
    order.order_status,
    extra.trackingId ?? "",
  ]
    .join(" ")
    .toLowerCase()
    .includes(q);
}

// ---- Selection ---------------------------------------------------------------

// Ticks only ever cover orders on screen. Returns the same set when nothing
// was dropped, so callers can compare by reference.
export function pruneSelection(selected: Set<string>, shownIds: ReadonlySet<string>): Set<string> {
  let dropped = false;
  const kept = new Set<string>();
  for (const id of selected) {
    if (shownIds.has(id)) kept.add(id);
    else dropped = true;
  }
  return dropped ? kept : selected;
}

export interface SkippedGroup {
  reason: string;
  count: number;
}

function countReasons(reasons: string[]): SkippedGroup[] {
  const counts = new Map<string, number>();
  for (const reason of reasons) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  return [...counts].map(([reason, count]) => ({ reason, count }));
}

const STATUS_REASON: Record<Order["order_status"], string> = {
  pending: "pending",
  booked: "already booked",
  delivered: "already delivered",
  returned: "returned",
  cancelled: "cancelled",
};

// ---- Bulk booking --------------------------------------------------------------

export interface FlaggedBooking {
  order: Order;
  duplicates: DuplicateMatch[];
  /** A booking for it already failed and may have reached the courier. */
  failedBefore: boolean;
}

export interface BulkBookingPlan {
  /** Safe to start ticked. */
  clear: Order[];
  /** Must start unticked: only a deliberate tick books them. */
  flagged: FlaggedBooking[];
  skipped: SkippedGroup[];
}

// Every pending ticked order is checked against ALL loaded orders, which
// includes the other orders in the same batch.
export function planBulkBooking(
  orders: Order[],
  selected: ReadonlySet<string>,
  failedIds: ReadonlySet<string> = new Set(),
  /** Why a pending order can't go this way, or null when it can. */
  refuse: (order: Order) => string | null = () => null
): BulkBookingPlan {
  const ticked = orders.filter((o) => selected.has(o.id));
  const clear: Order[] = [];
  const flagged: FlaggedBooking[] = [];
  const skipped: string[] = [];
  for (const order of ticked) {
    if (order.order_status !== "pending") {
      skipped.push(STATUS_REASON[order.order_status]);
      continue;
    }
    const refused = refuse(order);
    if (refused) {
      skipped.push(refused);
      continue;
    }
    const duplicates = findDuplicates(orders, order);
    const failedBefore = failedIds.has(order.id);
    if (duplicates.length > 0 || failedBefore) flagged.push({ order, duplicates, failedBefore });
    else clear.push(order);
  }
  return { clear, flagged, skipped: countReasons(skipped) };
}

/** localStorage key: bookings that were sent but never confirmed as booked. */
export const UNCONFIRMED_BOOKINGS_KEY = "orders:unconfirmed-bookings";

type SmallStorage = Pick<Storage, "getItem" | "setItem">;

export function readUnconfirmed(storage: SmallStorage): string[] {
  try {
    const value: unknown = JSON.parse(storage.getItem(UNCONFIRMED_BOOKINGS_KEY) ?? "[]");
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

// Marked before the request goes out and cleared only when it is confirmed, so
// a failure, a reload or a closed tab all leave the warning behind.
export function markUnconfirmed(storage: SmallStorage, id: string, unconfirmed: boolean): void {
  try {
    const ids = new Set(readUnconfirmed(storage));
    if (unconfirmed) ids.add(id);
    else ids.delete(id);
    storage.setItem(UNCONFIRMED_BOOKINGS_KEY, JSON.stringify([...ids]));
  } catch {
    // Storage blocked: the page still remembers it until it is reloaded.
  }
}

// Only a pending order can be booked again, and every pending order is always
// loaded, so anything else no longer needs the warning.
export function pendingUnconfirmed(
  ids: Iterable<string>,
  orders: ReadonlyArray<Pick<Order, "id" | "order_status">>
): Set<string> {
  const pending = new Set(orders.filter((o) => o.order_status === "pending").map((o) => o.id));
  return new Set([...ids].filter((id) => pending.has(id)));
}

export interface BookingRunResult<T> {
  booked: Array<{ id: string; result: T }>;
  failed: { id: string; message: string } | null;
  /** Never sent to the courier. */
  notAttempted: string[];
}

// Books one order at a time and stops at the first failure. A failed request
// may still have reached the courier, so nothing here ever tries an order twice
// or carries on past one.
export async function runBookings<T>(
  ids: readonly string[],
  book: (id: string) => Promise<T>,
  options: {
    shouldStop?: () => boolean;
    onStart?: (id: string, index: number) => void;
    onBooked?: (id: string, result: T) => void;
  } = {}
): Promise<BookingRunResult<T>> {
  const queue = [...new Set(ids)];
  const booked: BookingRunResult<T>["booked"] = [];
  for (let i = 0; i < queue.length; i++) {
    if (options.shouldStop?.()) return { booked, failed: null, notAttempted: queue.slice(i) };
    const id = queue[i];
    options.onStart?.(id, i);
    let result: T;
    try {
      result = await book(id);
    } catch (err) {
      return {
        booked,
        failed: { id, message: err instanceof Error && err.message ? err.message : "Booking failed" },
        notAttempted: queue.slice(i + 1),
      };
    }
    booked.push({ id, result });
    options.onBooked?.(id, result);
  }
  return { booked, failed: null, notAttempted: [] };
}

// ---- Bulk printing -------------------------------------------------------------

/** Most invoices one hand-over (and one /api/invoices read) may carry. */
export const MAX_PICKED_INVOICES = 300;

/** sessionStorage key carrying the ticked ids to /invoices?picked=1. */
export const PICKED_INVOICES_KEY = "invoices:picked";

export interface PrintPlan {
  ids: string[];
  skipped: SkippedGroup[];
}

export function planPrint(
  orders: Order[],
  selected: ReadonlySet<string>,
  manifestByOrder: ReadonlyMap<string, Pick<ShippingManifest, "tracking_id">>
): PrintPlan {
  const ids: string[] = [];
  const skipped: string[] = [];
  for (const order of orders) {
    if (!selected.has(order.id)) continue;
    if (order.order_status === "cancelled") skipped.push("cancelled");
    else if (!manifestByOrder.get(order.id)?.tracking_id) skipped.push("no waybill yet");
    else ids.push(order.id);
  }
  return { ids, skipped: countReasons(skipped) };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Order ids from outside (a request body, sessionStorage). null = not a usable
// list, so a bad hand-over is refused instead of printing something else.
export function parsePickedIds(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  if (!value.every((id): id is string => typeof id === "string" && UUID.test(id))) return null;
  const ids = [...new Set(value.map((id) => id.toLowerCase()))];
  return ids.length > 0 && ids.length <= MAX_PICKED_INVOICES ? ids : null;
}

/** "2 already booked, 1 cancelled" */
export function describeSkipped(skipped: SkippedGroup[]): string {
  return skipped.map((s) => `${s.count} ${s.reason}`).join(", ");
}

/**
 * COD split by what it means: still to be collected (pending, booked) or
 * delivered. Returned and cancelled orders bring in nothing, so they count for
 * nothing. Prepaid and replacement orders carry Rs. 0 already.
 */
export function codTotals(orders: readonly Order[]): { toCollect: number; delivered: number } {
  let toCollect = 0;
  let delivered = 0;
  for (const order of orders) {
    const cod = Number(order.total_cod) || 0;
    if (order.order_status === "pending" || order.order_status === "booked") toCollect += cod;
    else if (order.order_status === "delivered") delivered += cod;
  }
  return { toCollect, delivered };
}
