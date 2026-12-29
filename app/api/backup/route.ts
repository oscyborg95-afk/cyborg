import { NextRequest, NextResponse } from "next/server";
import { BackupError, getBackupOverview, readBackupPage } from "@/lib/backup";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// GET /api/backup                     what a backup holds, and the nightly status
// GET /api/backup?table=x[&after=key] one page of a table, for the download
export async function GET(req: NextRequest) {
  const table = req.nextUrl.searchParams.get("table");
  const headers = { "Cache-Control": "no-store" };
  try {
    if (table === null) return NextResponse.json(await getBackupOverview(), { headers });
    return NextResponse.json(await readBackupPage(table, req.nextUrl.searchParams.get("after")), { headers });
  } catch (err) {
    if (err instanceof BackupError) return NextResponse.json({ error: err.message }, { status: err.status });
    console.error("[backup] read failed", err);
    return NextResponse.json({ error: "The backup could not be read from the database." }, { status: 500 });
  }
}
