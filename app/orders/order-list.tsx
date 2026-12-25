"use client";

// The list itself: a dense table on desktop, compact cards below `lg`. Only one
// of the two is ever mounted. Each row shows one main action; the rest sit in
// its "⋯" menu.

import { useEffect, useRef, type CSSProperties, type ReactNode } from "react";
import Link from "next/link";
import { branchHue, findCourierBranch, phoneHref } from "@/lib/courier-branches";
import { BANK_PAYMENT_META, PAYMENT_METHOD_META, bankPaymentOf, isPrepaid, owesRefund, orderValue, paymentMethodOf } from "@/lib/payments";
import type { Order } from "@/lib/types";
import { ActionMenu, type ActionItem } from "../components/action-menu";
import {
  OUTCOME_STYLE,
  STATUS_LABEL,
  STATUS_STYLE,
  archiveBlockedReason,
  fmtDateTime,
  fmtDay,
  orderRef,
  rs,
  shownAmount,
  type OrderRow,
} from "./order-format";
import type { SelfOutcome } from "./self-delivery";

export interface OrderActions {
  book: (order: Order) => void;
  selfDeliver: (order: Order) => void;
  settle: (order: Order, outcome: SelfOutcome) => void;
  offerRedelivery: (order: Order) => void;
  timeline: (order: Order) => void;
  changeStatus: (order: Order) => void;
  changeSeller: (order: Order) => void;
  copy: (order: Order) => void;
  rebook: (order: Order) => void;
  cancel: (order: Order) => void;
  undoCancel: (order: Order) => void;
  archive: (order: Order) => void;
}

interface ListProps {
  rows: OrderRow[];
  selected: ReadonlySet<string>;
  onToggle: (id: string) => void;
  actions: OrderActions;
  /** Orders with a request in flight, and what it is doing. */
  busy: ReadonlyMap<string, string>;
  /** True while a booking is in flight: no second one may start beside it. */
  bookingLocked: boolean;
  /** The business sells for several accounts, so the seller can be changed. */
  manySellers: boolean;
}

export function SelectAll({
  total,
  ticked,
  onChange,
  children,
}: {
  total: number;
  ticked: number;
  onChange: (all: boolean) => void;
  /** Visible label; without one the box names itself. */
  children?: ReactNode;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = ticked > 0 && ticked < total;
  }, [ticked, total]);
  return (
    <label className="flex min-h-11 cursor-pointer items-center gap-2 font-display text-sm font-extrabold text-ink lg:min-h-9 lg:justify-center">
      <input
        ref={ref}
        type="checkbox"
        checked={total > 0 && ticked === total}
        disabled={total === 0}
        aria-label={`Select all ${total} shown orders`}
        onChange={() => onChange(ticked < total)}
        className="h-5 w-5 accent-[var(--color-frog)]"
      />
      {children}
    </label>
  );
}

const badge = "inline-flex max-w-full items-center rounded-full px-2 py-0.5 font-display text-xs font-extrabold leading-4";

function StatusBadge({ order }: { order: Order }) {
  return <span className={`${badge} ${STATUS_STYLE[order.order_status]}`}>{STATUS_LABEL[order.order_status]}</span>;
}

function DuplicateFlag() {
  return (
    <span
      className={`${badge} shrink-0 bg-flame-tint text-flame-dark`}
      title="Another live order from this customer was raised within 72h. Check it isn't the same parcel."
    >
      ⚠️ Possible duplicate
    </span>
  );
}

function RefundFlag({ order }: { order: Order }) {
  const detail = `Paid by bank transfer and the parcel came back. ${rs(orderValue(order))} is still yours to send back.`;
  return (
    <span className={`${badge} relative bg-flame-tint text-flame-dark`} title={detail}>
      💸 Refund owed<span className="sr-only">. {detail}</span>
    </span>
  );
}

function BranchTag({ name }: { name: string }) {
  return (
    <span
      className="branch-chip inline-flex min-w-0 items-center gap-1 rounded-full border-2 px-1.5 font-display text-xs font-extrabold leading-4"
      style={{ "--branch-hue": branchHue(name) } as CSSProperties}
      title={`${name} branch`}
    >
      <span aria-hidden className="branch-chip-dot h-1.5 w-1.5 shrink-0 rounded-full" />
      <span className="truncate">{name}</span>
    </span>
  );
}

