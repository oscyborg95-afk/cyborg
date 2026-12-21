import { NextRequest, NextResponse } from "next/server";
import { addOrderNote, cleanRemindOn, listOrderNotes } from "@/lib/order-notes";

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    return NextResponse.json({ notes: await listOrderNotes(id) });
  } catch (err) {
    console.error("List order notes failed", err);
    return NextResponse.json({ error: "Could not load the notes." }, { status: 500 });
  }
}

// POST { body, remind_on? }: add a note, optionally with a reminder day.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const input = (await req.json().catch(() => ({}))) as { body?: unknown; remind_on?: unknown };
  try {
    const remindOn = cleanRemindOn(input.remind_on);
    const note = await addOrderNote(id, typeof input.body === "string" ? input.body : "", remindOn);
    return NextResponse.json({ note });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not save the note";
    if (message === "Order not found") return NextResponse.json({ error: message }, { status: 404 });
    if (/^(Write the note|Reminder date)/.test(message)) return NextResponse.json({ error: message }, { status: 400 });
    console.error("Add order note failed", err);
    return NextResponse.json({ error: "Could not save the note. Try again." }, { status: 500 });
  }
}
