"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import type { BranchCallItem } from "@/lib/branch-calls";
import { addDays, customerDraft, type DraftLanguage } from "@/lib/branch-calls-policy";
import { findCourierBranch, phoneHref } from "@/lib/courier-branches";
import { BranchChip } from "../components/branch-chip";
import { Froggy } from "../components/froggy";
import { PushAlerts } from "../components/push-alerts";
import { Button } from "../components/ui";

interface Data {
  today: string;
  now: number;
  open: BranchCallItem[];
  done: BranchCallItem[];
}

type Action = "coming_today" | "called" | "remove" | "no_answer" | "tomorrow" | "reopen" | "another_day";

const shortDay = (day: string) =>
  new Date(`${day}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Colombo" });
const promisedAt = (iso: string) =>
  new Date(iso).toLocaleDateString("en-GB", { weekday: "short", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Colombo" });

function byBranch(items: BranchCallItem[]): [string, BranchCallItem[]][] {
  const groups = new Map<string, BranchCallItem[]>();
  for (const item of items) groups.set(item.branch ?? "", [...(groups.get(item.branch ?? "") ?? []), item]);
  // Biggest branch first; parcels with no known branch last.
  return [...groups].sort(([a, x], [b, y]) => Number(!a) - Number(!b) || y.length - x.length);
}

export default function BranchCallsPage() {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/branch-calls", { cache: "no-store" });
      const next = await res.json();
      if (!res.ok) throw new Error(next.error);
      setData(next);
    } catch (err) {
      setError((err instanceof Error && err.message) || "Could not load the branch calls.");
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
    // Coming back from the phone call: "no answer" waits may be over.
    const refresh = () => document.visibilityState === "visible" && void load();
    document.addEventListener("visibilitychange", refresh);
    return () => document.removeEventListener("visibilitychange", refresh);
  }, [load]);

  const act = useCallback(
    async (id: string, action: Action, day?: string) => {
      setBusyId(id);
      setError("");
      try {
        const res = await fetch(`/api/branch-calls/${id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action, day }),
        });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || "Could not save that. Try again.");
        await load();
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not save that. Try again.");
      } finally {
        setBusyId(null);
      }
    },
    [load]
  );

  const today = data?.today ?? "";
  const open = data?.open ?? [];
  const reached = open.filter((c) => c.call_on <= today);
  const waiting = (c: BranchCallItem) => Boolean(c.retry_at && data && Date.parse(c.retry_at) > data.now);
  const now = reached.filter((c) => !c.out_today && !waiting(c));
  const later = reached.filter((c) => !c.out_today && waiting(c));
  const onRoad = reached.filter((c) => c.out_today);
  const upcoming = open.filter((c) => c.call_on > today);
  const card = (c: BranchCallItem) => <CallCard key={c.id} call={c} today={today} busy={busyId === c.id} act={act} />;

  return (
    <main className="mx-auto min-w-0 max-w-3xl space-y-5 p-4 pb-28 sm:p-6 sm:pb-6">
      <header className="flex items-center gap-3">
        <Froggy mood={now.length ? "idle" : "happy"} size={52} />
        <div className="min-w-0 flex-1">
          <h1 className="font-display text-2xl font-extrabold text-ink">📞 Branch calls</h1>
          <p className="text-sm font-semibold leading-snug text-ink-soft">
            Say “mn heta branch ekt gannam” in a chat and the parcel lands here.
          </p>
        </div>
      </header>

      <PushAlerts />

      {error && (
        <p role="alert" className="rounded-xl border-2 border-danger-line bg-danger-bg p-3 text-sm font-bold text-danger-ink">
          {error}
        </p>
      )}
      {!data && !error && <p className="font-bold text-ink-soft">Loading…</p>}
      {data && now.length === 0 && (
        <p className="card3d p-6 text-center font-display text-lg font-extrabold text-frog-dark">
          {later.length ? "Nothing to call this minute." : "🎉 No branches to call right now."}
        </p>
      )}

      {byBranch(now).map(([branch, calls]) => (
        <section key={branch || "none"} className="space-y-2">
          <BranchHeader branch={branch} count={calls.length} />
          <ul className="space-y-2">{calls.map(card)}</ul>
        </section>
      ))}

      <Group title="No answer, try again soon" calls={later} card={card} />
      <Group title="Out for delivery today, no need to call" calls={onRoad} card={card} />
      <Group title="Coming up" calls={upcoming} card={card} />

      {data && data.done.length > 0 && (
        <section className="space-y-2">
          <h2 className="font-display text-base font-extrabold text-ink">Called today ({data.done.length})</h2>
          <ul className="space-y-2">
            {data.done.map((c) => (
              <DoneCard key={c.id} call={c} busy={busyId === c.id} act={act} />
            ))}
          </ul>
        </section>
      )}
    </main>
  );
}