const payoutText = ({ order, selfDelivery }: OrderRow) =>
  order.order_status !== "delivered" ? null : selfDelivery ? (isPrepaid(order) ? null : "💵 Cash received") : order.remitted_at ? "💵 Paid out" : "⏳ Awaiting payout";

const cancelText = (order: Order) => (order.order_status === "cancelled" ? `🚫 ${order.cancel_reason || "No reason given"}` : null);
const cancelTitle = (order: Order) => (order.cancelled_at ? `Cancelled ${fmtDateTime(order.cancelled_at)}` : undefined);

function paymentText(order: Order): string | null {
  if (!isPrepaid(order)) return null;
  const meta = PAYMENT_METHOD_META[paymentMethodOf(order)];
  const bank = bankPaymentOf(order);
  return bank ? `${meta.emoji} ${meta.short} · ${bank === "unchecked" ? "Not checked" : BANK_PAYMENT_META[bank].label}` : `${meta.emoji} ${meta.short}`;
}

function checkpointText({ manifest, latest }: OrderRow): string {
  if (latest) return `${OUTCOME_STYLE[latest.outcome]?.emoji ?? "🚚"} ${latest.checkpoint}`;
  return manifest ? "📦 Booked with courier" : "";
}

/** For an order without a waybill: only a pending one is still waiting for it. */
const noWaybillText = (order: Order) => (order.order_status === "pending" ? "Not booked yet" : "No waybill");

const place = (order: Order) =>
  [order.city, order.district].filter((part, i, all) => part && all.indexOf(part) === i).join(", ") || "Location not set";

const phones = (order: Order) => [order.phone_number, order.phone_2].filter(Boolean).join(" / ");

function menuItems(row: OrderRow, actions: OrderActions, manySellers: boolean, bookingLocked: boolean): ActionItem[] {
  const { order, manifest, trackable } = row;
  const status = order.order_status;
  const items: ActionItem[] = [{ key: "open", icon: "📄", label: "Open order", href: `/orders/${order.id}` }];
  if (status === "pending" && row.ownAccount) {
    items.push({
      key: "self",
      icon: "🛵",
      label: "Deliver myself",
      hint: "Makes a label, nothing goes to the courier",
      disabled: bookingLocked,
      onSelect: () => actions.selfDeliver(order),
    });
  }
  if (status === "booked" && row.selfDelivery) {
    items.push({
      key: "refused",
      icon: "↩️",
      label: "Returned",
      hint: "The customer didn’t take it",
      onSelect: () => actions.settle(order, "returned"),
    });
  }
  if (trackable) {
    items.push({ key: "timeline", icon: "🧭", label: "Timeline & customer alerts", onSelect: () => actions.timeline(order) });
  }
  items.push({ key: "copy", icon: "📋", label: "Copy confirmation", onSelect: () => actions.copy(order) });
  if (manifest?.pdf_label_url) {
    items.push({ key: "label", icon: "🏷️", label: "Courier label PDF", href: manifest.pdf_label_url, external: true });
  }
  for (const phone of (row.branch && findCourierBranch(row.branch)?.phones) || []) {
    items.push({ key: `call-${phone}`, icon: "📞", label: `Call ${row.branch} branch`, hint: phone, href: phoneHref(phone), external: true });
  }
  if (status === "returned") {
    items.push({
      key: "rebook",
      icon: "🔁",
      label: "Re-book order",
      hint: "Creates a fresh pending order",
      divider: true,
      onSelect: () => actions.rebook(order),
    });
  }
  items.push({
    key: "status",
    icon: "🔖",
    label: "Change status",
    divider: status !== "returned",
    onSelect: () => actions.changeStatus(order),
  });
  if (!order.remitted_at && manySellers) {
    items.push({ key: "seller", icon: "👤", label: "Change seller", onSelect: () => actions.changeSeller(order) });
  }
  if (status === "cancelled") {
    items.push({ key: "undo", icon: "↩️", label: "Undo cancel", onSelect: () => actions.undoCancel(order) });
  }
  if (status === "pending" || status === "booked") {
    items.push({ key: "cancel", icon: "🚫", label: "Cancel order", danger: true, divider: true, onSelect: () => actions.cancel(order) });
  }
  const blocked = archiveBlockedReason(order);
  items.push({
    key: "archive",
    icon: "🗄️",
    label: "Archive order",
    hint: blocked ?? undefined,
    disabled: Boolean(blocked),
    divider: status !== "pending" && status !== "booked",
    onSelect: () => actions.archive(order),
  });
  return items;
}

