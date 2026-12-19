"use client";

// People who wanted to buy on WhatsApp but have no order. The evening scan (or
// "Scan now") fills the list; the operator opens each chat and decides. Nothing
// on this page books an order or sends a message.

import { useCallback, useEffect, useMemo, useState } from "react";
import type { MissedOrder, ScanResult } from "@/lib/missed-orders";
import type { ShownVerdict } from "@/lib/missed-orders-policy";
import { timeAgo } from "../components/crm-ui";
import { Froggy } from "../components/froggy";
import { Button, Card } from "../components/ui";

const TABS: Array<{ key: ShownVerdict; label: string; hint: string; empty: string }> = [
  { key: "agreed", label: "✅ Said yes", hint: "Agreed or sent details", empty: "Nobody who said yes is missing an order 🎉" },
  { key: "waiting", label: "⏳ Waiting on you", hint: "Asked, got no answer", empty: "Nobody is waiting for an answer 🎉" },
  { key: "check", label: "👀 Check yourself", hint: "Photo, voice note or unclear", empty: "Nothing unclear to check" },
  { key: "deciding", label: "🤔 Still deciding", hint: "Interested, went quiet", empty: "Nobody is still deciding" },
];

const localPhone = (key: string) => (key ? `0${key}` : "");
const nameOf = (item: MissedOrder) => item.name || localPhone(item.phone_key) || "Unknown customer";

