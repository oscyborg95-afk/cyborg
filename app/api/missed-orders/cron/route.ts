import { NextRequest, NextResponse } from "next/server";
import { scanMissedOrders } from "@/lib/missed-orders";
import { withTenant } from "@/lib/tenant-context";
import { listActiveTenants } from "@/lib/tenants";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// The evening scans (vercel.json, about 18:00 and 22:00 Colombo; the late one
// mostly catches up on second looks). Authenticated like the
// other cron routes; proxy.ts lets it through without a login.
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const started = Date.now();
  const results = [];
  try {
    for (const tenant of await listActiveTenants()) {
      try {
        const session = { tenantId: tenant.id, userId: "missed-orders-cron", role: "member" as const, expiresAt: started + 300_000 };
        results.push({ tenantId: tenant.id, ...(await withTenant(session, () => scanMissedOrders(55_000 - (Date.now() - started)))) });
      } catch (error) {
        console.error("[missed-orders] tenant scan failed", error);
        results.push({ tenantId: tenant.id, error: error instanceof Error ? error.message : "Scan failed" });
      }
    }
    return NextResponse.json({ ok: true, tenants: results });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Cron failed" }, { status: 500 });
  }
}