// Row buttons are tinted, not solid: the solid fills belong to "Add order" and
// to "Book N" in the bar. Only Book carries colour, so it leads its row.
const TINT = {
  book: "border-frog-edge bg-pond text-frog-dark",
  plain: "border-cardline bg-surface text-ink",
};

function MainAction({ row, actions, busy, bookingLocked }: { row: OrderRow } & Pick<ListProps, "actions" | "busy" | "bookingLocked">) {
  const { order } = row;
  const working = busy.get(order.id);
  const button = (tint: keyof typeof TINT, icon: string, label: ReactNode, name: string, run: (order: Order) => void, locked = false) => (
    <button
      type="button"
      disabled={Boolean(working) || locked}
      onClick={() => run(order)}
      aria-label={`${name} ${order.customer_name}`}
      className={`btn3d min-h-11 shrink-0 whitespace-nowrap border-2 !gap-1.5 !px-3 !py-0 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-frog lg:min-h-10 lg:!text-xs ${TINT[tint]}`}
    >
      {working ?? (
        <>
          <span aria-hidden="true" className="max-[359px]:hidden">{icon}</span>
          <span>{label}</span>
        </>
      )}
    </button>
  );
  if (order.order_status === "pending") return button("book", "🚀", "Book", "Book with the courier:", actions.book, bookingLocked);
  if (order.order_status === "booked" && row.selfDelivery) {
    return button("book", "✅", "Delivered", "Mark as delivered by you:", (o) => actions.settle(o, "delivered"));
  }
  if (order.order_status === "returned") {
    // Two short lines on phones, so the waybill beside it keeps its room.
    const label = (
      <>
        Offer <br className="lg:hidden" />
        redelivery
      </>
    );
    return button("plain", "💬", label, "Offer redelivery to", actions.offerRedelivery);
  }
  return row.trackable ? button("plain", "🧭", "Timeline", "Timeline for", actions.timeline) : null;
}

function RowMenu({ row, actions, manySellers, bookingLocked }: { row: OrderRow } & Pick<ListProps, "actions" | "manySellers" | "bookingLocked">) {
  return (
    <ActionMenu
      label={`More actions for ${row.order.customer_name}`}
      title={`${row.order.customer_name} · ${orderRef(row.order)}`}
      items={menuItems(row, actions, manySellers, bookingLocked)}
      className="h-11 w-11 lg:h-10 lg:w-10"
    />
  );
}

// ---- Phone and tablet ---------------------------------------------------------

