import { NextRequest, NextResponse } from "next/server";
import { searchOrders } from "@/lib/db";

// Global search: waybill, order number, customer name or phone, across every
// order ever placed. Powers the search box in the header and on Orders.
export async function GET(req: NextRequest) {
  const q = (req.nextUrl.searchParams.get("q") ?? "").slice(0, 80);
  try {
    const hits = await searchOrders(q);
    return NextResponse.json({
      results: hits.map(({ order, tracking_id, courier_branch }) => ({
        id: order.id,
        order_no: order.order_no ?? null,
        customer_name: order.customer_name,
        phone_number: order.phone_number,
        phone_2: order.phone_2 ?? "",
        city: order.city || order.district || "",
        order_status: order.order_status,
        total_cod: Number(order.total_cod || 0),
        item_name: order.item_name ?? "",
        created_at: order.created_at,
        archived: Boolean(order.archived_at),
        tracking_id,
        courier_branch,
      })),
    });
  } catch (error) {
    console.error("Search failed", error);
    return NextResponse.json({ error: "Search is unavailable right now. Please try again." }, { status: 500 });
  }
}
