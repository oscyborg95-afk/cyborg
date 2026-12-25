import { NextRequest, NextResponse } from "next/server";
import { listManifests, updateManifestBranch } from "@/lib/db";
import { getCourierLiveTracking } from "@/lib/couriers";
import { CourierWaybillNotFoundError } from "@/lib/public-tracking";
import { isSelfDelivery } from "@/lib/self-delivery";

// Ask the courier, right now, where this parcel is: the branch holding it and
// the full tracking history. Saves the branch so lists show it from then on.
// This replaces looking the waybill up on the courier's website by hand.
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ error: "Invalid order id" }, { status: 400 });
  try {
    const [manifest] = await listManifests([id]);
    if (!manifest) return NextResponse.json({ error: "This order has no waybill yet." }, { status: 404 });
    if (isSelfDelivery(manifest)) {
      return NextResponse.json({ error: "You are delivering this order yourself, so the courier has no tracking for it." }, { status: 409 });
    }
    const live = await getCourierLiveTracking(manifest.tracking_id);
    if (live.branch && live.branch !== manifest.courier_branch) {
      await updateManifestBranch(manifest.id, live.branch).catch((error) =>
        console.error(`Branch update failed for ${manifest.tracking_id}`, error)
      );
    }
    return NextResponse.json({ tracking_id: manifest.tracking_id, ...live });
  } catch (error) {
    console.error("Live courier lookup failed", error);
    if (error instanceof CourierWaybillNotFoundError) {
      return NextResponse.json(
        { error: "Trans Express's tracking doesn't have this waybill yet. Try again later, or ask Trans Express." },
        { status: 404 }
      );
    }
    return NextResponse.json(
      { error: "The courier's tracking service did not answer. Try again in a moment." },
      { status: 502 }
    );
  }
}
