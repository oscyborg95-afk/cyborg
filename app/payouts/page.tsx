"use client";

import { useCallback, useEffect, useState } from "react";
import type { Order } from "@/lib/types";
import { Froggy } from "../components/froggy";
import { RemittancePanel } from "../components/remittance-panel";
import { Card } from "../components/ui";

// Courier payouts: upload the courier's payment invoice, mark delivered COD as
// received, and settle what is owed to other sellers. Moved here from the
// Orders page so Orders is only orders.
export default function PayoutsPage() {
  const [unremitted, setUnremitted] = useState<Order[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      // Every delivered-but-unpaid order comes back regardless of the limit.
      const res = await fetch("/api/orders?limit=1", { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not load orders");
      setUnremitted(
        (data.orders as Order[]).filter((order) => order.order_status === "delivered" && !order.remitted_at)
      );
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load orders");
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
  }, [refresh]);

  return (
    <main className="mx-auto min-w-0 max-w-5xl space-y-5 p-4 pb-28 sm:p-6 sm:pb-6">
      <header className="flex items-center gap-3">
        <Froggy mood="happy" size={52} />
        <div className="min-w-0 flex-1">
          <h1 className="font-display text-2xl font-extrabold text-ink">Courier payouts</h1>
          <p className="font-display text-sm font-bold leading-snug text-ink-soft">
            Record the courier&apos;s payment invoice and settle what you owe other sellers
          </p>
        </div>
      </header>
      {error && (
        <Card className="!border-danger-line bg-danger-bg p-3 font-display text-sm font-bold text-danger-ink">⚠️ {error}</Card>
      )}
      {note && (
        <Card className="animate-pop p-3">
          <p className="font-display text-sm font-bold text-ink">{note}</p>
        </Card>
      )}
      <RemittancePanel
        outstandingCount={unremitted.length}
        outstandingGross={unremitted.reduce((sum, order) => sum + Number(order.total_cod || 0), 0)}
        onRecorded={async (message) => {
          setNote(message);
          await refresh();
        }}
      />
    </main>
  );
}
