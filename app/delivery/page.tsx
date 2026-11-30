"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { DeliveryAttempt, Order, TrackingHealth } from "@/lib/types";
import { DeliveryRescuePanel, TrackingHealthPanel } from "../components/delivery-desk";
import { Froggy } from "../components/froggy";
import { Button } from "../components/ui";

// Delivery desk: the call queue for parcels at risk and the tracking health
// check. Moved here from the Orders page so Orders is only orders.
export default function DeliveryDeskPage() {
  const [orders, setOrders] = useState<Order[]>([]);
  const [attempts, setAttempts] = useState<DeliveryAttempt[]>([]);
  const [health, setHealth] = useState<TrackingHealth | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      // limit=1: the newest order plus every open one, which is all the
      // rescue queue reads.
      const [ordersRes, healthRes] = await Promise.all([
        fetch("/api/orders?limit=1", { cache: "no-store" }),
        fetch("/api/tracking/health", { cache: "no-store" }),
      ]);
      const data = await ordersRes.json();
      if (!ordersRes.ok) throw new Error(data.error || "Could not load delivery attempts");
      setOrders(data.orders ?? []);
      setAttempts(data.deliveryAttempts ?? []);
      setLoadError(null);
      const healthData = await healthRes.json();
      if (healthRes.ok) setHealth(healthData.health);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "Could not connect to the delivery service");
    } finally {
      setLoading(false);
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
          <h1 className="font-display text-2xl font-extrabold text-ink">Delivery desk</h1>
          <p className="font-display text-sm font-bold leading-snug text-ink-soft">
            Calls to make before the next courier attempt, and whether tracking is healthy
          </p>
        </div>
        <Link href="/orders" className="hidden sm:block">
          <Button tone="ghost">📦 Orders</Button>
        </Link>
      </header>
      <DeliveryRescuePanel
        attempts={attempts}
        orders={orders}
        loading={loading}
        loadError={loadError}
        onUpdated={refresh}
      />
      {health && <TrackingHealthPanel health={health} />}
    </main>
  );
}
