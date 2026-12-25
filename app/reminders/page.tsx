"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { ReminderItem } from "@/lib/order-notes";
import { ReminderBadge } from "../components/order-notes";
import { Froggy } from "../components/froggy";

// Order notes whose reminder day has come or is within a week: overdue first,
// then today, then coming up. Tick one off once it's handled.
export default function RemindersPage() {
  const [items, setItems] = useState<ReminderItem[] | null>(null);
  const [today, setToday] = useState("");
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/reminders", { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not load reminders");
      setItems(data.reminders);
      setToday(data.today);
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load reminders");
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  const done = async (id: string) => {
    setBusyId(id);
    try {
      const res = await fetch(`/api/notes/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ done: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not tick it off");
      setItems((list) => list?.filter((r) => r.id !== id) ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not tick it off");
    } finally {
      setBusyId(null);
    }
  };

  const groups: Array<[string, ReminderItem[]]> = items
    ? [
        ["Overdue", items.filter((r) => (r.remind_on ?? "") < today)],
        ["Today", items.filter((r) => r.remind_on === today)],
        ["Coming up (7 days)", items.filter((r) => (r.remind_on ?? "") > today)],
      ]
    : [];

  return (
    <main className="mx-auto min-w-0 max-w-3xl space-y-5 p-4 pb-28 sm:p-6 sm:pb-6">
      <header className="flex items-center gap-3">
        <Froggy mood="happy" size={52} />
        <div className="min-w-0 flex-1">
          <h1 className="font-display text-2xl font-extrabold text-ink">⏰ Reminders</h1>
          <p className="font-display text-sm font-bold leading-snug text-ink-soft">
            Notes on orders whose day has come. Add one from any order&apos;s page.
          </p>
        </div>
      </header>

      {error && (
        <p className="rounded-xl border-2 border-danger-line bg-danger-bg p-3 text-sm font-bold text-danger-ink">{error}</p>
      )}
      {!items && !error && <p className="font-bold text-ink-soft">Loading…</p>}
      {items && items.length === 0 && (
        <p className="card3d p-6 text-center font-display font-extrabold text-frog-dark">
          🎉 Nothing due this week.
        </p>
      )}

      {groups
        .filter(([, list]) => list.length > 0)
        .map(([title, list]) => (
          <section key={title} className="space-y-2">
            <h2 className="font-display text-xs font-extrabold uppercase tracking-wide text-ink-soft">
              {title} ({list.length})
            </h2>
            <ul className="space-y-2">
              {list.map((r) => (
                <li key={r.id} className="card3d p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Link href={`/orders/${r.order_id}`} className="font-display text-base font-extrabold text-sky-dark underline">
                      {r.order_no ?? "Order"} · {r.customer_name}
                    </Link>
                    {r.remind_on && <ReminderBadge day={r.remind_on} today={today} />}
                  </div>
                  <p className="mt-1 whitespace-pre-wrap text-sm font-bold text-ink">{r.body}</p>
                  <div className="mt-2 flex flex-wrap items-center gap-3 text-xs font-bold text-ink-soft">
                    <span>
                      {r.city} · {r.order_status}
                    </span>
                    <a href={`tel:${r.phone_number}`} className="text-sky-dark underline">
                      📞 {r.phone_number}
                    </a>
                    <button
                      type="button"
                      disabled={busyId === r.id}
                      onClick={() => void done(r.id)}
                      className="ml-auto rounded-lg bg-frog px-3 py-1.5 font-display text-xs font-extrabold text-on-bright"
                    >
                      {busyId === r.id ? "…" : "✓ Done"}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        ))}
    </main>
  );
}
