import { NextRequest, NextResponse } from "next/server";
import { addBranchCalls, BranchCallError, callsDue, listDoneBranchCalls, listOpenBranchCalls } from "@/lib/branch-calls";
import { colomboClock } from "@/lib/branch-calls-policy";
import { findChatIds } from "@/lib/chat-lookup";

// ?view=count is for the inbox banner: just how many calls are due now.
export async function GET(req: NextRequest) {
  const now = Date.now();
  try {
    const open = await listOpenBranchCalls(now);
    const due = callsDue(open, now).length;
    if (req.nextUrl.searchParams.get("view") === "count") return NextResponse.json({ due });
    const done = await listDoneBranchCalls(now);
    // Calls added from an order only know the number; the customer may be
    // writing from a privacy-ID chat, and that is where the update should go.
    const chats = await findChatIds([...open, ...done].map((c) => c.phone_number)).catch(() => new Map<string, string>());
    const withChat = <T extends { phone_number: string; chat_id: string }>(c: T): T => ({
      ...c,
      chat_id: chats.get(c.phone_number) ?? c.chat_id,
    });
    return NextResponse.json({ today: colomboClock(now).day, now, due, open: open.map(withChat), done: done.map(withChat) });
  } catch (err) {
    console.error("List branch calls failed", err);
    return NextResponse.json({ error: "Could not load the branch calls." }, { status: 500 });
  }
}

// POST { chat_id } or { order_id }: "I'll call the branch in the morning".
export async function POST(req: NextRequest) {
  const input = (await req.json().catch(() => ({}))) as { chat_id?: unknown; order_id?: unknown };
  const chatId = typeof input.chat_id === "string" ? input.chat_id.slice(0, 80) : "";
  const orderId = typeof input.order_id === "string" ? input.order_id : "";
  try {
    const calls = await addBranchCalls({ chatId, orderId, source: "button" });
    return NextResponse.json({ calls });
  } catch (err) {
    if (err instanceof BranchCallError) return NextResponse.json({ error: err.message }, { status: 400 });
    console.error("Add branch call failed", err);
    return NextResponse.json({ error: "Could not add the call. Try again." }, { status: 500 });
  }
}
