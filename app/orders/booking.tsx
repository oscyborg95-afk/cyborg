"use client";

// Booking with the courier, one order or a ticked batch. Each booking is a real
// parcel request, so every order is checked for duplicates first, requests go
// out one at a time, and nothing is ever retried automatically.

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  describeSkipped,
  markUnconfirmed,
  runBookings,
  type BookingRunResult,
  type BulkBookingPlan,
  type FlaggedBooking,
} from "@/lib/order-list";
import type { DuplicateMatch } from "@/lib/risk";
import type { Order, ShippingManifest } from "@/lib/types";
import { DialogShell } from "../components/dialog-shell";
import { Froggy } from "../components/froggy";
import { Button, Confetti, ProgressBar } from "../components/ui";
import { isPrepaid, orderValue } from "@/lib/payments";
import { STATUS_LABEL, orderRef, prepaidLabel, rs, sumCod } from "./order-format";

export interface BookingAnswer {
  manifest: ShippingManifest;
  reused?: boolean;
}

/** One booking request. Throws with a message the operator can act on. */
export async function requestBooking(orderId: string): Promise<BookingAnswer> {
  markUnconfirmed(localStorage, orderId, true);
  let res: Response;
  try {
    res = await fetch(`/api/orders/${orderId}/book`, { method: "POST" });
  } catch {
    throw new Error("The connection dropped before an answer came back.");
  }
  const data = (await res.json().catch(() => null)) as (Partial<BookingAnswer> & { error?: string }) | null;
  if (!res.ok) throw new Error(data?.error || `Booking failed (${res.status}).`);
  if (!data?.manifest) throw new Error("The booking answer could not be read.");
  markUnconfirmed(localStorage, orderId, false);
  return data as BookingAnswer;
}

/** Who takes the parcel: the courier, or the owner ("Deliver myself"). */
export type BookingMode = "courier" | "self";

