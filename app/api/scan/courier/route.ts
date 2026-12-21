import { NextRequest, NextResponse } from "next/server";
import { getCourierLiveTracking, isCourierConfigured } from "@/lib/couriers";
import { checkParcelAtCourier } from "@/lib/parcel-scan";

export const maxDuration = 30;

// POST { order_id }: after a scan, ask Trans Express whether it has this
// parcel's waybill. "missing" also takes the scan's shipped stamp back.
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as { order_id?: unknown };
  const orderId = typeof body.order_id === "string" ? body.order_id : "";
  if (!/^[0-9a-f-]{36}$/i.test(orderId)) return NextResponse.json({ error: "order_id is required" }, { status: 400 });
  if (!isCourierConfigured()) return NextResponse.json({ state: "skipped" });
  try {
    const check = await checkParcelAtCourier(orderId, (waybill) => getCourierLiveTracking(waybill, { timeoutMs: 8_000 }));
    return NextResponse.json(check);
  } catch (err) {
    console.error("Courier check after scan failed", err);
    return NextResponse.json({ state: "unreachable" });
  }
}
