import { NextRequest, NextResponse } from "next/server";
import { getScanBoard, scanParcel } from "@/lib/parcel-scan";

// GET: the scan screen's board (scanned today, still to scan, today's log).
export async function GET(req: NextRequest) {
  const days = Math.min(30, Math.max(1, Number(req.nextUrl.searchParams.get("days")) || 3));
  try {
    return NextResponse.json(await getScanBoard(days));
  } catch (err) {
    console.error("Scan board failed", err);
    return NextResponse.json({ error: "Could not load the scan list. Try again." }, { status: 500 });
  }
}

// POST { code }: one scanned label. Marks the order shipped when it may go out.
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as { code?: unknown };
  const code = typeof body.code === "string" ? body.code : "";
  try {
    return NextResponse.json(await scanParcel(code));
  } catch (err) {
    const message = err instanceof Error ? err.message : "Scan failed";
    if (/^(Scan a label|That code is too long|The order changed)/.test(message)) {
      return NextResponse.json({ error: message }, { status: 400 });
    }
    console.error("Parcel scan failed", err);
    return NextResponse.json({ error: "The scan didn't save. Scan it again." }, { status: 500 });
  }
}