export default function MissedOrdersPage() {
  const [items, setItems] = useState<MissedOrder[]>([]);
  const [lastScan, setLastScan] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [tab, setTab] = useState<ShownVerdict>("agreed");
  // Null when no scan is running; otherwise how far it has got.
  const [scan, setScan] = useState<{ read: number; remaining: number | null; checked: number; toCheck: number } | null>(null);
  const [scanNote, setScanNote] = useState("");
  const [saving, setSaving] = useState<string | null>(null);
  const [lastCleared, setLastCleared] = useState<MissedOrder | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/missed-orders", { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Missed orders could not be loaded");
      setItems(data.items);
      setLastScan(data.lastScan);
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Missed orders could not be loaded");
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  useEffect(() => {
    if (!lastCleared) return;
    const timer = window.setTimeout(() => setLastCleared(null), 8000);
    return () => window.clearTimeout(timer);
  }, [lastCleared]);

  // The server reads for up to a minute at a time, so a long first scan is
  // several calls, with the list filling in between them.
  const runScan = async () => {
    setScanNote("");
    setError("");
    setScan({ read: 0, remaining: null, checked: 0, toCheck: 0 });
    let read = 0;
    let checked = 0;
    try {
      for (;;) {
        const res = await fetch("/api/missed-orders", { method: "POST" });
        const data = (await res.json()) as ScanResult & { error?: string };
        if (!res.ok) throw new Error(data.error || "The scan stopped. Please try again.");
        read += data.read;
        checked += data.checked;
        setScan({ read, remaining: data.remaining, checked, toCheck: data.toCheck });
        if (data.read > 0 || data.checked > 0) await load();
        if (data.stopped) {
          setScanNote(data.remaining > 0 ? `${data.stopped} ${data.remaining} chats left.` : data.stopped);
          break;
        }
        if (data.remaining > 0 && data.waitMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, data.waitMs));
          continue;
        }
        // Every chat has its first read: keep going for second looks while
        // they move. A call that read chats may have had no time left for one.
        if (data.remaining === 0 && data.toCheck > 0 && (data.checked > 0 || data.read > 0)) continue;
        if (data.remaining === 0 || data.read === 0) {
          const second =
            data.remaining > 0
              ? ""
              : `${checked > 0 ? ` ${checked} double-checked by the stronger model.` : ""}${
                  data.toCheck > 0
                    ? ` ${data.toCheck} still wait for a second look. ${data.checkNote ?? "The rest come with later scans."}`
                    : ""
                }`;
          setScanNote(
            (data.remaining > 0
              ? `Paused with ${data.remaining} chats left. Tap Scan now to carry on.`
              : read === 0
                ? "No new messages since the last scan."
                : `Read ${read} chat${read === 1 ? "" : "s"}. All up to date.`) + second
          );
          break;
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "The scan stopped. Please try again.");
    } finally {
      setScan(null);
    }
  };

  const clear = async (item: MissedOrder, undo = false) => {
    setSaving(item.customer_key);
    setError("");
    try {
      const res = await fetch("/api/missed-orders", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ customer_key: item.customer_key, undo }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not save that");
      if (undo) await load();
      else setItems((prev) => prev.filter((i) => i.customer_key !== item.customer_key));
      setLastCleared(undo ? null : item);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save that");
    } finally {
      setSaving(null);
    }
  };

  const counts = useMemo(() => {
    const out: Record<ShownVerdict, number> = { agreed: 0, waiting: 0, check: 0, deciding: 0 };
    for (const item of items) out[item.verdict]++;
    return out;
  }, [items]);
  const visible = items.filter((item) => item.verdict === tab);
  const active = TABS.find((t) => t.key === tab)!;
  const neverScanned = loaded && !lastScan && items.length === 0;

  return (
    <main className="mx-auto max-w-4xl space-y-4 p-4 pb-28 sm:p-6 sm:pb-10">
      <header className="flex flex-wrap items-center gap-3">
        <Froggy mood={scan ? "thinking" : loaded && !neverScanned && counts.agreed === 0 ? "happy" : "idle"} size={56} />
        <div className="min-w-0 flex-1 basis-52">
          <h1 className="font-display text-2xl font-extrabold text-ink">Missed orders</h1>
          <p className="text-sm font-bold text-ink-soft">
            Customers from the last 14 days who wanted to buy but have no order. Chats active in the last 10 minutes wait for the next scan.
          </p>
        </div>
        <Button tone="frog" disabled={scan !== null} onClick={() => void runScan()} className="min-h-11 w-full sm:w-auto">
          {scan ? "Reading chats…" : "🔎 Scan now"}
        </Button>
      </header>

      <p role="status" className="text-sm font-bold text-ink-soft">
        {scan
          ? scan.remaining === null
            ? "Reading your chats. The first scan can take 10 minutes or more, so keep this page open."
            : scan.remaining > 0 || scan.toCheck === 0
              ? `${scan.read} chats read, ${scan.remaining} to go. Keep this page open.`
              : `All chats read. Double-checking with the stronger model: ${scan.checked} done, ${scan.toCheck} to go. You can leave; the rest are done in later scans.`
          : scanNote || (lastScan ? `Last full scan ${timeAgo(lastScan)}. Runs by itself every evening around 6 and 10 pm.` : "")}
      </p>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4" role="group" aria-label="Show">
        {TABS.map(({ key, label, hint }) => (
          <button
            key={key}
            type="button"
            aria-pressed={tab === key}
            onClick={() => setTab(key)}
            className={`min-h-16 rounded-2xl border-2 px-3 py-2 text-left transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-frog ${
              tab === key ? "border-frog bg-pond" : "border-cardline bg-surface hover:border-frog/60"
            }`}
          >
            <span className="block font-display text-sm font-extrabold text-ink">
              {label} · {loaded ? counts[key] : "—"}
            </span>
            <span className="block text-xs font-bold text-ink-soft">{hint}</span>
          </button>
        ))}
      </div>

      {error && (
        <Card className="flex flex-wrap items-center justify-between gap-3 !border-danger-line bg-danger-bg p-4">
          <p role="alert" className="font-display text-sm font-bold text-danger-ink">⚠️ {error}</p>
          <button type="button" onClick={() => void load()} className="min-h-11 font-display text-sm font-extrabold text-danger-ink underline">
            Reload
          </button>
        </Card>
      )}

      {!loaded ? (
        <div className="space-y-3" aria-busy="true" aria-label="Loading missed orders">
          {[0, 1, 2].map((i) => (
            <div key={i} className="h-24 animate-pulse rounded-2xl border-2 border-cardline bg-surface-soft" />
          ))}
        </div>
      ) : visible.length === 0 ? (
        !error && (
          <Card className="flex flex-col items-center gap-3 p-10 text-center">
            <Froggy mood={scan ? "thinking" : neverScanned ? "idle" : "happy"} size={90} />
            <p className="font-display text-lg font-extrabold text-ink">
              {scan ? "Still reading…" : neverScanned ? "No scan yet. Tap Scan now to read your chats." : active.empty}
            </p>
          </Card>
        )
      ) : (
        <ul className="space-y-2">
          {visible.map((item) => (
            <MissedRow key={item.customer_key} item={item} busy={saving === item.customer_key} onClear={() => void clear(item)} />
          ))}
        </ul>
      )}

      {lastCleared && (
        <div className="fixed inset-x-3 bottom-[calc(5.5rem+env(safe-area-inset-bottom))] z-30 mx-auto flex max-w-md items-center justify-between gap-3 rounded-2xl border-2 border-cardline bg-surface px-4 py-3 shadow-2xl lg:bottom-6">
          <p role="status" className="min-w-0 truncate font-display text-sm font-extrabold text-ink">
            {nameOf(lastCleared)} taken off the list
          </p>
          <button
            type="button"
            disabled={saving !== null}
            onClick={() => void clear(lastCleared, true)}
            className="min-h-11 shrink-0 rounded-xl px-3 font-display text-sm font-extrabold text-sky-dark underline"
          >
            Undo
          </button>
        </div>
      )}
    </main>
  );
}

