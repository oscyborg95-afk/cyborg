import { NextRequest, NextResponse } from "next/server";
import { ordersForCustomer } from "@/lib/customers";
import { operatorDataError } from "@/lib/operator-error";
import { pickReorderSource, reorderDetails } from "@/lib/reorder";
import { phoneKey } from "@/lib/risk";

// Delivery details from the customer's latest usable order, for a repeat
// order. Reads only this customer's orders — the inbox's order list stops at
// the newest 200, so older customers would otherwise be missed.
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ phoneKey: string }> }
) {
  const { phoneKey: value } = await params;
  const key = phoneKey(value);
  if (key.length < 9) {
    return NextResponse.json({ error: "A valid phone number is required" }, { status: 400 });
  }
  try {
    const source = pickReorderSource(await ordersForCustomer(key));
    return NextResponse.json({ details: source ? reorderDetails(source) : null });
  } catch (error) {
    console.error("Last order load failed", error);
    return NextResponse.json({ error: operatorDataError("customer") }, { status: 500 });
  }
}
