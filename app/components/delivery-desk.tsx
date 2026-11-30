"use client";

// Delivery rescue (calls before the next courier attempt) and tracking health.
// Moved off the Orders page so that page is only orders; they now live on the
// Delivery desk page.

import { Fragment, useCallback, useMemo, useState } from "react";
import type {
  DeliveryAttempt,
  Order,
  TrackingHealth,
  TrackingNotificationJob,
} from "@/lib/types";
import { Froggy } from "./froggy";
import { Button, Card } from "./ui";

function fmtDateTime(iso: string): string {
  return new Date(iso).toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

type DeliveryAction = "confirmed" | "no_answer" | "date_change" | "reopen" | "resolve";

const DELIVERY_STATUS_LABEL: Record<DeliveryAttempt["status"], string> = {
  out_for_delivery: "Out for delivery",
  rescheduled: "Rescheduled",
  branch_rescheduled: "Rescheduled · at branch",
  failed_to_deliver: "Failed delivery",
  branch_failed: "Failed · at branch",
  delivered: "Delivered",
  returned_to_ho: "Returned to HO",
  cancelled: "Cancelled by courier",
};

const CALL_STATUS_LABEL: Record<DeliveryAttempt["call_status"], string> = {
  pending: "Call still open",
  called_confirmed: "Customer confirmed",
  called_no_answer: "No answer",
  date_change_requested: "Needs new date",
  resolved: "Resolved",
};

/**
 * Delivery attempts that still need a call: the parcel's latest attempt, not
 * settled, and not a plain first out-for-delivery. Keeps the input order.
 */
export function openDeliveryCalls(attempts: DeliveryAttempt[], orders: Order[]): DeliveryAttempt[] {
  const orderById = new Map(orders.map((order) => [order.id, order]));
  const latestAttemptByOrder = new Map<string, number>();
  for (const attempt of attempts) {
    latestAttemptByOrder.set(
      attempt.order_id,
      Math.max(latestAttemptByOrder.get(attempt.order_id) ?? 0, attempt.attempt_no)
    );
  }
  return attempts.filter((attempt) => {
    const order = orderById.get(attempt.order_id);
    if (!order) return false;
    return (
      order.order_status !== "delivered" &&
      order.order_status !== "returned" &&
      order.order_status !== "cancelled" &&
      attempt.attempt_no === latestAttemptByOrder.get(attempt.order_id) &&
      attempt.call_status !== "resolved" &&
      attempt.call_status !== "called_confirmed" &&
      attempt.status !== "delivered" &&
      attempt.status !== "returned_to_ho" &&
      attempt.status !== "cancelled" &&
      !(attempt.status === "out_for_delivery" && attempt.attempt_no === 1)
    );
  });
}

function timeAgo(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function colomboToday(): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Colombo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? "";
  return `${value("year")}-${value("month")}-${value("day")}`;
}

function deliveryDateState(date: string | null): {
  label: string;
  className: string;
} {
  if (!date) {
    return {
      label: "Date needed",
      className: "border-flame/40 bg-flame-tint text-flame-dark",
    };
  }
  const today = colomboToday();
  if (date < today) {
    return {
      label: `${date} · overdue`,
      className: "border-flame bg-flame text-white",
    };
  }
  if (date === today) {
    return {
      label: `${date} · today`,
      className: "border-gold-dark bg-gold text-ink",
    };
  }
  return {
    label: date,
    className: "border-frog/40 bg-pond text-frog-dark",
  };
}

function whatsappHref(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  return `https://wa.me/${digits.startsWith("0") ? `94${digits.slice(1)}` : digits}`;
}

function notificationBadge(
  recipient: "Customer" | "Owner",
  status: DeliveryAttempt["customer_notification_status"]
) {
  const appearance =
    status === "sent"
      ? "bg-pond text-frog-dark"
      : status === "failed"
        ? "bg-flame-tint text-flame-dark"
        : status === "processing"
          ? "bg-sky-tint text-sky-dark"
          : "bg-gold/20 text-gold-dark";
  const word =
    status === "sent"
      ? "sent"
      : status === "failed"
        ? "failed"
        : status === "processing"
          ? "sending"
          : status === "skipped"
            ? "skipped"
            : status === "pending"
              ? "queued"
              : "not queued";
  return (
    <span
      className={`rounded-lg px-2 py-1 font-display text-[10px] font-extrabold ${appearance}`}
      title={`${recipient} WhatsApp notification status`}
    >
      {recipient === "Customer" ? "💬" : "🔔"} {recipient} {word}
    </span>
  );
}

const NOTIFICATION_TYPE_LABEL: Record<string, string> = {
  customer_out_for_delivery: "Customer · out for delivery",
  customer_rescheduled: "Customer · reschedule notice",
  customer_delivered: "Customer · delivered thanks",
  customer_returned: "Customer · return apology",
  owner_reschedule_alert: "You · reschedule alert",
  owner_delivery_failed: "You · failed delivery",
  owner_call_reminder: "You · call reminder (retired, now in the digest)",
  owner_morning_reminder: "You · delivery-day reminder (retired, now in the digest)",
  owner_morning_digest: "You · morning digest",
  owner_evening_digest: "You · evening digest",
  owner_terminal_return: "You · parcel returned",
  owner_courier_cancelled: "You · courier cancelled booking",
  tracking: "Tracking update",
};

// Every WhatsApp this order caused. Two identical bubbles in a customer's chat
// look the same whether they came from one bug or two events — this names the
// job behind each one, so a duplicate is diagnosable instead of just annoying.
function MessageAudit({ orderId }: { orderId: string }) {
  const [jobs, setJobs] = useState<TrackingNotificationJob[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch(`/api/orders/${orderId}/notifications`);
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not load the message history");
      setJobs(data.notifications ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load the message history");
    } finally {
      setLoading(false);
    }
  }, [orderId]);

  const duplicates = useMemo(() => {
    if (!jobs) return 0;
    const seen = new Map<string, number>();
    for (const job of jobs) {
      if (job.recipient !== "customer" || job.status !== "sent") continue;
      const key = job.notification_type ?? "tracking";
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
    return [...seen.values()].reduce((total, count) => total + Math.max(count - 1, 0), 0);
  }, [jobs]);

  return (
    <details
      className="group mt-3 rounded-xl border-2 border-cardline/60 bg-cream/30"
      onToggle={(event) => {
        if ((event.currentTarget as HTMLDetailsElement).open && !jobs && !loading) load();
      }}
    >
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 font-display text-sm font-extrabold text-ink outline-none hover:bg-cream/60 focus-visible:bg-cream/60 sm:min-h-0 sm:text-[11px]">
        <span>
          💬 Messages sent for this order
          {duplicates > 0 && (
            <span className="ml-2 rounded-lg bg-flame-tint px-2 py-0.5 text-[10px] text-flame-dark">
              {duplicates} repeat{duplicates === 1 ? "" : "s"} to customer
            </span>
          )}
        </span>
        <span className="text-ink-soft group-open:rotate-180" aria-hidden="true">▾</span>
      </summary>
      <div className="border-t border-cardline/60 px-3 py-2">
        {loading && (
          <p className="font-display text-[11px] font-bold text-ink-soft">Loading…</p>
        )}
        {error && (
          <p role="alert" className="font-display text-[11px] font-extrabold text-flame-dark">
            ⚠ {error}
          </p>
        )}
        {jobs?.length === 0 && !loading && (
          <p className="font-display text-[11px] font-bold text-ink-soft">
            No WhatsApp messages have been queued for this order.
          </p>
        )}
        <ul className="space-y-1.5">
          {jobs?.map((job) => (
            <li key={job.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span className="font-display text-[11px] font-extrabold text-ink">
                {NOTIFICATION_TYPE_LABEL[job.notification_type ?? "tracking"] ??
                  job.notification_type}
              </span>
              <span
                className={`rounded px-1.5 py-0.5 font-display text-[10px] font-extrabold ${
                  job.status === "sent"
                    ? "bg-pond text-frog-dark"
                    : job.status === "failed"
                      ? "bg-flame-tint text-flame-dark"
                      : job.status === "skipped"
                        ? "bg-surface-soft text-ink-soft"
                        : "bg-gold/20 text-gold-dark"
                }`}
              >
                {job.status}
              </span>
              <span className="font-mono text-[10px] font-bold text-ink-soft">
                {fmtDateTime(job.sent_at ?? job.created_at)}
              </span>
              {job.last_error && (
                <span className="w-full font-display text-[10px] font-semibold text-flame-dark">
                  {job.last_error}
                </span>
              )}
              <span className="w-full truncate font-mono text-[9px] text-ink-soft/70">
                {job.dedupe_key}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </details>
  );
}

function AttemptRiskRail({ attempt }: { attempt: number }) {
  const current = Math.min(Math.max(attempt, 1), 3);
  const tone =
    current >= 3
      ? "text-flame-dark"
      : current === 2
        ? "text-gold-dark"
        : "text-frog-dark";
  return (
    <div className="min-w-[112px]" aria-label={`Delivery attempt ${attempt}`}>
      <div className={`mb-1 font-display text-[10px] font-extrabold uppercase tracking-wider ${tone}`}>
        {attempt >= 3 ? `Attempt ${attempt} · final risk` : `Attempt ${attempt}`}
      </div>
      <div className="flex items-center gap-1">
        {[1, 2, 3].map((step) => {
          const reached = step <= current;
          const colour =
            step === 3
              ? "border-flame-dark bg-flame"
              : step === 2
                ? "border-gold-dark bg-gold"
                : "border-frog-dark bg-frog";
          return (
            <Fragment key={step}>
              {step > 1 && (
                <span
                  className={`h-1 flex-1 rounded-full ${
                    reached ? (step === 3 ? "bg-flame" : "bg-gold") : "bg-cardline"
                  }`}
                />
              )}
              <span
                className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border-2 font-mono text-[10px] font-black ${
                  reached ? `${colour} text-white` : "border-cardline bg-surface text-ink-soft"
                }`}
              >
                {step === 3 ? "3+" : step}
              </span>
            </Fragment>
          );
        })}
      </div>
    </div>
  );
}

export function DeliveryRescuePanel({
  attempts,
  orders,
  loading,
  loadError,
  onUpdated,
}: {
  attempts: DeliveryAttempt[];
  orders: Order[];
  loading: boolean;
  loadError: string | null;
  onUpdated: () => Promise<void>;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Record<string, { tone: "ok" | "error"; text: string }>>(
    {}
  );
  const [dateDrafts, setDateDrafts] = useState<Record<string, string>>({});
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const [showCalls, setShowCalls] = useState(false);
  const [visibleCalls, setVisibleCalls] = useState(5);

  const orderById = useMemo(() => new Map(orders.map((order) => [order.id, order])), [orders]);
  const sorted = useMemo(
    () => [...attempts].sort((a, b) => b.last_event_at.localeCompare(a.last_event_at)),
    [attempts]
  );
  const active = openDeliveryCalls(sorted, orders);
  const activeIds = new Set(active.map((attempt) => attempt.id));
  const history = sorted.filter((attempt) => !activeIds.has(attempt.id)).slice(0, 20);

  async function patchAttempt(
    attempt: DeliveryAttempt,
    payload: {
      action?: DeliveryAction;
      next_delivery_date?: string | null;
      notes?: string;
    },
    success: string
  ) {
    setBusyId(attempt.id);
    setFeedback((current) => {
      const next = { ...current };
      delete next[attempt.id];
      return next;
    });
    try {
      const response = await fetch(`/api/orders/${attempt.order_id}/delivery`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ attempt_id: attempt.id, ...payload }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Update failed");
      setFeedback((current) => ({
        ...current,
        [attempt.id]: { tone: "ok", text: success },
      }));
      await onUpdated();
    } catch (err) {
      setFeedback((current) => ({
        ...current,
        [attempt.id]: {
          tone: "error",
          text: err instanceof Error ? err.message : "Could not save this update",
        },
      }));
    } finally {
      setBusyId(null);
    }
  }

  if (loading) {
    return (
      <Card className="overflow-hidden p-0">
        <div className="border-b-2 border-cardline bg-pond/40 px-5 py-4">
          <div className="h-5 w-44 animate-pulse rounded-lg bg-frog/20" />
          <div className="mt-2 h-3 w-72 max-w-full animate-pulse rounded bg-frog/10" />
        </div>
        <div className="space-y-3 p-4" aria-label="Loading delivery rescue">
          {[0, 1].map((item) => (
            <div key={item} className="h-28 animate-pulse rounded-2xl bg-cream/80" />
          ))}
        </div>
      </Card>
    );
  }

  if (loadError) {
    return (
      <Card className="!border-flame bg-flame-tint/30 p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-base font-extrabold text-flame-dark">
              ⚠ Delivery rescue could not load
            </h2>
            <p role="alert" className="mt-1 font-display text-xs font-bold text-ink-soft">
              {loadError}
            </p>
          </div>
          <Button tone="ghost" onClick={onUpdated} className="!px-3 !py-1.5 !text-xs">
            Try again
          </Button>
        </div>
      </Card>
    );
  }

  return (
    <section aria-labelledby="delivery-rescue-title">
      <Card className={`overflow-hidden p-0 ${active.length ? "!border-flame/50" : ""}`}>
        <header
          className={`flex flex-wrap items-start justify-between gap-3 border-b-2 border-cardline px-4 py-4 sm:px-5 ${
            active.length ? "bg-gold/15" : "bg-pond/35"
          }`}
        >
          <div>
            <div className="flex items-center gap-2">
              <span
                className={`flex h-9 w-9 items-center justify-center rounded-xl border-2 font-display text-lg ${
                  active.length
                    ? "border-flame-dark bg-flame text-white"
                    : "border-frog-dark bg-frog text-white"
                }`}
                aria-hidden="true"
              >
                {active.length ? "☎" : "✓"}
              </span>
              <div>
                <h2
                  id="delivery-rescue-title"
                  className="font-display text-lg font-extrabold text-ink"
                >
                  Delivery rescue
                </h2>
                <p className="font-display text-xs font-bold text-ink-soft">
                  Call, confirm and protect parcels before the next attempt
                </p>
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <span
              className={`rounded-xl border-2 px-3 py-1 font-display text-xs font-extrabold ${
                active.length
                  ? "border-flame/40 bg-flame-tint text-flame-dark"
                  : "border-frog/40 bg-pond text-frog-dark"
              }`}
            >
              {active.length ? `${active.length} call${active.length === 1 ? "" : "s"} open` : "All caught up"}
            </span>
            {active.length > 0 && (
              <Button
                tone="ghost"
                onClick={() => setShowCalls((current) => !current)}
                aria-expanded={showCalls}
                className="min-h-11 !px-3 !text-xs sm:min-h-0 sm:!py-1.5"
              >
                {showCalls ? "Hide calls" : "Show calls"}
              </Button>
            )}
          </div>
        </header>

        {active.length === 0 ? (
          <div className="flex items-center gap-3 px-4 py-5 sm:px-5">
            <Froggy mood="happy" size={48} />
            <div>
              <p className="font-display text-sm font-extrabold text-ink">
                No parcels need rescuing right now.
              </p>
              <p className="font-display text-xs font-bold text-ink-soft">
                New reschedules and failed attempts will appear here automatically.
              </p>
            </div>
          </div>
        ) : showCalls ? (
          <div id="delivery-rescue-calls" className="space-y-3 p-3 sm:p-4">
            {active.slice(0, visibleCalls).map((attempt) => {
              const order = orderById.get(attempt.order_id);
              if (!order) return null;
              const date = dateDrafts[attempt.id] ?? attempt.next_delivery_date ?? "";
              const notes = noteDrafts[attempt.id] ?? attempt.call_notes ?? "";
              const dateState = deliveryDateState(attempt.next_delivery_date);
              const isBusy = busyId === attempt.id;
              const riskClass =
                attempt.attempt_no >= 3
                  ? "!border-flame bg-flame-tint/35"
                  : attempt.attempt_no === 2
                    ? "!border-gold-dark bg-gold/10"
                    : "bg-surface";
              return (
                <article
                  key={attempt.id}
                  className={`relative overflow-hidden rounded-2xl border-2 p-3 shadow-[0_3px_0_rgba(71,55,34,0.10)] sm:p-4 ${riskClass}`}
                >
                  <div
                    className={`absolute inset-y-0 left-0 w-1.5 ${
                      attempt.attempt_no >= 3
                        ? "bg-flame"
                        : attempt.attempt_no === 2
                          ? "bg-gold"
                          : "bg-frog"
                    }`}
                  />
                  <div className="pl-1.5">
                    <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-start">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="font-display text-base font-extrabold text-ink">
                            {order.order_no ?? attempt.tracking_id} · {order.customer_name}
                          </h3>
                          <span className="rounded-lg bg-surface-soft px-2 py-1 font-display text-[10px] font-extrabold text-ink">
                            {DELIVERY_STATUS_LABEL[attempt.status]}
                          </span>
                        </div>
                        <p className="mt-1 font-display text-xs font-bold text-ink-soft">
                          {attempt.reason || "Courier did not provide a reason"}
                        </p>
                        <p className="mt-0.5 font-mono text-[10px] font-bold text-ink-soft">
                          {attempt.tracking_id} · updated {fmtDateTime(attempt.last_event_at)}
                        </p>
                      </div>
                      <AttemptRiskRail attempt={attempt.attempt_no} />
                    </div>

                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      <span
                        className={`rounded-lg border-2 px-2 py-1 font-display text-[10px] font-extrabold ${dateState.className}`}
                      >
                        📅 {dateState.label}
                      </span>
                      {notificationBadge("Customer", attempt.customer_notification_status)}
                      {notificationBadge("Owner", attempt.owner_notification_status)}
                      <span className="rounded-lg bg-cream px-2 py-1 font-display text-[10px] font-extrabold text-ink-soft">
                        {CALL_STATUS_LABEL[attempt.call_status]}
                      </span>
                    </div>

                    {attempt.customer_replied_at && (
                      <p className="mt-2 rounded-xl border-2 border-sky/40 bg-sky-tint px-3 py-2 font-display text-[11px] font-bold text-ink">
                        💬 Customer replied {fmtDateTime(attempt.customer_replied_at)}:{" "}
                        <span className="font-semibold">
                          &ldquo;{attempt.customer_reply}&rdquo;
                        </span>
                      </p>
                    )}

                    <div className="mt-3 grid gap-3 border-t-2 border-cardline/60 pt-3 lg:grid-cols-[auto_1fr]">
                      <div className="grid grid-cols-2 gap-2 sm:flex">
                        <a
                          href={`tel:${order.phone_number}`}
                          className="btn3d flex min-h-11 items-center justify-center border-frog-dark bg-frog px-4 py-2 font-display text-sm font-extrabold text-white focus:outline-none focus:ring-2 focus:ring-frog focus:ring-offset-2 sm:min-w-32"
                        >
                          ☎ Call now
                        </a>
                        <a
                          href={whatsappHref(order.phone_number)}
                          target="_blank"
                          rel="noreferrer"
                          className="btn3d flex min-h-11 items-center justify-center border-sky-dark bg-sky px-3 py-2 font-display text-xs font-extrabold text-white focus:outline-none focus:ring-2 focus:ring-sky focus:ring-offset-2"
                        >
                          💬 WhatsApp
                        </a>
                      </div>
                      <div className="grid gap-2 sm:grid-cols-[minmax(140px,0.55fr)_1fr]">
                        <label className="font-display text-[10px] font-extrabold uppercase tracking-wide text-ink-soft">
                          Next delivery
                          <input
                            type="date"
                            value={date}
                            onChange={(event) =>
                              setDateDrafts((current) => ({
                                ...current,
                                [attempt.id]: event.target.value,
                              }))
                            }
                            className="mt-1 min-h-11 w-full rounded-xl border-2 border-cardline bg-cream/50 px-3 py-2 font-display text-base font-bold text-ink outline-none focus:border-frog sm:min-h-10 sm:text-xs"
                          />
                        </label>
                        <label className="font-display text-[10px] font-extrabold uppercase tracking-wide text-ink-soft">
                          Call note
                          <input
                            value={notes}
                            maxLength={1000}
                            placeholder="e.g. Will answer after 10 AM"
                            onChange={(event) =>
                              setNoteDrafts((current) => ({
                                ...current,
                                [attempt.id]: event.target.value,
                              }))
                            }
                            className="mt-1 min-h-11 w-full rounded-xl border-2 border-cardline bg-cream/50 px-3 py-2 font-display text-base font-bold text-ink outline-none placeholder:text-ink-soft/60 focus:border-frog sm:min-h-10 sm:text-xs"
                          />
                        </label>
                      </div>
                    </div>

                    <div className="mt-3 flex flex-wrap gap-2">
                      <Button
                        tone="frog"
                        disabled={isBusy}
                        onClick={() =>
                          patchAttempt(
                            attempt,
                            { action: "confirmed", next_delivery_date: date || null, notes },
                            "Customer confirmed ✓"
                          )
                        }
                        className="min-h-11 flex-1 !px-3 !text-xs sm:min-h-0 sm:flex-none sm:!py-1.5"
                      >
                        ✓ Confirmed
                      </Button>
                      <Button
                        tone="gold"
                        disabled={isBusy}
                        onClick={() =>
                          patchAttempt(
                            attempt,
                            { action: "no_answer", next_delivery_date: date || null, notes },
                            "No answer recorded"
                          )
                        }
                        className="min-h-11 flex-1 !px-3 !text-xs sm:min-h-0 sm:flex-none sm:!py-1.5"
                      >
                        ☎ No answer
                      </Button>
                      <Button
                        tone="flame"
                        disabled={isBusy}
                        onClick={() =>
                          patchAttempt(
                            attempt,
                            { action: "date_change", notes },
                            "Marked as needing a new date"
                          )
                        }
                        className="min-h-11 flex-1 !px-3 !text-xs sm:min-h-0 sm:flex-none sm:!py-1.5"
                      >
                        📅 Needs new date
                      </Button>
                      <Button
                        tone="ghost"
                        disabled={isBusy}
                        onClick={() =>
                          patchAttempt(
                            attempt,
                            { next_delivery_date: date || null, notes },
                            "Delivery date and reminder saved"
                          )
                        }
                        className="min-h-11 flex-1 !px-3 !text-xs sm:min-h-0 sm:flex-none sm:!py-1.5"
                      >
                        {isBusy ? "Saving…" : "Save date & note"}
                      </Button>
                      <Button
                        tone="ghost"
                        disabled={isBusy}
                        onClick={() =>
                          patchAttempt(attempt, { action: "resolve", notes }, "Moved to history")
                        }
                        className="min-h-11 flex-1 !px-3 !text-xs sm:min-h-0 sm:flex-none sm:!py-1.5"
                      >
                        Close task
                      </Button>
                    </div>
                    {feedback[attempt.id] && (
                      <p
                        role={feedback[attempt.id].tone === "error" ? "alert" : "status"}
                        className={`mt-2 rounded-lg px-2.5 py-1.5 font-display text-xs font-extrabold ${
                          feedback[attempt.id].tone === "error"
                            ? "bg-flame-tint text-flame-dark"
                            : "bg-pond text-frog-dark"
                        }`}
                      >
                        {feedback[attempt.id].tone === "error" ? "⚠ " : ""}
                        {feedback[attempt.id].text}
                      </p>
                    )}
                    <MessageAudit orderId={attempt.order_id} />
                  </div>
                </article>
              );
            })}
            {active.length > visibleCalls && (
              <Button
                tone="ghost"
                onClick={() => setVisibleCalls((count) => count + 5)}
                className="w-full !text-xs"
              >
                Show {Math.min(5, active.length - visibleCalls)} more · {active.length - visibleCalls} remaining
              </Button>
            )}
          </div>
        ) : null}

        {history.length > 0 && (
          <details className="group border-t-2 border-cardline">
            <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 font-display text-sm font-extrabold text-ink outline-none hover:bg-cream/50 focus-visible:bg-cream/50 sm:px-5 sm:text-xs">
              <span>🧭 Recent delivery history · {history.length} attempt{history.length === 1 ? "" : "s"}</span>
              <span className="text-ink-soft group-open:rotate-180" aria-hidden="true">▾</span>
            </summary>
            <div className="divide-y divide-cardline/60 border-t border-cardline/60 bg-cream/25">
              {history.map((attempt) => {
                const order = orderById.get(attempt.order_id);
                if (!order) return null;
                return (
                  <div
                    key={attempt.id}
                    className="grid gap-2 px-4 py-3 sm:grid-cols-[minmax(0,1.2fr)_auto_auto] sm:items-center sm:px-5"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-display text-sm font-extrabold text-ink">
                        {order.order_no ?? attempt.tracking_id} · {order.customer_name}
                      </p>
                      <p className="truncate font-display text-[11px] font-bold text-ink-soft">
                        Attempt {attempt.attempt_no} · {DELIVERY_STATUS_LABEL[attempt.status]} ·{" "}
                        {attempt.reason || "No courier reason"} · {fmtDateTime(attempt.last_event_at)}
                      </p>
                      {attempt.call_notes && (
                        <p className="mt-0.5 truncate font-display text-[11px] font-semibold text-ink-soft">
                          Note: {attempt.call_notes}
                        </p>
                      )}
                    </div>
                    <span className="w-fit rounded-lg bg-surface-soft px-2 py-1 font-display text-[10px] font-extrabold text-ink-soft">
                      {CALL_STATUS_LABEL[attempt.call_status]}
                    </span>
                    <Button
                      tone="ghost"
                      disabled={busyId === attempt.id}
                      onClick={() =>
                        patchAttempt(attempt, { action: "reopen" }, "Restored to active calls")
                      }
                      className="min-h-11 w-full !px-3 !text-xs sm:min-h-0 sm:w-fit sm:!py-1 sm:!text-[10px]"
                    >
                      Reopen
                    </Button>
                  </div>
                );
              })}
            </div>
          </details>
        )}
      </Card>
    </section>
  );
}

export function TrackingHealthPanel({ health }: { health: TrackingHealth }) {
  const phoneLink = (phone: string) => {
    const digits = phone.replace(/\D/g, "");
    return `https://wa.me/${digits.startsWith("0") ? `94${digits.slice(1)}` : digits}`;
  };
  const healthy = health.queue_failed === 0 && health.stale_in_flight === 0;
  return (
    <Card className={healthy ? "p-5" : "!border-gold bg-gold/5 p-5"}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-display text-lg font-extrabold text-ink">📡 Tracking health</h2>
          <p className="font-display text-xs font-bold text-ink-soft">
            Webhooks, WhatsApp delivery queue, and parcels needing intervention
          </p>
        </div>
        <span className={`rounded-full px-3 py-1 font-display text-xs font-extrabold ${healthy ? "bg-pond text-frog-dark" : "bg-gold/25 text-gold-dark"}`}>
          {healthy ? "● Healthy" : "● Attention needed"}
        </span>
      </div>
      <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-5">
        <HealthStat label="Last webhook" value={health.last_webhook_at ? timeAgo(health.last_webhook_at) : "Never"} />
        <HealthStat label="Last WhatsApp" value={health.last_notification_at ? timeAgo(health.last_notification_at) : "Never"} />
        <HealthStat label="Queued" value={String(health.queue_pending)} />
        <HealthStat label="Failed" value={String(health.queue_failed)} warn={health.queue_failed > 0} />
        <HealthStat label="Stale 24h+" value={String(health.stale_in_flight)} warn={health.stale_in_flight > 0} />
      </div>
      {health.problems.length > 0 && (
        <div className="mt-4 border-t-2 border-cardline/60 pt-3">
          <h3 className="mb-2 font-display text-xs font-extrabold uppercase tracking-wide text-flame-dark">
            ⚠️ Active delivery problems
          </h3>
          <div className="space-y-2">
            {health.problems.map((problem) => (
              <div key={problem.order_id} className="flex flex-wrap items-center gap-3 rounded-xl bg-white p-3">
                <div className="min-w-0 flex-1">
                  <div className="font-display text-sm font-extrabold text-ink">
                    {problem.order_no ?? problem.tracking_id} · {problem.customer_name}
                  </div>
                  <div className="font-display text-xs font-bold text-ink-soft">
                    {problem.status.replaceAll("_", " ")}
                    {problem.attempt ? ` · attempt ${problem.attempt}` : ""}
                    {` · ${timeAgo(problem.occurred_at)}`}
                  </div>
                  <div className="truncate font-display text-[11px] font-semibold text-ink-soft">{problem.checkpoint}</div>
                </div>
                <span className={`rounded-full px-2 py-1 font-display text-[10px] font-extrabold ${problem.notification_status === "sent" ? "bg-pond text-frog-dark" : problem.notification_status === "failed" ? "bg-flame-tint text-flame-dark" : "bg-gold/20 text-gold-dark"}`}>
                  WhatsApp {problem.notification_status ?? "not queued"}
                </span>
                <a href={phoneLink(problem.phone_number)} target="_blank" rel="noreferrer" className="flex min-h-11 w-full items-center justify-center rounded-xl bg-frog px-3 py-2 font-display text-sm font-extrabold text-white sm:w-auto sm:text-xs">
                  Contact customer
                </a>
              </div>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}

function HealthStat({ label, value, warn = false }: { label: string; value: string; warn?: boolean }) {
  return (
    <div className={`rounded-xl p-3 ${warn ? "bg-flame-tint" : "bg-cream/70"}`}>
      <div className="font-display text-[10px] font-extrabold uppercase tracking-wide text-ink-soft">{label}</div>
      <div className={`mt-1 font-display text-sm font-extrabold ${warn ? "text-flame-dark" : "text-ink"}`}>{value}</div>
    </div>
  );
}

