import { NextRequest, NextResponse } from "next/server";
import { listInvoiceBatch } from "@/lib/db";
import { MAX_PICKED_INVOICES, parsePickedIds } from "@/lib/order-list";
import { DUP_WINDOW_HOURS } from "@/lib/risk";

// One invoice batch: the dispatched orders the printer shows, their tracking
// IDs, and the handful of neighbouring orders needed to flag duplicates. The
// printer used to load /api/orders — 200 orders plus every timeline, alert and
// delivery attempt — just to print one day.
//
// `from` / `to` are ISO instants (the browser sends its own local midnights, so
// "a day" matches the operator's calendar). Omit both for the latest batch.
// `?unprinted=1` instead returns every booked order not printed yet, any day;
// `?printed=1` the print history — printed invoices plus batches sent to the
// printer but never confirmed, latest print first.
export async function GET(req: NextRequest) {
  const from = req.nextUrl.searchParams.get("from");
  const to = req.nextUrl.searchParams.get("to");
  const unprinted = req.nextUrl.searchParams.get("unprinted") === "1";
  const printed = req.nextUrl.searchParams.get("printed") === "1";
  const valid = (v: string | null) => v === null || !Number.isNaN(Date.parse(v));
  if (!valid(from) || !valid(to) || Boolean(from) !== Boolean(to)) {
    return NextResponse.json({ error: "from and to must both be ISO dates" }, { status: 400 });
  }
  if (from && to && from >= to) {
    return NextResponse.json({ error: "from must be before to" }, { status: 400 });
  }
  try {
    const batch = await listInvoiceBatch({ from, to, unprinted, printed, windowHours: DUP_WINDOW_HOURS });
    return NextResponse.json(batch);
  } catch (err) {
    console.error("Invoice batch load failed", err);
    return NextResponse.json(
      { error: "Invoices could not be loaded. Please try again." },
      { status: 500 }
    );
  }
}

// The same batch for a hand-picked set of orders (ticked on the Orders page).
// Body: { ids: string[] }. A read, but POST because a few hundred ids do not fit
// safely in a URL.
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as { ids?: unknown } | null;
  const ids = parsePickedIds(body?.ids);
  if (!ids) {
    return NextResponse.json(
      { error: `Send between 1 and ${MAX_PICKED_INVOICES} order ids` },
      { status: 400 }
    );
  }
  try {
    const batch = await listInvoiceBatch({
      from: null,
      to: null,
      ids,
      limit: MAX_PICKED_INVOICES,
      windowHours: DUP_WINDOW_HOURS,
    });
    return NextResponse.json(batch);
  } catch (err) {
    console.error("Picked invoice load failed", err);
    return NextResponse.json(
      { error: "Invoices could not be loaded. Please try again." },
      { status: 500 }
    );
  }
}
