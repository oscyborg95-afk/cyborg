"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useState, type CSSProperties, type ReactNode } from "react";
import type { CustomerAlert, DeliveryAttempt, Order, ShippingManifest, TrackingEvent } from "@/lib/types";
import {
  branchDisplayName,
  branchHue,
  findCourierBranch,
  phoneHref,
} from "@/lib/courier-branches";
import { BANK_PAYMENT_META, PAYMENT_METHOD_META, bankPaymentOf, orderValue, paymentMethodOf } from "@/lib/payments";
import { phoneKey } from "@/lib/risk";
import { isSelfDelivery } from "@/lib/self-delivery";
import { useConfirm } from "../../components/confirm-dialog";
import { settlePrompt, settleSelfDelivery, type SelfOutcome } from "../self-delivery";
import { Froggy } from "../../components/froggy";
import { HistoryCard, type HistoryOrder } from "../../components/customer-history";
import { openGlobalSearch } from "../../components/global-search";
import { Button, Card } from "../../components/ui";
import { BranchCallButton } from "../../components/branch-call-button";
import { OrderNotesPanel } from "../../components/order-notes";
import { scanTime } from "@/lib/parcel-scan-policy";

// The full picture for one order, reached from search: where the parcel is
// (courier branch + that branch's phone, asked live from the courier), the
// customer and how to reach them, what was ordered, and everything this
// customer has ordered and returned before.

interface Overview {
  order: Order;
  manifest: ShippingManifest | null;
  events: TrackingEvent[];
  alerts: CustomerAlert[];
  attempts: DeliveryAttempt[];
  customer: { phone_key: string; display_name: string; notes: string; tags: string[] };
  history: HistoryOrder[];
}

interface LiveTracking {
  tracking_id: string;
  branch: string | null;
  currentStatus: string | null;
  history: Array<{ status_name: string; status_created_at: string; remarks: string | null }>;
}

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

function when(iso: string) {
  return new Date(iso).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Asia/Colombo",
  });
}

// The courier reports Colombo wall-clock time without a zone.
function courierWhen(value: string) {
  const parsed = new Date(`${value.trim().replace(" ", "T")}+05:30`);
  return Number.isNaN(parsed.getTime()) ? value : when(parsed.toISOString());
}

function waHref(phone: string) {
  const digits = phone.replace(/\D/g, "");
  return `https://wa.me/${digits.startsWith("0") ? `94${digits.slice(1)}` : digits}`;
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        await navigator.clipboard.writeText(text).catch(() => undefined);
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      }}
      className="min-h-9 rounded-lg border-2 border-cardline bg-surface px-2.5 font-display text-xs font-extrabold text-ink-soft hover:border-frog"
      aria-label={label}
    >
      {copied ? "✓ Copied" : "Copy"}
    </button>
  );
}

function Section({ title, children, className = "" }: { title: string; children: ReactNode; className?: string }) {
  return (
    <Card className={`p-4 sm:p-5 ${className}`}>
      <h2 className="mb-3 font-display text-xs font-extrabold uppercase tracking-wide text-ink-soft">{title}</h2>
      {children}
    </Card>
  );
}

