import { NextRequest, NextResponse } from "next/server";
import { undoScan } from "@/lib/parcel-scan";

// POST { order_id }: take back a scan made by mistake.
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as { order_id?: unknown };
  const orderId = typeof body.order_id === "string" ? body.order_id : "";
  if (!/^[0-9a-f-]{36}$/i.test(orderId)) return NextResponse.json({ error: "order_id is required" }, { status: 400 });
  try {
    const undone = await undoScan(orderId);
    if (!undone) return NextResponse.json({ error: "That parcel wasn't scanned" }, { status: 404 });
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("Undo scan failed", err);
    return NextResponse.json({ error: "Could not undo the scan. Try again." }, { status: 500 });
  }
}