export function OrderCards({ rows, selected, onToggle, manySellers, ...rest }: ListProps) {
  return (
    <ul className="grid grid-cols-1 gap-2.5 md:grid-cols-2" aria-label="Orders">
      {rows.map((row) => {
        const { order, manifest } = row;
        const ticked = selected.has(order.id);
        const payment = paymentText(order);
        const payout = payoutText(row);
        const cancelled = cancelText(order);
        const refund = owesRefund(order);
        // One short note fits beside the date; anything more gets the flag line.
        const side = refund ? <RefundFlag order={order} /> : (cancelled ?? payment ?? payout ?? (row.duplicate ? <DuplicateFlag /> : null));
        const duplicateBelow = row.duplicate && Boolean(refund || cancelled || payment || payout);
        const flags = duplicateBelow || (payment && payout);
        const checkpoint = manifest && checkpointText(row);
        return (
          <li
            key={order.id}
            data-order-row
            className={`rounded-2xl border-2 px-3 py-1.5 shadow-[0_3px_0_var(--color-cardline)] transition-colors ${
              ticked ? "border-frog bg-pond/60" : "border-cardline bg-surface"
            }`}
          >
            <div className="flex">
              <label className="-my-2 -ml-3 flex w-11 shrink-0 cursor-pointer justify-center pt-3">
                <input
                  type="checkbox"
                  checked={ticked}
                  onChange={() => onToggle(order.id)}
                  aria-label={`Select ${order.customer_name}`}
                  className="h-5 w-5 accent-[var(--color-frog)]"
                />
              </label>
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline justify-between gap-2">
                  <h2 className="min-w-0 font-display text-base font-extrabold leading-6 text-ink">
                    <Link href={`/orders/${order.id}`} className="-my-2.5 block truncate py-2.5 hover:underline">
                      {order.customer_name}
                    </Link>
                  </h2>
                  <span className="shrink-0 font-display text-base font-extrabold leading-6 tabular-nums text-ink">{shownAmount(order)}</span>
                </div>
                <div className="flex items-center justify-between gap-2 text-xs font-bold leading-5 text-ink-soft">
                  <span className="truncate">
                    {order.order_no && `${order.order_no} · `}
                    {phones(order)}
                  </span>
                  <StatusBadge order={order} />
                </div>
                <div className="flex items-center justify-between gap-2 text-xs font-bold leading-5 text-ink-soft">
                  <span className="truncate">
                    <time dateTime={order.created_at}>{fmtDay(order.created_at)}</time> · {place(order)}
                  </span>
                  {side && (
                    <span className="max-w-[60%] shrink-0 truncate" title={cancelled ? [cancelled, cancelTitle(order)].filter(Boolean).join(" · ") : undefined}>
                      {side}
                    </span>
                  )}
                </div>
                {flags && (
                  <div className="mt-0.5 flex flex-wrap items-center gap-1 text-xs font-bold text-ink-soft">
                    {duplicateBelow && <DuplicateFlag />}
                    {payment && payout && <span>{payout}</span>}
                  </div>
                )}
              </div>
            </div>
            {checkpoint && (
              <p className="flex items-center gap-2 text-xs font-bold leading-5 text-ink-soft">
                <span className="min-w-0 flex-1 truncate" title={checkpoint}>{checkpoint}</span>
                {row.branch && (
                  <span className="flex max-w-[45%] shrink-0">
                    <BranchTag name={row.branch} />
                  </span>
                )}
              </p>
            )}
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1 text-xs font-bold leading-5 text-ink-soft">
                {manifest ? (
                  <Link href={`/orders/${order.id}`} className="flex min-h-11 flex-col justify-center">
                    <span className="truncate font-mono text-ink">{manifest.tracking_id}</span>
                    {row.sellerName && <span className="truncate text-grape-dark">{row.sellerName}</span>}
                  </Link>
                ) : (
                  <>
                    <span className="block truncate">{noWaybillText(order)}</span>
                    {row.sellerName && <span className="block truncate text-grape-dark">{row.sellerName}</span>}
                  </>
                )}
              </div>
              <MainAction row={row} {...rest} />
              <RowMenu row={row} actions={rest.actions} manySellers={manySellers} bookingLocked={rest.bookingLocked} />
            </div>
          </li>
        );
      })}
    </ul>
  );
}

// ---- Desktop --------------------------------------------------------------------

