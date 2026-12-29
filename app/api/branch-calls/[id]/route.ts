import { NextRequest, NextResponse } from "next/server";
import { applyBranchCallAction, BranchCallError, type BranchCallAction } from "@/lib/branch-calls";
import { colomboClock } from "@/lib/branch-calls-policy";

const SIMPLE = ["coming_today", "called", "remove", "no_answer", "tomorrow", "reopen"] as const;

function readAction(input: { action?: unknown; day?: unknown }): BranchCallAction | null {
  if (input.action === "another_day") {
    const day = typeof input.day === "string" ? input.day : "";
    const real = /^\d{4}-\d{2}-\d{2}$/.test(day) && new Date(`${day}T00:00:00Z`).toJSON()?.startsWith(day);
    return real && day >= colomboClock(Date.now()).day ? { action: "another_day", day } : null;
  }
  const action = SIMPLE.find((a) => a === input.action);
  return action ? { action } : null;
}

// PATCH { action, day? }: what the branch said.
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const action = readAction((await req.json().catch(() => null)) ?? {});
  if (!action || !/^[0-9a-f-]{36}$/i.test(id)) {
    return NextResponse.json({ error: "Pick what the branch said, with a day from today on." }, { status: 400 });
  }
  try {
    const call = await applyBranchCallAction(id, action);
    if (!call) return NextResponse.json({ error: "This call is no longer on the list." }, { status: 404 });
    return NextResponse.json({ call });
  } catch (err) {
    if (err instanceof BranchCallError) return NextResponse.json({ error: err.message }, { status: 409 });
    console.error("Update branch call failed", err);
    return NextResponse.json({ error: "Could not save that. Try again." }, { status: 500 });
  }
}
