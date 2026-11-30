import Link from "next/link";
import type { CSSProperties, ReactNode } from "react";
import type { Order } from "@/lib/types";
import { branchDisplayName, branchHue } from "@/lib/courier-branches";
import { orderValue } from "@/lib/payments";
import { Card } from "./ui";

export type HistoryOrder = Order & { tracking_id?: string | null; courier_branch?: string | null };

const STATUS_PILL: Record<string, string> = {
  pending: "bg-gold/25 text-gold-dark",
  booked: "bg-sky-tint text-sky-dark",
  delivered: "bg-pond text-frog-dark",
  returned: "bg-flame-tint text-flame-dark",
  cancelled: "bg-surface-soft text-ink-soft",
};

const STATUS_WORD: Record<string, string> = {
  pending: "Pending",
  booked: "With courier",
  delivered: "Delivered",
  returned: "Returned",
  cancelled: "Cancelled",
};

function day(iso: string) {
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Colombo" });
}

export function historyStats(orders: Order[]) {
  const count = (status: string) => orders.filter((order) => order.order_status === status).length;
  const delivered = count("delivered");
  const returned = count("returned");
  const settled = delivered + returned;
  return {
    total: orders.length,
    delivered,
    returned,
    active: count("pending") + count("booked"),
    cancelled: count("cancelled"),
    // Of parcels that finished, how many came back. Blank until one finishes.
    returnRate: settled > 0 ? Math.round((returned / settled) * 100) : null,
    deliveredValue: orders
      .filter((order) => order.order_status === "delivered")
      .reduce((sum, order) => sum + orderValue(order), 0),
  };
}

/** Delivered / returned / active counts with a return-rate warning. */
export function CustomerStats({ orders }: { orders: Order[] }) {
  const stats = historyStats(orders);
  const risky = stats.returnRate !== null && stats.returned > 0 && stats.returnRate >= 30;
  const tiles: Array<[string | number, string, string]> = [
    [stats.total, "Orders", "text-ink"],
    [stats.delivered, "Delivered", "text-frog-dark"],
    [stats.returned, "Returned", stats.returned ? "text-flame-dark" : "text-ink-soft"],
    [stats.active, "Active now", stats.active ? "text-sky-dark" : "text-ink-soft"],
  ];
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-4 gap-2">
        {tiles.map(([value, label, color]) => (
          <div key={label} className="rounded-xl bg-cream/70 p-2.5 text-center">
            <div className={`font-display text-xl font-extrabold ${color}`}>{value}</div>
            <div className="font-display text-[10px] font-extrabold uppercase tracking-wide text-ink-soft">{label}</div>
          </div>
        ))}
      </div>
      {stats.returnRate !== null && (
        <p
          className={`rounded-xl px-3 py-2 font-display text-xs font-extrabold ${
            risky ? "bg-flame-tint text-flame-dark" : "bg-pond/60 text-frog-dark"
          }`}
        >
          {risky ? "⚠️" : "✓"} Return rate {stats.returnRate}% · Rs. {stats.deliveredValue.toLocaleString("en-LK")} delivered
          {stats.cancelled ? ` · ${stats.cancelled} cancelled` : ""}
        </p>
      )}
    </div>
  );
}

/** Every order this customer has placed, newest first, each opening its full view. */
export function OrderHistoryList({ orders, currentId }: { orders: HistoryOrder[]; currentId?: string }) {
  if (orders.length === 0) {
    return <p className="p-6 text-center font-display text-sm font-bold text-ink-soft">No orders yet.</p>;
  }
  return (
    <ul className="divide-y-2 divide-cardline/70">
      {orders.map((order) => {
        const current = order.id === currentId;
        return (
          <li key={order.id}>
            <Link
              href={`/orders/${order.id}`}
              aria-current={current ? "page" : undefined}
              className={`block px-4 py-3 transition ${current ? "bg-pond/50" : "hover:bg-surface-soft"}`}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="truncate font-display text-sm font-extrabold text-ink">
                    {order.order_no || "Order"} · {order.item_name || "Item"}
                    {current && <span className="ml-2 text-xs text-frog-dark">(this order)</span>}
                  </p>
                  <p className="mt-0.5 text-xs font-bold text-ink-soft">
                    {day(order.created_at)} · {order.city || order.district || "—"} · Rs.{" "}
                    {orderValue(order).toLocaleString("en-LK")}
                  </p>
                </div>
                <span className={`shrink-0 rounded-lg px-2 py-1 font-display text-[10px] font-extrabold uppercase ${STATUS_PILL[order.order_status] ?? STATUS_PILL.cancelled}`}>
                  {STATUS_WORD[order.order_status] ?? order.order_status}
                </span>
              </div>
              {(order.tracking_id || order.courier_branch || order.archived_at || order.cancel_reason) && (
                <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-bold text-ink-soft">
                  {order.tracking_id && <span className="font-mono text-ink">{order.tracking_id}</span>}
                  {order.courier_branch && (
                    <span
                      className="branch-chip inline-flex items-center gap-1 rounded-full border-2 px-2 py-0.5 font-display text-[11px] font-extrabold"
                      style={{ "--branch-hue": branchHue(order.courier_branch) } as CSSProperties}
                    >
                      <span aria-hidden className="branch-chip-dot h-1.5 w-1.5 rounded-full" />
                      {branchDisplayName(order.courier_branch)}
                    </span>
                  )}
                  {order.order_status === "cancelled" && order.cancel_reason && <span>“{order.cancel_reason}”</span>}
                  {order.archived_at && <span className="rounded bg-surface-soft px-1.5 uppercase">Archived</span>}
                </div>
              )}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

export function HistoryCard({
  orders,
  currentId,
  title = "📦 Order history",
  footer,
}: {
  orders: HistoryOrder[];
  currentId?: string;
  title?: string;
  footer?: ReactNode;
}) {
  return (
    <Card className="overflow-hidden p-0">
      <div className="space-y-3 border-b-2 border-cardline p-4">
        <h2 className="font-display text-lg font-extrabold text-ink">{title}</h2>
        <CustomerStats orders={orders} />
      </div>
      <OrderHistoryList orders={orders} currentId={currentId} />
      {footer}
    </Card>
  );
}
