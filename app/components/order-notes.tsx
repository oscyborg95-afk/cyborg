"use client";

import { useCallback, useEffect, useState } from "react";
import type { OrderNote } from "@/lib/order-notes";
import { useConfirm } from "./confirm-dialog";
import { Button } from "./ui";

// Notes on one order ("deliver on the 24th", "call before sending"), each with
// an optional reminder day. Open notes also show when the parcel is scanned
// and, on their day, in Reminders and the owner's morning WhatsApp digest.

function colomboToday(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Colombo" }).format(new Date());
}

function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

const DAY = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" });

export function formatNoteDay(day: string): string {
  return DAY.format(new Date(`${day}T00:00:00Z`));
}

export function ReminderBadge({ day, today }: { day: string; today: string }) {
  const tone =
    day < today
      ? "bg-red-600 text-white"
      : day === today
        ? "bg-flame text-on-bright"
        : "bg-sky-tint text-sky-dark";
  const label = day < today ? `Overdue · ${formatNoteDay(day)}` : day === today ? "Today" : formatNoteDay(day);
  return <span className={`rounded-full px-2 py-0.5 font-display text-xs font-extrabold ${tone}`}>⏰ {label}</span>;
}

export function OrderNotesPanel({ orderId }: { orderId: string }) {
  const [notes, setNotes] = useState<OrderNote[] | null>(null);
  const [body, setBody] = useState("");
  const [remindOn, setRemindOn] = useState("");
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const { confirm, confirmDialog } = useConfirm();
  const today = colomboToday();

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/orders/${orderId}/notes`, { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not load the notes");
      setNotes(data.notes);
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load the notes");
    }
  }, [orderId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  const add = async () => {
    if (!body.trim()) return;
    setSaving(true);
    try {
      const res = await fetch(`/api/orders/${orderId}/notes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body, remind_on: remindOn || null }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not save the note");
      setBody("");
      setRemindOn("");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the note");
    } finally {
      setSaving(false);
    }
  };

  const change = async (note: OrderNote, method: "PATCH" | "DELETE", patch?: Record<string, unknown>) => {
    if (method === "DELETE" && !(await confirm({ title: "Delete this note?", confirmLabel: "Delete note", cancelLabel: "Keep note", danger: true }))) return;
    setBusyId(note.id);
    try {
      const res = await fetch(`/api/notes/${note.id}`, {
        method,
        headers: { "Content-Type": "application/json" },
        body: patch ? JSON.stringify(patch) : undefined,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not update the note");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update the note");
    } finally {
      setBusyId(null);
    }
  };

  const open = notes?.filter((n) => !n.done_at) ?? [];
  const done = notes?.filter((n) => n.done_at) ?? [];

  return (
    <div className="space-y-3">
      {confirmDialog}
      {open.length > 0 && (
        <ul className="space-y-2">
          {open.map((n) => (
            <li key={n.id} className="rounded-xl border-2 border-gold/50 bg-gold/10 p-3">
              <div className="flex flex-wrap items-center gap-2">
                {n.remind_on && <ReminderBadge day={n.remind_on} today={today} />}
              </div>
              <p className="mt-1 whitespace-pre-wrap text-sm font-bold text-ink">{n.body}</p>
              <div className="mt-2 flex gap-3">
                <button
                  type="button"
                  disabled={busyId === n.id}
                  onClick={() => void change(n, "PATCH", { done: true })}
                  className="font-display text-xs font-extrabold text-frog-dark underline"
                >
                  ✓ Done
                </button>
                <button
                  type="button"
                  disabled={busyId === n.id}
                  onClick={() => void change(n, "DELETE")}
                  className="font-display text-xs font-extrabold text-ink-soft underline"
                >
                  Delete
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {notes && open.length === 0 && (
        <p className="text-sm font-bold text-ink-soft">No open notes. Add one if the customer asked for something.</p>
      )}

      <div className="space-y-2">
        <textarea
          value={body}
          onChange={(e) => setBody(e.target.value)}
          rows={2}
          maxLength={500}
          placeholder="e.g. Customer asked to deliver on the 24th"
          className="w-full rounded-xl border-2 border-cardline bg-surface p-2 text-sm font-semibold text-ink"
        />
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1 text-xs font-bold text-ink-soft">
            Remind me on
            <input
              type="date"
              value={remindOn}
              min={today}
              onChange={(e) => setRemindOn(e.target.value)}
              className="rounded-lg border-2 border-cardline bg-surface px-2 py-1 text-sm font-bold text-ink"
            />
          </label>
          {[
            ["Tomorrow", 1],
            ["+2 days", 2],
            ["+1 week", 7],
          ].map(([label, n]) => (
            <button
              key={label}
              type="button"
              onClick={() => setRemindOn(addDays(today, n as number))}
              className="rounded-full border-2 border-cardline px-2 py-0.5 text-xs font-bold text-ink-soft"
            >
              {label}
            </button>
          ))}
          {remindOn && (
            <button type="button" onClick={() => setRemindOn("")} className="text-xs font-bold text-ink-soft underline">
              No reminder
            </button>
          )}
        </div>
        <Button tone="gold" onClick={() => void add()} disabled={saving || !body.trim()} className="min-h-11 w-full sm:w-auto">
          {saving ? "Saving…" : "📝 Add note"}
        </Button>
      </div>

      {error && <p className="text-xs font-bold text-danger-ink">{error}</p>}

      {done.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer font-display text-xs font-extrabold text-ink-soft">
            Done ({done.length})
          </summary>
          <ul className="mt-2 space-y-1">
            {done.map((n) => (
              <li key={n.id} className="flex items-start justify-between gap-2 text-ink-soft">
                <span className="line-through">{n.body}</span>
                <button
                  type="button"
                  disabled={busyId === n.id}
                  onClick={() => void change(n, "PATCH", { done: false })}
                  className="shrink-0 text-xs font-bold underline"
                >
                  Reopen
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
