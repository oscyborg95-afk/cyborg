import { NextRequest, NextResponse } from "next/server";
import { cleanRemindOn, deleteOrderNote, updateOrderNote } from "@/lib/order-notes";

// PATCH { done?, body?, remind_on? }: tick a note off, edit it, or move its day.
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const input = (await req.json().catch(() => ({}))) as { done?: unknown; body?: unknown; remind_on?: unknown };
  try {
    const note = await updateOrderNote(id, {
      ...(typeof input.done === "boolean" ? { done: input.done } : {}),
      ...(typeof input.body === "string" && input.body.trim() ? { body: input.body } : {}),
      ...("remind_on" in input ? { remind_on: cleanRemindOn(input.remind_on) } : {}),
    });
    if (!note) return NextResponse.json({ error: "Note not found" }, { status: 404 });
    return NextResponse.json({ note });
  } catch (err) {
    const message = err instanceof Error ? err.message : "";
    if (message.startsWith("Reminder date")) return NextResponse.json({ error: message }, { status: 400 });
    console.error("Update order note failed", err);
    return NextResponse.json({ error: "Could not update the note. Try again." }, { status: 500 });
  }
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    if (!(await deleteOrderNote(id))) return NextResponse.json({ error: "Note not found" }, { status: 404 });
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("Delete order note failed", err);
    return NextResponse.json({ error: "Could not delete the note. Try again." }, { status: 500 });
  }
}
