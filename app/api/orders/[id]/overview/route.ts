import { NextRequest, NextResponse } from "next/server";
import {
  getOrder,
  listCustomerAlerts,
  listDeliveryAttempts,
  listManifests,
  listTrackingEventsForOrders,
} from "@/lib/db";
import { getCustomerProfile } from "@/lib/crm-db";
import { ordersForCustomer } from "@/lib/customers";
import { phoneKey } from "@/lib/risk";

// Everything about one order on one screen: the order, its courier record and
// timeline, delivery attempts, and the customer's whole order history.
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ error: "Invalid order id" }, { status: 400 });
  try {
    const order = await getOrder(id);
    if (!order) return NextResponse.json({ error: "Order not found" }, { status: 404 });
    const key = phoneKey(order.phone_number);
    const history = key.length >= 9 ? await ordersForCustomer(key) : [order];
    const historyIds = history.map((entry) => entry.id);
    const [manifests, events, alerts, attempts, profile] = await Promise.all([
      listManifests(historyIds),
      listTrackingEventsForOrders([id]),
      listCustomerAlerts([id]),
      listDeliveryAttempts([id]),
      key.length >= 9 ? getCustomerProfile(key) : Promise.resolve(null),
    ]);
    const manifestByOrder = new Map(manifests.map((manifest) => [manifest.order_id, manifest]));
    return NextResponse.json({
      order,
      manifest: manifestByOrder.get(id) ?? null,
      events,
      alerts,
      attempts,
      customer: {
        phone_key: key,
        display_name: profile?.display_name || order.customer_name,
        notes: profile?.notes ?? "",
        tags: profile?.tags ?? [],
      },
      history: history.map((entry) => ({
        ...entry,
        tracking_id: manifestByOrder.get(entry.id)?.tracking_id ?? null,
        courier_branch: manifestByOrder.get(entry.id)?.courier_branch ?? null,
      })),
    });
  } catch (error) {
    console.error("Order overview load failed", error);
    return NextResponse.json({ error: "This order could not be loaded. Please try again." }, { status: 500 });
  }
}
