import { NextRequest, NextResponse } from "next/server";
import { OrderBookingConflictError, bookSelfDelivery } from "@/lib/db";

// "Deliver myself": gives a pending order our own waybill so its label can be
// printed. The courier is never contacted.
export async function POST(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const result = await bookSelfDelivery(id);
    return NextResponse.json({ manifest: result.manifest, reused: result.reused });
  } catch (err) {
    if (err instanceof OrderBookingConflictError) {
      return NextResponse.json({ error: err.message }, { status: 409 });
    }
    if (err instanceof Error && err.message === "Order not found") {
      return NextResponse.json({ error: err.message }, { status: 404 });
    }
    console.error("Self-delivery failed", err);
    return NextResponse.json({ error: "The order could not be set to own delivery. Please try again." }, { status: 500 });
  }
}