function BranchHeader({ branch, count }: { branch: string; count: number }) {
  const phones = findCourierBranch(branch)?.phones ?? [];
  return (
    <div className="flex flex-wrap items-center gap-2">
      <h2 className="min-w-0 flex-1 font-display text-lg font-extrabold text-ink">
        {branch || "Branch not known yet"}{" "}
        <span className="text-sm text-ink-soft">
          {count} parcel{count === 1 ? "" : "s"}
        </span>
      </h2>
      {phones.map((phone) => (
        <a
          key={phone}
          href={phoneHref(phone)}
          aria-label={`Call ${branch} branch on ${phone}`}
          className="btn3d flex min-h-11 items-center border-sky-edge bg-sky !px-4 !py-0 text-sm text-on-bright"
        >
          📞 {phone}
        </a>
      ))}
      {branch && phones.length === 0 && <p className="text-sm font-bold text-ink-soft">No number for this branch.</p>}
    </div>
  );
}

function Group({ title, calls, card }: { title: string; calls: BranchCallItem[]; card: (c: BranchCallItem) => React.ReactNode }) {
  if (calls.length === 0) return null;
  return (
    <section className="space-y-2">
      <h2 className="font-display text-base font-extrabold text-ink">
        {title} ({calls.length})
      </h2>
      <ul className="space-y-2">{calls.map(card)}</ul>
    </section>
  );
}

function CallTitle({ call }: { call: BranchCallItem }) {
  const name = call.customer_name || call.phone_number || "Customer";
  const cls = "font-display text-base font-extrabold text-sky-dark underline";
  if (call.order_id) return <Link href={`/orders/${call.order_id}`} className={cls}>{name}</Link>;
  return <Link href={`/?chat=${encodeURIComponent(call.chat_id)}`} className={cls}>{name}</Link>;
}

function CallCard({
  call,
  today,
  busy,
  act,
}: {
  call: BranchCallItem;
  today: string;
  busy: boolean;
  act: (id: string, action: Action, day?: string) => Promise<void>;
}) {
  const [picking, setPicking] = useState(false);
  const [day, setDay] = useState("");
  const small = "min-h-11 !px-3 !py-2 !text-sm";
  const link = "min-h-11 px-1 text-sm font-bold text-ink-soft underline disabled:opacity-50";
  const upcoming = call.call_on > today;
  return (
    <li className="card3d p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <CallTitle call={call} />
        {call.tracking_id && <span className="font-mono text-base font-extrabold text-ink">{call.tracking_id}</span>}
      </div>
      <p className="mt-0.5 text-sm font-semibold text-ink-soft">
        {[call.order_no, call.city, call.phone_number].filter(Boolean).join(" · ")}
        {!call.order_id && " · no parcel found for this chat"}
      </p>
      {call.promise && (
        <p className="mt-2 text-sm font-semibold text-ink">
          You said {promisedAt(call.promised_at)}: “{call.promise}”
        </p>
      )}
      {call.courier_status && call.courier_status !== "booked" && (
        <p className="mt-1 line-clamp-2 text-sm font-semibold text-ink-soft">Courier: {call.courier_status}</p>
      )}
      {call.attempts > 0 && (
        <p className="mt-1 text-sm font-bold text-flame-dark">
          No answer {call.attempts === 1 ? "once" : `${call.attempts} times`}
          {call.retry_at && `, try again ${clock(call.retry_at)}`}
        </p>
      )}
      {(upcoming || call.retry_at || call.out_today) && call.branch && <BranchChip branch={call.branch} />}

      {upcoming ? (
        <div className="mt-1 flex flex-wrap items-center gap-x-4">
          <span className="text-sm font-bold text-ink">For {shortDay(call.call_on)}</span>
          <button type="button" disabled={busy} onClick={() => void act(call.id, "called")} className={link}>
            Already called
          </button>
          <button type="button" disabled={busy} onClick={() => void act(call.id, "remove")} className={link}>
            Remove
          </button>
        </div>
      ) : (
        <>
          <div className="mt-3 grid grid-cols-3 gap-2">
            <Button tone="frog" disabled={busy} onClick={() => void act(call.id, "coming_today")} className={small}>
              Coming today
            </Button>
            <Button tone="ghost" disabled={busy} aria-expanded={picking} onClick={() => setPicking(!picking)} className={small}>
              Another day
            </Button>
            <Button tone="ghost" disabled={busy} onClick={() => void act(call.id, "no_answer")} className={small}>
              No answer
            </Button>
          </div>
          {picking && (
            <div className="mt-3 flex flex-wrap items-end gap-2">
              <label className="text-sm font-bold text-ink">
                Delivery day
                <input
                  type="date"
                  min={today}
                  value={day || addDays(today, 1)}
                  onChange={(e) => setDay(e.target.value)}
                  className="mt-1 block min-h-11 rounded-xl border-2 border-cardline bg-surface px-3 text-base font-semibold text-ink"
                />
              </label>
              <Button tone="frog" disabled={busy} onClick={() => void act(call.id, "another_day", day || addDays(today, 1))} className={small}>
                Save
              </Button>
            </div>
          )}
          <div className="mt-1 flex flex-wrap gap-x-4">
            <button type="button" disabled={busy} onClick={() => void act(call.id, "tomorrow")} className={link}>
              Closed, call tomorrow
            </button>
            <button type="button" disabled={busy} onClick={() => void act(call.id, "remove")} className={link}>
              Remove
            </button>
          </div>
        </>
      )}
    </li>
  );
}

