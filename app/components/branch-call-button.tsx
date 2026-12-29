"use client";

import { useState } from "react";
import type { BranchCall } from "@/lib/branch-calls";
import { Button } from "./ui";

const dayLabel = (day: string) =>
  new Date(`${day}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });

// Puts this customer's parcel on the branch call list for the next morning.
// Mount it with a key per chat or order, so "added" never carries over.
export function BranchCallButton({
  chatId,
  orderId,
  className = "",
  onAdded,
}: {
  chatId?: string;
  orderId?: string;
  className?: string;
  onAdded?: () => void;
}) {
  const [state, setState] = useState<{ step: "idle" | "saving" | "failed" } | { step: "added"; day: string }>({ step: "idle" });

  async function add() {
    setState({ step: "saving" });
    try {
      const res = await fetch("/api/branch-calls", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, order_id: orderId }),
      });
      if (!res.ok) throw new Error();
      const data = (await res.json()) as { calls: BranchCall[] };
      setState({ step: "added", day: data.calls[0].call_on });
      onAdded?.();
    } catch {
      setState({ step: "failed" });
    }
  }

  return (
    <Button
      tone="ghost"
      onClick={() => void add()}
      disabled={state.step === "saving" || state.step === "added"}
      className={className}
      aria-live="polite"
    >
      {state.step === "added"
        ? `✓ On the call list, ${dayLabel(state.day)}`
        : state.step === "saving"
          ? "Adding…"
          : state.step === "failed"
            ? "⚠️ Not added, tap to retry"
            : "📞 Call branch tomorrow"}
    </Button>
  );
}