/** Our own waybill only. A failure leaves nothing with the courier to check. */
export async function requestSelfDelivery(orderId: string): Promise<BookingAnswer> {
  const res = await fetch(`/api/orders/${orderId}/self-deliver`, { method: "POST" });
  const data = (await res.json().catch(() => null)) as (Partial<BookingAnswer> & { error?: string }) | null;
  if (!res.ok || !data?.manifest) throw new Error(data?.error || `That didn’t work (${res.status}).`);
  return data as BookingAnswer;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function DuplicateList({ matches, batchIds }: { matches: DuplicateMatch[]; batchIds?: ReadonlySet<string> }) {
  return (
    <ul className="space-y-1">
      {matches.slice(0, 4).map((match) => (
        <li key={match.order.id}>
          <strong className="font-display">{orderRef(match.order)}</strong> ·{" "}
          {isPrepaid(match.order) ? `Rs. 0, ${prepaidLabel(match.order)}` : rs(match.order.total_cod)} ·{" "}
          {match.alreadyShipped
            ? `already ${STATUS_LABEL[match.order.order_status].toLowerCase()}`
            : STATUS_LABEL[match.order.order_status].toLowerCase()}{" "}
          · {match.sameItem ? "same item" : "different item"} ·{" "}
          {match.hoursApart < 1 ? "less than 1h apart" : `${Math.round(match.hoursApart)}h apart`}
          {batchIds?.has(match.order.id) && " · also in this batch"}
        </li>
      ))}
      {matches.length > 4 && <li>and {matches.length - 4} more</li>}
    </ul>
  );
}

/** Body of the warning shown before a single flagged order is booked. */
export function BookingWarning({ order, duplicates, failedBefore }: FlaggedBooking) {
  return (
    <>
      {failedBefore && (
        <p className="rounded-xl bg-flame-tint px-3 py-2 font-bold text-flame-dark">
          The last booking for this order was not confirmed, so the courier may already have it. Check the courier portal for{" "}
          {orderRef(order)} first.
        </p>
      )}
      {duplicates.length > 0 && (
        <>
          <p>
            {order.customer_name} ({order.phone_number}) already has {plural(duplicates.length, "recent order")}:
          </p>
          <div className="rounded-xl bg-surface-soft px-3 py-2">
            <DuplicateList matches={duplicates} />
          </div>
          {duplicates.some((d) => d.alreadyShipped) && (
            <p className="font-bold text-flame-dark">
              One of them has already shipped. Booking this too means two parcels go out.
            </p>
          )}
        </>
      )}
    </>
  );
}

/** What the courier will collect. Prepaid orders also say what they are worth. */
function CollectAmount({ order }: { order: Order }) {
  return (
    <span className="block shrink-0 text-right font-display text-sm font-extrabold tabular-nums text-ink">
      {rs(isPrepaid(order) ? 0 : order.total_cod)}
      {isPrepaid(order) && (
        <span className="block text-xs font-bold text-ink-soft">worth {rs(orderValue(order))}</span>
      )}
    </span>
  );
}

/** Marks a parcel the courier must not ask money for. */
function PrepaidBadge({ order }: { order: Order }) {
  const label = prepaidLabel(order);
  if (!label) return null;
  return (
    <span className="mt-1 inline-block rounded-lg bg-flame-tint px-2 py-0.5 font-display text-xs font-extrabold leading-4 text-flame-dark">
      Collect Rs. 0 · {label}
    </span>
  );
}

type Phase = "review" | "running" | "done";

export function BulkBookDialog({
  mode,
  plan,
  onFinished,
  onPrint,
  onClose,
}: {
  mode: BookingMode;
  /** Frozen when the dialog opens; the list behind it may refresh. */
  plan: BulkBookingPlan;
  /** Called once when the run ends, before the operator closes the dialog. */
  onFinished: (result: BookingRunResult<BookingAnswer>) => void;
  onPrint: (orderIds: string[]) => void;
  onClose: () => void;
}) {
  const id = useId();
  const self = mode === "self";
  const candidates: Order[] = [...plan.clear, ...plan.flagged.map((f) => f.order)];
  const [ticked, setTicked] = useState<ReadonlySet<string>>(() => new Set(plan.clear.map((o) => o.id)));
  const [phase, setPhase] = useState<Phase>("review");
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [waybills, setWaybills] = useState<ReadonlyMap<string, BookingAnswer>>(new Map());
  const [stopping, setStopping] = useState(false);
  const [result, setResult] = useState<BookingRunResult<BookingAnswer> | null>(null);
  const startedRef = useRef(false);
  const stopRef = useRef(false);

  // Leaving the page mid-run must not keep booking parcels nobody is watching.
  useEffect(() => {
    stopRef.current = false;
    return () => {
      stopRef.current = true;
    };
  }, []);

  useEffect(() => {
    if (phase !== "running") return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [phase]);

  // The button that had the focus is gone after each step: put it on the heading.
  const titleRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (phase !== "review") titleRef.current?.focus();
  }, [phase]);

  const chosen = candidates.filter((o) => ticked.has(o.id));
  const freeCount = chosen.filter(isPrepaid).length;
  const batchIds = new Set(candidates.map((o) => o.id));
  const toggle = (orderId: string) =>
    setTicked((prev) => {
      const next = new Set(prev);
      if (!next.delete(orderId)) next.add(orderId);
      return next;
    });

  async function start() {
    if (startedRef.current || chosen.length === 0) return;
    startedRef.current = true;
    setPhase("running");
    const outcome = await runBookings(
      chosen.map((o) => o.id),
      self ? requestSelfDelivery : requestBooking,
      {
        shouldStop: () => stopRef.current,
        onStart: setCurrentId,
        onBooked: (orderId, answer) => setWaybills((prev) => new Map(prev).set(orderId, answer)),
      }
    );
    setCurrentId(null);
    setResult(outcome);
    setPhase("done");
    onFinished(outcome);
  }

  if (phase === "review") {
    return (
      <DialogShell
        labelledBy={`${id}-title`}
        onClose={onClose}
        width="sm:max-w-xl"
        footer={
          <>
            <p className="mb-3 font-display text-sm font-extrabold text-ink" aria-live="polite">
              {chosen.length === 0
                ? "Tick at least one order."
                : `${plural(chosen.length, "parcel")} · ${self ? "you collect" : "courier collects"} ${rs(sumCod(chosen))}`}
              {freeCount > 0 && (
                <span className="block text-xs font-bold text-flame-dark">
                  {freeCount === 1 ? "1 is" : `${freeCount} are`} prepaid or a replacement: nothing to collect
                </span>
              )}
            </p>
            <div className="grid grid-cols-2 gap-2">
              <Button tone="ghost" data-autofocus onClick={onClose} className="min-h-11">
                Cancel
              </Button>
              <Button tone="frog" onClick={() => void start()} disabled={chosen.length === 0} className="min-h-11">
                {self ? `🛵 Deliver ${chosen.length || ""} myself` : `🚀 Book ${chosen.length || ""}`}
              </Button>
            </div>
          </>
        }
      >
        <h2 id={`${id}-title`} className="font-display text-xl font-extrabold leading-tight text-ink">
          {self ? "Deliver these yourself" : "Book with the courier"}
        </h2>
        <p className="mt-1 text-sm font-semibold text-ink-soft">
          {self
            ? "Each one gets your own waybill and a label to print. Nothing is sent to the courier."
            : "Each one is a real parcel request. They go out one at a time, and stop if one fails."}
        </p>
        {plan.skipped.length > 0 && (
          <p className="mt-3 rounded-xl bg-surface-soft px-3 py-2 text-sm font-semibold text-ink">
            Left out{self ? "" : ", only pending orders can be booked"}: {describeSkipped(plan.skipped)}.
          </p>
        )}
        {plan.clear.length > 0 && (
          <ul className="mt-4 divide-y-2 divide-cardline/60">
            {plan.clear.map((order) => (
              <ReviewRow key={order.id} order={order} ticked={ticked.has(order.id)} onToggle={() => toggle(order.id)} />
            ))}
          </ul>
        )}
        {plan.flagged.length > 0 && (
          <section className="mt-5" aria-labelledby={`${id}-check`}>
            <h3 id={`${id}-check`} className="font-display text-base font-extrabold text-flame-dark">
              ⚠️ Check these first ({plan.flagged.length})
            </h3>
            <p className="text-sm font-semibold text-ink-soft">
              Not ticked. Tick one only if you are sure it should ship.
            </p>
            <ul className="mt-2 space-y-2">
              {plan.flagged.map((flag) => (
                <li key={flag.order.id} className="rounded-2xl border-2 border-flame/40 bg-flame-tint/50 px-3 pb-3">
                  <ReviewRow as="div" order={flag.order} ticked={ticked.has(flag.order.id)} onToggle={() => toggle(flag.order.id)} />
                  <div className="space-y-1.5 pl-8 text-sm font-semibold text-ink">
                    {flag.failedBefore && (
                      <p className="font-bold text-flame-dark">
                        Its last booking was not confirmed, so the courier may already have it. Check the courier portal first.
                      </p>
                    )}
                    {flag.duplicates.length > 0 && (
                      <>
                        <p>Same customer, {plural(flag.duplicates.length, "other recent order")}:</p>
                        <DuplicateList matches={flag.duplicates} batchIds={batchIds} />
                        {flag.duplicates.some((d) => d.alreadyShipped) && (
                          <p className="font-bold text-flame-dark">
                            One has already shipped. Booking this too means two parcels go out.
                          </p>
                        )}
                      </>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}
      </DialogShell>
    );
  }

  const doneCount = waybills.size;
  const bookedIds = result?.booked.map((b) => b.id) ?? [];
  const failedOrder = result?.failed ? chosen.find((o) => o.id === result.failed!.id) : undefined;
  const allBooked = phase === "done" && bookedIds.length === chosen.length;

  return (
    <DialogShell
      labelledBy={`${id}-title`}
      onClose={onClose}
      locked={phase === "running"}
      width="sm:max-w-xl"
      footer={
        phase === "running" ? (
          <Button
            tone="ghost"
            disabled={stopping}
            onClick={() => {
              stopRef.current = true;
              setStopping(true);
            }}
            className="min-h-11 w-full"
          >
            {stopping ? "Stopping after this one…" : "Stop after this one"}
          </Button>
        ) : (
          <div className={bookedIds.length > 0 ? "grid grid-cols-2 gap-2" : "grid"}>
            <Button tone="ghost" onClick={onClose} className="min-h-11">
              Done
            </Button>
            {bookedIds.length > 0 && (
              <Button tone="frog" onClick={() => onPrint(bookedIds)} className="min-h-11">
                🖨️ Print {plural(bookedIds.length, "label")}
              </Button>
            )}
          </div>
        )
      }
    >
      {allBooked && <Confetti />}
      <div className={allBooked ? "flex flex-col items-center text-center" : ""}>
        {allBooked && <Froggy mood="celebrate" size={96} />}
        <h2
          id={`${id}-title`}
          ref={titleRef}
          tabIndex={-1}
          className="outline-none font-display text-xl font-extrabold leading-tight text-ink"
        >
          {phase === "running"
            ? `${self ? "Preparing" : "Booking"} ${Math.min(doneCount + 1, chosen.length)} of ${chosen.length}`
            : allBooked
              ? `${plural(bookedIds.length, "parcel")} ${self ? "ready for you to deliver" : "booked"}`
              : `Stopped: ${bookedIds.length} of ${chosen.length} ${self ? "ready" : "booked"}`}
        </h2>
      </div>
      <p className="sr-only" role="status">
        {phase === "running"
          ? `${doneCount} of ${chosen.length} booked`
          : `Finished. ${bookedIds.length} of ${chosen.length} booked.`}
      </p>
      {phase === "running" && (
        <>
          <ProgressBar value={(doneCount / chosen.length) * 100} className="mt-3 !h-4" />
          <p className="mt-2 text-sm font-semibold text-ink-soft">Keep this page open until it finishes.</p>
        </>
      )}
      {result?.failed && (
        <div role="alert" className="mt-3 rounded-2xl border-2 border-danger-line bg-danger-bg p-3 text-sm font-semibold text-ink">
          <p className="font-display text-base font-extrabold text-danger-ink">
            {failedOrder ? `${orderRef(failedOrder)} · ${failedOrder.customer_name}` : "One order"} {self ? "was not changed" : "may not be booked"}
          </p>
          <p className="mt-1 break-words">{result.failed.message}</p>
          {!self && <p className="mt-2 font-bold">
            The courier may still have received it. Check the courier portal for{" "}
            {failedOrder ? orderRef(failedOrder) : "this order"} before you book it again.
          </p>}
        </div>
      )}
      <ul className="mt-4 divide-y-2 divide-cardline/60">
        {chosen.map((order) => {
          const answer = waybills.get(order.id);
          const failed = result?.failed?.id === order.id;
          return (
            <li key={order.id} className="flex items-center justify-between gap-3 py-2.5">
              <span className="min-w-0">
                <span className="block truncate font-display text-sm font-extrabold text-ink">{order.customer_name}</span>
                <span className="block truncate text-xs font-semibold text-ink-soft">
                  {orderRef(order)} · {isPrepaid(order) ? `worth ${rs(orderValue(order))}` : `collect ${rs(order.total_cod)}`}
                </span>
                <PrepaidBadge order={order} />
              </span>
              <span className="shrink-0 text-right font-display text-xs font-extrabold">
                {answer ? (
                  <span className="text-frog-dark">
                    ✅ {answer.reused ? "Already done" : self ? "Ready" : "Booked"}
                    <span className="block font-mono text-ink-soft">{answer.manifest.tracking_id}</span>
                  </span>
                ) : failed ? (
                  <span className="text-danger-ink">❌ Failed</span>
                ) : currentId === order.id ? (
                  <span className="text-sky-dark">{self ? "🛵 Preparing…" : "🚀 Booking…"}</span>
                ) : (
                  <span className="text-ink-soft">{phase === "done" ? "Not attempted" : "Waiting"}</span>
                )}
              </span>
            </li>
          );
        })}
      </ul>
    </DialogShell>
  );
}

function ReviewRow({
  order,
  ticked,
  onToggle,
  as: Tag = "li",
}: {
  order: Order;
  ticked: boolean;
  onToggle: () => void;
  as?: "li" | "div";
}): ReactNode {
  return (
    <Tag>
      <label className="flex min-h-14 cursor-pointer items-center gap-3 py-2">
        <input
          type="checkbox"
          checked={ticked}
          onChange={onToggle}
          className="h-5 w-5 shrink-0 accent-[var(--color-frog)]"
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-display text-sm font-extrabold text-ink">{order.customer_name}</span>
          <span className="block truncate text-xs font-semibold text-ink-soft">
            {orderRef(order)} · {order.phone_number} · {order.city || order.district}
          </span>
          <PrepaidBadge order={order} />
        </span>
        <CollectAmount order={order} />
      </label>
    </Tag>
  );
}