function DoneCard({
  call,
  busy,
  act,
}: {
  call: BranchCallItem;
  busy: boolean;
  act: (id: string, action: Action) => Promise<void>;
}) {
  const news = call.outcome === "coming_today" || call.outcome === "another_day" ? call.outcome : null;
  return (
    <li className="card3d p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <CallTitle call={call} />
        <span className="text-sm font-bold text-frog-dark">
          {call.outcome === "coming_today"
            ? "Coming today"
            : call.outcome === "another_day" && call.delivery_on
              ? `Coming ${shortDay(call.delivery_on)}`
              : "Called"}
        </span>
      </div>
      {news && <CustomerUpdate call={call} outcome={news} />}
      <button
        type="button"
        disabled={busy}
        onClick={() => void act(call.id, "reopen")}
        className="min-h-11 text-sm font-bold text-ink-soft underline disabled:opacity-50"
      >
        Undo, put it back
      </button>
    </li>
  );
}

// The update is only ever a draft: the owner reads it and presses send, one
// customer at a time, which keeps the WhatsApp number safe.
function CustomerUpdate({ call, outcome }: { call: BranchCallItem; outcome: "coming_today" | "another_day" }) {
  const sentKey = `branch-call-told:${call.id}`;
  const variant = call.id.charCodeAt(0);
  const [language, setLanguage] = useState<DraftLanguage>("singlish");
  const [text, setText] = useState(() => customerDraft(outcome, call.delivery_on, "singlish", variant));
  const [state, setState] = useState<"draft" | "sending" | "sent">(() => {
    try {
      return localStorage.getItem(sentKey) ? "sent" : "draft";
    } catch {
      return "draft";
    }
  });
  const [error, setError] = useState("");
  const sending = useRef(false);

  if (state === "sent") return <p className="mt-1 text-sm font-bold text-frog-dark">✓ Customer told</p>;

  const switchTo = (next: DraftLanguage) => {
    setLanguage(next);
    setText(customerDraft(outcome, call.delivery_on, next, variant));
  };

  async function send() {
    if (sending.current || !text.trim()) return;
    sending.current = true;
    setState("sending");
    setError("");
    try {
      const res = await fetch("/api/whatsapp/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chatId: call.chat_id, text: text.trim() }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || "Not sent. Try again.");
      try {
        localStorage.setItem(sentKey, "1");
      } catch {}
      setState("sent");
    } catch (err) {
      setState("draft");
      setError(err instanceof Error ? err.message : "Not sent. Try again.");
    } finally {
      sending.current = false;
    }
  }

  return (
    <div className="mt-2 space-y-2">
      <label className="block text-sm font-bold text-ink">
        Tell the customer
        <textarea
          rows={3}
          value={text}
          onChange={(e) => setText(e.target.value)}
          className="mt-1 w-full rounded-xl border-2 border-cardline bg-surface px-3 py-2 text-base font-semibold text-ink outline-none focus:border-frog"
        />
      </label>
      {error && <p role="alert" className="text-sm font-bold text-danger-ink">{error}</p>}
      <div className="flex flex-wrap items-center gap-3">
        <Button tone="frog" onClick={() => void send()} disabled={state === "sending" || !text.trim()} className="min-h-11 !px-4 !py-2 !text-sm">
          {state === "sending" ? "Sending…" : "Send on WhatsApp"}
        </Button>
        <button
          type="button"
          onClick={() => switchTo(language === "singlish" ? "english" : "singlish")}
          className="min-h-11 text-sm font-bold text-sky-dark underline"
        >
          {language === "singlish" ? "Write it in English" : "Write it in Singlish"}
        </button>
      </div>
    </div>
  );
}
