import { NextResponse } from "next/server";
import { getSettings } from "@/lib/db";
import { loadMetrics } from "@/lib/metrics-snapshot";
import { requireTenantSession } from "@/lib/tenant-context";

export async function GET() {
  try {
    await requireTenantSession();
    const settings = await getSettings();
    return NextResponse.json({ metrics: await loadMetrics(settings), settings });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to compute metrics";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
