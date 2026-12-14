import { NextRequest, NextResponse } from "next/server";
import { findChatIds } from "@/lib/chat-lookup";
import { listBankTransferOrders, setBankPaymentStatus } from "@/lib/db";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Every bank-transfer order with its waybill and the WhatsApp chat to check.
export async function GET() {
  try {
    const orders = await listBankTransferOrders();
    // The list is still useful without chat links (WhatsApp never linked).
    const chats = await findChatIds(orders.flatMap((o) => [o.phone_number, o.phone_2 ?? ""])).catch((err) => {
      console.error("Bank transfer chat lookup failed", err);
      return new Map<string, string>();
    });
    return NextResponse.json({
      orders: orders.map((o) => ({
        ...o,
        chat_id: chats.get(o.phone_number) ?? chats.get(o.phone_2 ?? "") ?? null,
      })),
    });
  } catch (err) {
    console.error("Bank transfers load failed", err);
    return NextResponse.json({ error: "Bank transfers could not be loaded. Please try again." }, { status: 500 });
  }
}

// Body: { id, status: "paid" | "unpaid" | null } — null puts it back to check.
export async function PATCH(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as { id?: unknown; status?: unknown };
  const { id, status } = body;
  if (typeof id !== "string" || !UUID.test(id)) {
    return NextResponse.json({ error: "A valid order id is required" }, { status: 400 });
  }
  if (status !== "paid" && status !== "unpaid" && status !== null) {
    return NextResponse.json({ error: "status must be paid, unpaid or null" }, { status: 400 });
  }
  try {
    const updated = await setBankPaymentStatus(id, status);
    if (!updated) return NextResponse.json({ error: "Bank transfer order not found" }, { status: 404 });
    return NextResponse.json({ ok: true, updated });
  } catch (err) {
    console.error("Saving a bank payment status failed", err);
    return NextResponse.json({ error: "Could not save that. Please try again." }, { status: 500 });
  }
}
