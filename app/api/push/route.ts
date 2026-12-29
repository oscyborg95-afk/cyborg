import { NextRequest, NextResponse } from "next/server";
import { pushPublicKey, readPushDevice, removePushDevice, savePushDevice, sendPush } from "@/lib/push";

// Turning phone alerts on and off for the device that asks.

export async function GET() {
  try {
    return NextResponse.json({ publicKey: await pushPublicKey() });
  } catch (err) {
    console.error("Push key failed", err);
    return NextResponse.json({ error: "Could not set up alerts. Try again." }, { status: 500 });
  }
}

// POST { subscription, test? }: save this device; with test, ring it once.
export async function POST(req: NextRequest) {
  const input = (await req.json().catch(() => null)) as { subscription?: unknown; test?: unknown } | null;
  const device = readPushDevice(input?.subscription);
  if (!device) return NextResponse.json({ error: "This browser's alerts aren't supported." }, { status: 400 });
  try {
    await savePushDevice(device);
    if (input?.test !== true) return NextResponse.json({ ok: true });
    const result = await sendPush(
      { title: "🐸 Alerts are on", body: "You'll hear from me at 9:15 when there are branches to call.", url: "/branch-calls", tag: "branch-calls-test" },
      device.endpoint
    );
    if (result.sent === 0) return NextResponse.json({ error: "The test alert didn't go through. Turn alerts off and on again." }, { status: 502 });
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("Save push device failed", err);
    return NextResponse.json({ error: "Could not turn on alerts. Try again." }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  const input = (await req.json().catch(() => null)) as { endpoint?: unknown } | null;
  if (typeof input?.endpoint !== "string") return NextResponse.json({ error: "Nothing to turn off." }, { status: 400 });
  try {
    await removePushDevice(input.endpoint);
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("Remove push device failed", err);
    return NextResponse.json({ error: "Could not turn off alerts. Try again." }, { status: 500 });
  }
}
