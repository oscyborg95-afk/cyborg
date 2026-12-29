import { NextRequest, NextResponse } from "next/server";
import { BackupError, findMissing, restoreRows } from "@/lib/backup";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// { mode: "check", tenant_id, table, keys }   which records are missing now
// { mode: "apply", tenant_id, table, rows }   add those back, never overwriting
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  try {
    if (body?.mode === "check") return NextResponse.json({ missing: await findMissing(body) });
    if (body?.mode === "apply") return NextResponse.json(await restoreRows(body));
    return NextResponse.json({ error: "mode must be check or apply" }, { status: 400 });
  } catch (err) {
    if (err instanceof BackupError) return NextResponse.json({ error: err.message }, { status: err.status });
    console.error("[backup] restore failed", err);
    return NextResponse.json({ error: "The database refused the restore. Nothing in this step was changed." }, { status: 500 });
  }
}