export default function OrderViewPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState("");
  const [live, setLive] = useState<LiveTracking | null>(null);
  const [liveState, setLiveState] = useState<"idle" | "loading" | "error">("idle");
  const [liveError, setLiveError] = useState("");
  const { confirm, confirmDialog } = useConfirm();
  const [version, setVersion] = useState(0); // bumped to read the order again
  const [settling, setSettling] = useState(false);
  const [settleError, setSettleError] = useState("");

  const loadLive = useCallback(async () => {
    setLiveState("loading");
    try {
      const res = await fetch(`/api/orders/${id}/courier`, { cache: "no-store" });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || "Courier lookup failed");
      setLive(body);
      setLiveState("idle");
    } catch (cause) {
      setLiveError(cause instanceof Error ? cause.message : "Courier lookup failed");
      setLiveState("error");
    }
  }, [id]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/orders/${id}/overview`, { cache: "no-store" });
        const body = await res.json();
        if (!res.ok) throw new Error(body.error || "Could not load this order");
        if (cancelled) return;
        setData(body);
        setError("");
        // Ask the courier where the parcel is as soon as we know it has a waybill.
        if (body.manifest && !isSelfDelivery(body.manifest)) void loadLive();
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : "Could not load this order");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id, loadLive, version]);

  async function settle(order: Order, outcome: SelfOutcome) {
    if (!(await confirm(settlePrompt(order, outcome)))) return;
    setSettling(true);
    setSettleError("");
    try {
      await settleSelfDelivery(order.id, outcome);
      setVersion((v) => v + 1);
    } catch (cause) {
      setSettleError(cause instanceof Error ? cause.message : "Could not update the order");
    } finally {
      setSettling(false);
    }
  }

  if (error) {
    return (
      <main className="mx-auto max-w-3xl p-4 pb-28 sm:p-6">
        <Card className="py-12 text-center">
          <Froggy mood="sleepy" size={72} bob={false} className="mx-auto" />
          <h1 className="font-display text-xl font-extrabold text-ink">Order unavailable</h1>
          <p className="mt-2 text-sm font-bold text-danger-ink">{error}</p>
          <div className="mt-5 flex justify-center gap-2">
            <Button tone="ghost" onClick={() => openGlobalSearch()}>🔍 Search again</Button>
            <Link href="/orders"><Button tone="frog">📦 Orders</Button></Link>
          </div>
        </Card>
      </main>
    );
  }

  if (!data) {
    return (
      <main className="mx-auto max-w-5xl space-y-4 p-4 sm:p-6" aria-busy="true">
        {[80, 220, 160, 300].map((height) => (
          <div key={height} className="animate-pulse rounded-2xl border-2 border-cardline bg-surface-soft" style={{ height }} />
        ))}
      </main>
    );
  }

  const { order, manifest, attempts, customer, history } = data;
  const selfDelivery = isSelfDelivery(manifest);
  const branchName = live?.branch ?? manifest?.courier_branch ?? null;
  const items = order.items?.length
    ? order.items
    : [{ product_id: order.product_id, name: order.item_name || "Item", qty: 1, price: Number(order.product_price) }];
  const payment = PAYMENT_METHOD_META[paymentMethodOf(order)];
  const bankCheck = bankPaymentOf(order);
  const custKey = phoneKey(order.phone_number);
  const latestAttempt = [...attempts].sort((a, b) => b.attempt_no - a.attempt_no)[0];

  return (
    <main className="mx-auto min-w-0 max-w-5xl space-y-4 p-4 pb-28 sm:p-6 sm:pb-6">
      <header className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => (window.history.length > 1 ? router.back() : router.push("/orders"))}
          className="flex min-h-11 min-w-11 items-center justify-center rounded-xl border-2 border-cardline bg-surface px-3 font-display text-sm font-extrabold text-ink-soft hover:border-frog"
          aria-label="Back"
        >
          ←
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="truncate font-display text-2xl font-extrabold text-ink">{order.customer_name}</h1>
            <span className={`rounded-lg px-2 py-1 font-display text-xs font-extrabold uppercase ${STATUS_PILL[order.order_status]}`}>
              {selfDelivery && order.order_status === "booked" ? "You deliver" : STATUS_WORD[order.order_status] ?? order.order_status}
            </span>
            {order.archived_at && <span className="rounded-lg bg-surface-soft px-2 py-1 font-display text-xs font-extrabold uppercase text-ink-soft">Archived</span>}
          </div>
          <p className="text-sm font-bold text-ink-soft">
            {order.order_no ?? "Order"} · placed {when(order.created_at)}
          </p>
        </div>
        <Button tone="ghost" onClick={() => openGlobalSearch()} className="hidden min-h-11 sm:block">🔍 Search</Button>
      </header>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
        <div className="min-w-0 space-y-4">
          {/* What the customer asked for, with reminder days */}
          <Section title="📝 Notes & reminders">
            <OrderNotesPanel orderId={order.id} />
          </Section>

          {/* Where is the parcel, and who to call about it */}
          <Section title={selfDelivery ? "🛵 Your delivery" : "🚚 Courier"}>
            {manifest ? (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-2xl font-extrabold tracking-wide text-ink">{manifest.tracking_id}</span>
                  <CopyButton text={manifest.tracking_id} label="Copy waybill number" />
                  {manifest.pdf_label_url && (
                    <a href={manifest.pdf_label_url} target="_blank" rel="noreferrer" className="font-display text-xs font-extrabold text-sky-dark underline">
                      Label PDF
                    </a>
                  )}
                </div>
                <p className={`font-display text-sm font-extrabold ${order.shipped_at ? "text-frog-dark" : "text-ink-soft"}`}>
                  {order.shipped_at
                    ? `📦 Scanned & shipped ${scanTime(order.shipped_at)}`
                    : "📦 Not scanned at packing yet"}
                </p>
                {live?.currentStatus && (
                  <p className="font-display text-sm font-extrabold text-ink">
                    Courier says: <span className="text-sky-dark">{live.currentStatus}</span>
                  </p>
                )}
                {selfDelivery && order.order_status === "booked" && (
                  <div className="grid gap-2 sm:grid-cols-2">
                    <Button tone="frog" disabled={settling} onClick={() => void settle(order, "delivered")} className="min-h-12">
                      ✅ Delivered{Number(order.total_cod) > 0 ? ", cash received" : ""}
                    </Button>
                    <Button tone="ghost" disabled={settling} onClick={() => void settle(order, "returned")} className="min-h-12">
                      ↩️ Didn’t take it
                    </Button>
                  </div>
                )}
                {settleError && (
                  <p role="alert" className="rounded-xl bg-danger-bg px-3 py-2 text-sm font-bold text-danger-ink">{settleError}</p>
                )}
                {!selfDelivery && <BranchPanel branch={branchName} checking={liveState === "loading" && !branchName} />}
                {!selfDelivery && order.order_status === "booked" && (
                  <BranchCallButton key={order.id} orderId={order.id} className="min-h-11 !px-4 !py-2 !text-sm" />
                )}
                {liveState === "loading" && branchName && (
                  <p className="text-xs font-bold text-ink-soft">Checking the courier for updates…</p>
                )}
                {liveState === "error" && (
                  <div className="flex flex-wrap items-center gap-2 rounded-xl bg-gold/15 px-3 py-2 text-xs font-bold text-gold-dark">
                    ⚠️ {liveError}
                    <button type="button" onClick={() => void loadLive()} className="underline">Try again</button>
                  </div>
                )}
              </div>
            ) : (
              <p className="font-display text-sm font-bold text-ink-soft">
                {order.order_status === "cancelled" ? "Cancelled before it was booked." : "Not booked with the courier yet."}
              </p>
            )}
          </Section>

          {/* The customer and every way to reach them */}
          <Section title="👤 Customer">
            <div className="space-y-3">
              <div>
                <p className="font-display text-lg font-extrabold text-ink">{customer.display_name || order.customer_name}</p>
                <p className="text-sm font-semibold text-ink">{order.parsed_address || order.raw_address}</p>
                <p className="text-sm font-bold text-ink-soft">{[order.city, order.district].filter(Boolean).join(" · ")}</p>
              </div>
              <div className="grid gap-2">
                {[order.phone_number, order.phone_2].filter(Boolean).map((phone) => (
                  <div key={phone} className="flex items-center gap-2 rounded-xl bg-cream/70 p-2">
                    <a href={phoneHref(phone)} className="flex min-h-11 min-w-0 flex-1 items-center gap-2 whitespace-nowrap rounded-lg px-2 font-mono text-base font-extrabold text-ink hover:text-frog-dark">
                      📞 {phone}
                    </a>
                    <a href={waHref(phone)} target="_blank" rel="noreferrer" className="flex min-h-11 items-center rounded-lg bg-frog px-3 font-display text-xs font-extrabold text-on-bright" aria-label={`WhatsApp ${phone}`}>
                      WhatsApp
                    </a>
                  </div>
                ))}
              </div>
              {(customer.tags.length > 0 || customer.notes) && (
                <div className="rounded-xl bg-grape-tint/60 p-3 text-sm font-semibold text-ink">
                  {customer.tags.length > 0 && (
                    <p className="mb-1 flex flex-wrap gap-1">
                      {customer.tags.map((tag) => (
                        <span key={tag} className="rounded-md bg-surface px-2 py-0.5 text-xs font-extrabold text-grape-dark">{tag}</span>
                      ))}
                    </p>
                  )}
                  {customer.notes && <p className="whitespace-pre-wrap">📝 {customer.notes}</p>}
                </div>
              )}
              {custKey.length >= 9 && (
                <Link href={`/customers/${custKey}`} className="inline-block font-display text-sm font-extrabold text-sky-dark underline">
                  Open full customer profile →
                </Link>
              )}
            </div>
          </Section>

          {/* What was ordered and the money */}
          <Section title="🧾 Order">
            <ul className="space-y-1.5">
              {items.map((item, index) => (
                <li key={`${item.name}-${index}`} className="flex justify-between gap-3 text-sm font-bold text-ink">
                  <span>{item.qty > 1 ? `${item.qty}× ` : ""}{item.name}</span>
                  <span>Rs. {(item.qty * item.price).toLocaleString("en-LK")}</span>
                </li>
              ))}
            </ul>
            <dl className="mt-3 space-y-1 border-t-2 border-cardline/60 pt-3 text-sm font-bold">
              <div className="flex justify-between text-ink-soft"><dt>Delivery</dt><dd>Rs. {Number(order.shipping_fee).toLocaleString("en-LK")}</dd></div>
              {Number(order.discount) > 0 && (
                <div className="flex justify-between text-ink-soft"><dt>Discount</dt><dd>− Rs. {Number(order.discount).toLocaleString("en-LK")}</dd></div>
              )}
              <div className="flex justify-between text-ink"><dt>Order value</dt><dd>Rs. {orderValue(order).toLocaleString("en-LK")}</dd></div>
              <div className="flex justify-between font-display text-base font-extrabold text-ink">
                <dt>{selfDelivery ? "You collect" : "Courier collects"}</dt><dd>Rs. {Number(order.total_cod).toLocaleString("en-LK")}</dd>
              </div>
              <div className="flex justify-between text-ink-soft"><dt>Payment</dt><dd>{payment.emoji} {payment.label}</dd></div>
              {bankCheck && (
                <div className="flex justify-between text-ink-soft">
                  <dt>Money received?</dt>
                  <dd>
                    <Link href="/bank-transfers" className="text-sky-dark underline">
                      {BANK_PAYMENT_META[bankCheck].emoji} {BANK_PAYMENT_META[bankCheck].label}
                    </Link>
                  </dd>
                </div>
              )}
              {order.order_status === "delivered" && !(selfDelivery && Number(order.total_cod) === 0) && (
                <div className="flex justify-between text-ink-soft">
                  <dt>{selfDelivery ? "Cash" : "Courier payout"}</dt>
                  <dd className={order.remitted_at ? "text-frog-dark" : "text-gold-dark"}>
                    {order.remitted_at ? `Received ${when(order.remitted_at)}` : "Awaiting payout"}
                  </dd>
                </div>
              )}
              {order.cancel_reason && (
                <div className="flex justify-between text-ink-soft"><dt>Cancel reason</dt><dd>{order.cancel_reason}</dd></div>
              )}
            </dl>
          </Section>
        </div>

        <div className="min-w-0 space-y-4">
          <HistoryCard
            orders={history}
            currentId={order.id}
            title={history.length > 1 ? `📦 ${history.length} orders from this customer` : "📦 Customer history"}
          />

          {latestAttempt && (
            <Section title="☎ Delivery attempts">
              <ul className="space-y-2">
                {[...attempts].sort((a, b) => b.attempt_no - a.attempt_no).map((attempt) => (
                  <li key={attempt.id} className="rounded-xl bg-cream/70 p-3 text-sm font-bold text-ink">
                    Attempt {attempt.attempt_no}: {attempt.status.replaceAll("_", " ")}
                    {attempt.reason ? ` — ${attempt.reason}` : ""}
                    <span className="block text-xs text-ink-soft">
                      {attempt.next_delivery_date ? `Next try ${attempt.next_delivery_date} · ` : ""}
                      Call: {attempt.call_status.replaceAll("_", " ")}
                    </span>
                  </li>
                ))}
              </ul>
              <Link href="/delivery" className="mt-2 inline-block font-display text-xs font-extrabold text-sky-dark underline">
                Open delivery desk →
              </Link>
            </Section>
          )}

          <Section title={selfDelivery ? "📍 Delivery history" : "📍 Courier tracking history"}>
            <TrackingHistory live={live} events={data.events} loading={liveState === "loading"} />
          </Section>
        </div>
      </div>
      {confirmDialog}
    </main>
  );
}

/** The branch holding the parcel, big, with its numbers as call buttons. */
function BranchPanel({ branch, checking }: { branch: string | null; checking: boolean }) {
  if (checking) {
    return <div className="h-24 animate-pulse rounded-2xl bg-surface-soft" aria-label="Asking the courier which branch has this parcel" />;
  }
  if (!branch) {
    return (
      <p className="rounded-xl bg-surface-soft px-3 py-2 text-sm font-bold text-ink-soft">
        The courier hasn&apos;t assigned a branch to this parcel.
      </p>
    );
  }
  const known = findCourierBranch(branch);
  const name = branchDisplayName(branch);
  return (
    <div
      className="branch-chip rounded-2xl border-2 p-4"
      style={{ "--branch-hue": branchHue(branch) } as CSSProperties}
    >
      <p className="font-display text-xs font-extrabold uppercase tracking-wide opacity-80">Branch holding the parcel</p>
      <p className="mt-0.5 flex items-center gap-2 font-display text-2xl font-extrabold">
        <span aria-hidden className="branch-chip-dot h-3 w-3 rounded-full" />
        {name}
      </p>
      {known ? (
        <div className="mt-3 flex flex-wrap gap-2">
          {known.phones.map((phone) => (
            <a
              key={phone}
              href={phoneHref(phone)}
              className="flex min-h-12 items-center gap-2 rounded-xl bg-surface px-4 font-mono text-lg font-extrabold text-ink shadow-sm hover:ring-2 hover:ring-frog"
              aria-label={`Call ${name} branch on ${phone}`}
            >
              📞 {phone}
            </a>
          ))}
          {known.email && (
            <a href={`mailto:${known.email}`} className="flex min-h-12 items-center rounded-xl px-2 text-sm font-bold underline">
              {known.email}
            </a>
          )}
        </div>
      ) : (
        <p className="mt-2 text-sm font-bold">This branch isn&apos;t in the branch directory yet, so there&apos;s no number to show.</p>
      )}
    </div>
  );
}

function TrackingHistory({
  live,
  events,
  loading,
}: {
  live: LiveTracking | null;
  events: TrackingEvent[];
  loading: boolean;
}) {
  if (live && live.history.length > 0) {
    return (
      <ol className="space-y-3 border-l-2 border-cardline pl-4">
        {live.history.map((row, index) => (
          <li key={`${row.status_created_at}-${index}`} className="relative">
            <span className={`absolute -left-[1.4rem] top-1 h-3 w-3 rounded-full border-2 border-surface ${index === 0 ? "bg-frog" : "bg-cardline"}`} aria-hidden />
            <p className="font-display text-sm font-extrabold text-ink">{row.status_name}</p>
            {row.remarks && <p className="text-xs font-semibold text-ink">{row.remarks}</p>}
            <p className="text-xs font-bold text-ink-soft">{courierWhen(row.status_created_at)}</p>
          </li>
        ))}
      </ol>
    );
  }
  if (loading) return <p className="text-sm font-bold text-ink-soft">Loading the courier&apos;s history…</p>;
  if (events.length > 0) {
    return (
      <ol className="space-y-3 border-l-2 border-cardline pl-4">
        {[...events].reverse().map((event) => (
          <li key={event.id}>
            <p className="font-display text-sm font-extrabold text-ink">{event.checkpoint}</p>
            <p className="text-xs font-bold text-ink-soft">{when(event.created_at)}</p>
          </li>
        ))}
      </ol>
    );
  }
  return <p className="text-sm font-bold text-ink-soft">No tracking updates yet.</p>;
}
