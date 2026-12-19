import { NextRequest, NextResponse } from "next/server";
import { clearMissedOrder, countAgreedMissedOrders, listMissedOrders, scanMissedOrders } from "@/lib/missed-orders";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: NextRequest) {
  try {
    if (req.nextUrl.searchParams.get("summary") === "1") {
      return NextResponse.json({ agreedCount: await countAgreedMissedOrders() });
    }
    return NextResponse.json(await listMissedOrders());
  } catch (err) {
    console.error("Missed orders load failed", err);
    return NextResponse.json({ error: "Missed orders could not be loaded. Please try again." }, { status: 500 });
  }
}

// Reads one time-boxed chunk of chats. The page calls it again while any remain.
export async function POST() {
  try {
    return NextResponse.json(await scanMissedOrders(55_000));
  } catch (err) {
    console.error("Missed order scan failed", err);
    return NextResponse.json({ error: "The scan stopped. Please try again." }, { status: 500 });
  }
}

// Body: { customer_key, undo? } — take someone off the list, or put them back.
export async function PATCH(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as { customer_key?: unknown; undo?: unknown };
  if (typeof body.customer_key !== "string" || !body.customer_key || body.customer_key.length > 80) {
    return NextResponse.json({ error: "A customer is required" }, { status: 400 });
  }
  try {
    if (!(await clearMissedOrder(body.customer_key, body.undo === true))) {
      return NextResponse.json({ error: "That customer is no longer on the list" }, { status: 404 });
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("Missed order update failed", err);
    return NextResponse.json({ error: "Could not save that. Please try again." }, { status: 500 });
  }
}
