"use client";

import { useEffect, useId, useState } from "react";
import Link from "next/link";
import type { AlertKind, CustomerAlert, Order, ShippingManifest, TrackingEvent } from "@/lib/types";
import { BranchChip } from "../components/branch-chip";
import { DialogShell } from "../components/dialog-shell";
import { Button } from "../components/ui";
import { ALERT_FOR_STATUS, ALERT_LABELS, OUTCOME_STYLE, fmtDateTime, orderRef } from "./order-format";

interface TimelineProps {
  order: Order;
  manifest?: ShippingManifest;
  version: number;
  busyKey: string | null;
  onSend: (order: Order, kind: AlertKind, alreadySent: boolean) => void;
}

/** Delivery timeline and customer alerts for one order. */
export function TimelineDialog({ error, onClose, ...props }: TimelineProps & { error: string | null; onClose: () => void }) {
  const titleId = useId();
  const { order, manifest } = props;
  return (
    <DialogShell
      labelledBy={titleId}
      onClose={onClose}
      width="sm:max-w-lg"
      footer={
        <div className="grid grid-cols-2 gap-2">
          <Link href={`/orders/${order.id}`} className="btn3d min-h-11 border-cardline bg-surface text-sm text-ink">
            Open order
          </Link>
          <Button tone="ghost" onClick={onClose} className="min-h-11 text-sm">
            Close
          </Button>
        </div>
      }
    >
      <h2 id={titleId} className="font-display text-xl font-extrabold leading-tight text-ink">
        {order.customer_name}
      </h2>
      <p className="mt-0.5 text-sm font-bold text-ink-soft">
        {orderRef(order)}
        {manifest && <span className="font-mono"> · {manifest.tracking_id}</span>}
      </p>
      {manifest?.courier_branch && <BranchChip branch={manifest.courier_branch} />}
      {error && (
        <p role="alert" className="mt-3 rounded-xl bg-flame-tint px-3 py-2 text-sm font-bold text-flame-dark">
          {error}
        </p>
      )}
      <div className="mt-4">
        <LazyTimeline {...props} />
      </div>
    </DialogShell>
  );
}

// One order's timeline + alert history, fetched when it is opened (and again
// whenever the page refreshes while it is open).
function LazyTimeline({ order, manifest, version, busyKey, onSend }: TimelineProps) {
  const [data, setData] = useState<{ events: TrackingEvent[]; alerts: CustomerAlert[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    fetch(`/api/orders/${order.id}/timeline`, { signal: ctrl.signal })
      .then(async (res) => {
        const body = await res.json();
        if (!res.ok) throw new Error(body.error || "Timeline could not be loaded");
        setData(body);
        setError(null);
      })
      .catch((err) => {
        if (!ctrl.signal.aborted) setError(err instanceof Error ? err.message : "Timeline could not be loaded");
      });
    return () => ctrl.abort();
  }, [order.id, version]);
  if (error && !data) {
    return <p role="alert" className="text-sm font-bold text-flame-dark">⚠️ {error}</p>;
  }
  if (!data) {
    return <p className="text-sm font-bold text-ink-soft" aria-busy="true">Loading timeline…</p>;
  }
  return (
    <>
      <Timeline events={data.events} manifest={manifest} />
      <AlertsPanel order={order} alerts={data.alerts} busyKey={busyKey} onSend={onSend} />
    </>
  );
}

function Timeline({
  events,
  manifest,
}: {
  events: TrackingEvent[];
  manifest?: ShippingManifest;
}) {
  // Orders booked before this feature have no events — fall back to the
  // manifest's single last checkpoint so there's always something to show.
  const items: TrackingEvent[] =
    events.length > 0
      ? events
      : manifest
        ? [
            {
              id: manifest.id,
              order_id: manifest.order_id,
              checkpoint: manifest.last_checkpoint || "Booked with courier",
              outcome: "booked",
              created_at: manifest.created_at,
            },
          ]
        : [];

  if (items.length === 0) {
    return (
      <p className="font-display text-sm font-bold text-ink-soft">No tracking updates yet.</p>
    );
  }

  return (
    <ol className="relative ml-2 border-l-2 border-cardline">
      {items.map((ev, i) => {
        const style = OUTCOME_STYLE[ev.outcome] ?? OUTCOME_STYLE.in_transit;
        const isLast = i === items.length - 1;
        return (
          <li key={ev.id} className="relative mb-4 pl-5 last:mb-0">
            <span
              className={`absolute -left-[7px] top-1 h-3 w-3 rounded-full ${style.dot} ring-2 ring-surface`}
            />
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-display text-sm font-extrabold text-ink">
                {style.emoji} {style.label}
              </span>
              {isLast && (
                <span className="rounded-full bg-pond px-2 py-0.5 font-display text-xs font-extrabold text-frog-dark">
                  LATEST
                </span>
              )}
            </div>
            <p className="font-display text-xs font-semibold text-ink-soft">{ev.checkpoint}</p>
            <p className="font-display text-xs font-bold text-ink-soft">
              {fmtDateTime(ev.created_at)}
            </p>
          </li>
        );
      })}
    </ol>
  );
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

// Per-order panel showing whether each tracking alert reached the customer, with
// a manual (re)send button. A kind is shown when it fits the current status or
// has any send history, so the operator never sees "send delivered" pre-delivery.
function AlertsPanel({
  order,
  alerts,
  busyKey,
  onSend,
}: {
  order: Order;
  alerts: CustomerAlert[];
  busyKey: string | null;
  onSend: (order: Order, kind: AlertKind, alreadySent: boolean) => void;
}) {
  const kinds = (Object.keys(ALERT_LABELS) as AlertKind[]).filter(
    (k) => ALERT_FOR_STATUS[k] === order.order_status || alerts.some((a) => a.kind === k)
  );
  if (kinds.length === 0) return null;
  return (
    <div className="mt-4 border-t-2 border-cardline/60 pt-3">
      <h4 className="mb-2 font-display text-xs font-extrabold uppercase tracking-wide text-ink-soft">
        Customer alerts
      </h4>
      <div className="space-y-2">
        {kinds.map((kind) => {
          const forKind = alerts
            .filter((a) => a.kind === kind)
            .sort((a, b) => b.created_at.localeCompare(a.created_at));
          const sent = forKind.find((a) => a.status === "sent");
          const latest = forKind[0];
          const busy = busyKey === `${order.id}:${kind}`;
          return (
            <div key={kind} className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="font-display text-sm font-bold text-ink">{ALERT_LABELS[kind]}</div>
                <div className="font-display text-xs font-bold">
                  {sent ? (
                    <span className="text-frog-dark">✅ Sent {timeAgo(sent.created_at)}</span>
                  ) : latest?.status === "failed" ? (
                    <span className="text-flame-dark">⚠️ Send failed {timeAgo(latest.created_at)}</span>
                  ) : (
                    <span className="text-ink-soft">⚪ Not sent yet</span>
                  )}
                </div>
              </div>
              <Button
                tone={sent ? "ghost" : "frog"}
                onClick={() => onSend(order, kind, Boolean(sent))}
                disabled={busy}
                className="min-h-11 !px-3 !text-xs"
              >
                {busy
                  ? "Sending…"
                  : sent
                    ? "Resend"
                    : latest?.status === "failed"
                      ? "Retry"
                      : "Send now"}
              </Button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