function MissedRow({ item, busy, onClear }: { item: MissedOrder; busy: boolean; onClear: () => void }) {
  const phone = localPhone(item.phone_key);
  const linkBtn =
    "flex min-h-11 flex-1 items-center justify-center rounded-xl border-2 border-cardline bg-surface px-3 font-display text-sm font-extrabold text-ink transition hover:border-frog focus-visible:outline-2 focus-visible:outline-frog";
  return (
    <li>
      <Card className="flex flex-col gap-3 p-4 md:flex-row md:items-center">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="break-words font-display text-base font-extrabold text-ink">{nameOf(item)}</span>
            {item.sent_phone && (
              <span className="rounded-lg bg-pond px-2 py-0.5 font-display text-[11px] font-extrabold text-frog-dark">Sent a phone number</span>
            )}
            {item.double_checked && (
              <span title="A stronger Gemini model read this chat a second time" className="rounded-lg bg-pond px-2 py-0.5 font-display text-[11px] font-extrabold text-frog-dark">✓ Double-checked</span>
            )}
            {item.ordered_before && (
              <span className="rounded-lg bg-sky-tint px-2 py-0.5 font-display text-[11px] font-extrabold text-sky-dark">Ordered before</span>
            )}
          </div>
          <p className="mt-0.5 text-xs font-bold text-ink-soft">
            {phone && item.name ? `${phone} · ` : ""}last message {timeAgo(item.last_inbound_ts)}
          </p>
          <p className="mt-1 text-sm font-semibold text-ink">{item.reason}</p>
          {item.quote && (
            <p className="mt-1 break-words border-l-4 border-cardline pl-2 text-sm font-semibold text-ink-soft">“{item.quote}”</p>
          )}
        </div>
        <div className="flex flex-col gap-2 md:w-56">
          <div className="flex gap-2">
            {/* New tab, so the list keeps its place while you read the chat. */}
            <a href={`/?chat=${encodeURIComponent(item.chat_id)}`} target="_blank" rel="noreferrer" className={linkBtn}>
              💬 Chat
            </a>
            {item.phone_key && (
              <a href={`https://wa.me/94${item.phone_key}`} target="_blank" rel="noreferrer" className={linkBtn}>
                WhatsApp
              </a>
            )}
          </div>
          <Button tone="ghost" disabled={busy} onClick={onClear} title="Comes back only if they write again" className="min-h-11 !px-3 !py-2 !text-sm">
            ✓ Dealt with
          </Button>
        </div>
      </Card>
    </li>
  );
}
