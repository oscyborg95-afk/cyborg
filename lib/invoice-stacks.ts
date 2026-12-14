import type { Order } from "./types.ts";

// The invoice printer splits a batch into stacks so each kind of parcel comes
// out on its own sheets instead of mixed together in confirmation order.

export type InvoiceStack = "zero" | "multi" | "regular";

export const INVOICE_STACKS: ReadonlyArray<{ key: InvoiceStack; label: string; short: string; emoji: string }> = [
  { key: "zero", label: "Zero parcels (Rs. 0)", short: "Zero parcels", emoji: "0️⃣" },
  { key: "multi", label: "More than 1 quantity", short: "More than 1 qty", emoji: "📦" },
  { key: "regular", label: "All other parcels", short: "Others", emoji: "🧾" },
];

type StackOrder = Pick<Order, "items" | "total_cod">;

// Units on one invoice: every line's qty added up; a legacy single-item order
// (no line items) is one unit. More than one means more to pick and pack.
export function unitCount(o: Pick<Order, "items">): number {
  if (!o.items || o.items.length === 0) return 1;
  return o.items.reduce((sum, item) => sum + (Number(item.qty) || 0), 0);
}

// Rs. 0 wins over quantity: a zero parcel is never hidden in another stack.
export function stackOf(o: StackOrder): InvoiceStack {
  if (Number(o.total_cod) <= 0) return "zero";
  return unitCount(o) > 1 ? "multi" : "regular";
}

// Non-empty stacks in print order. Orders keep their given order inside a
// stack, except that multi-quantity zero parcels go last in the zero stack.
export function splitIntoStacks<T extends StackOrder>(
  orders: T[]
): Array<(typeof INVOICE_STACKS)[number] & { orders: T[] }> {
  return INVOICE_STACKS.map((stack) => {
    const own = orders.filter((o) => stackOf(o) === stack.key);
    return {
      ...stack,
      orders:
        stack.key === "zero"
          ? [...own.filter((o) => unitCount(o) <= 1), ...own.filter((o) => unitCount(o) > 1)]
          : own,
    };
  }).filter((stack) => stack.orders.length > 0);
}