export function OrderTable({ rows, selected, onToggle, onSelectAll, manySellers, ...rest }: ListProps & { onSelectAll: (all: boolean) => void }) {
  return (
    <div className="card3d overflow-hidden">
      <table className="w-full table-fixed text-left text-sm">
        <colgroup>
          <col className="w-11" />
          <col />
          <col className="hidden w-[13%] xl:table-column" />
          <col className="w-[7.5rem]" />
          <col className="w-[10.5rem]" />
          <col className="w-[21%] xl:w-[20%]" />
          <col className="hidden w-[4.25rem] xl:table-column" />
          <col className="w-[13rem]" />
        </colgroup>
        <thead>
          <tr className="border-b-2 border-cardline font-display text-xs font-extrabold text-ink-soft">
            <td className="p-0">
              <SelectAll total={rows.length} ticked={selected.size} onChange={onSelectAll} />
            </td>
            <th scope="col" className="py-1.5 pr-3">Customer</th>
            <th scope="col" className="hidden py-1.5 pr-3 xl:table-cell">Going to</th>
            <th scope="col" className="py-1.5 pr-3">Amount</th>
            <th scope="col" className="py-1.5 pr-3">Status</th>
            <th scope="col" className="py-1.5 pr-3">Courier</th>
            <th scope="col" className="hidden py-1.5 pr-3 xl:table-cell">Date</th>
            <th scope="col" className="relative py-1.5"><span className="sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const { order, manifest } = row;
            const ticked = selected.has(order.id);
            const note = cancelText(order) ?? payoutText(row);
            return (
              <tr
                key={order.id}
                data-order-row
                className={`border-b-2 border-cardline/50 transition-colors last:border-0 ${ticked ? "bg-pond/60" : "hover:bg-surface-soft/50"}`}
              >
                <td className="p-0">
                  <label className="flex min-h-16 cursor-pointer items-center justify-center">
                    <input
                      type="checkbox"
                      checked={ticked}
                      onChange={() => onToggle(order.id)}
                      aria-label={`Select ${order.customer_name}`}
                      className="h-5 w-5 accent-[var(--color-frog)]"
                    />
                  </label>
                </td>
                <td className="py-1.5 pr-3">
                  <Link
                    href={`/orders/${order.id}`}
                    title={order.customer_name}
                    className="block truncate font-display text-[15px] font-extrabold leading-5 text-ink hover:text-frog-dark hover:underline"
                  >
                    {order.customer_name}
                  </Link>
                  <p className="truncate text-xs font-semibold leading-5 text-ink-soft" title={phones(order)}>
                    {order.order_no && <span className="font-bold">{order.order_no} · </span>}
                    {phones(order)}
                  </p>
                  {/* Narrow laptops: these two columns fold in here. */}
                  <p className="truncate text-xs font-semibold leading-5 text-ink-soft xl:hidden">
                    {fmtDay(order.created_at)} · {place(order)}
                    {row.sellerName && <span className="font-bold text-grape-dark"> · {row.sellerName}</span>}
                  </p>
                </td>
                <td className="hidden py-2 pr-3 xl:table-cell">
                  <p className="truncate font-semibold leading-5 text-ink" title={place(order)}>{place(order)}</p>
                  {row.sellerName && <p className="truncate text-xs font-bold leading-5 text-grape-dark">{row.sellerName}</p>}
                </td>
                <td className="py-1.5 pr-3">
                  <p className="font-display font-extrabold leading-5 tabular-nums text-ink">{shownAmount(order)}</p>
                  {paymentText(order) && <p className="text-xs font-bold leading-4 text-ink-soft">{paymentText(order)}</p>}
                </td>
                <td className="py-1.5 pr-3">
                  <StatusBadge order={order} />
                  {note && (
                    <p className="mt-0.5 truncate text-xs font-bold leading-4 text-ink-soft" title={[note, cancelTitle(order)].filter(Boolean).join(" · ")}>
                      {note}
                    </p>
                  )}
                  {row.duplicate && <DuplicateFlag />}
                  {owesRefund(order) && <RefundFlag order={order} />}
                </td>
                <td className="py-1.5 pr-3">
                  {manifest ? (
                    <>
                      <div className="flex min-w-0 items-center gap-1.5">
                        <Link
                          href={`/orders/${order.id}`}
                          className="shrink-0 font-mono text-xs font-bold leading-5 text-ink underline decoration-cardline underline-offset-2 hover:text-frog-dark"
                        >
                          {manifest.tracking_id}
                        </Link>
                        {row.branch && <BranchTag name={row.branch} />}
                      </div>
                      <p className="truncate text-xs font-bold leading-5 text-ink-soft" title={checkpointText(row)}>
                        {checkpointText(row)}
                      </p>
                    </>
                  ) : (
                    <span className="text-xs font-semibold text-ink-soft">{noWaybillText(order)}</span>
                  )}
                </td>
                <td className="hidden py-2 pr-3 text-xs font-bold text-ink-soft xl:table-cell">
                  <time dateTime={order.created_at} title={fmtDateTime(order.created_at)}>{fmtDay(order.created_at)}</time>
                </td>
                <td className="py-1.5 pr-3">
                  <div className="flex items-center justify-end gap-2">
                    <MainAction row={row} {...rest} />
                    <RowMenu row={row} actions={rest.actions} manySellers={manySellers} bookingLocked={rest.bookingLocked} />
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
