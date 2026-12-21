// Rules for the packing-table barcode scan: given what a scanned label points
// at, decide whether the parcel may go out and what the packer must be told.
// Pure, so the decisions are testable without a database or a camera.

export type ScanVerdict = "shipped" | "already_scanned" | "do_not_ship" | "unknown";
export type ScanTone = "ok" | "warn" | "stop";

export interface ScanOrder {
  id: string;
  order_no: string | null;
  customer_name: string;
  phone_number: string;
  city: string;
  district: string;
  item_summary: string;
  total_cod: number;
  payment_method: string | null;
  order_status: string;
  cancel_reason: string | null;
  archived_at: string | null;
  shipped_at: string | null;
  tracking_id: string | null;
  courier_checkpoint: string | null;
  booked_at: string | null; // when the courier booking was made
}

// Another recent order for the same phone number: a live one may be a
// duplicate parcel; a delivered or returned one may mean this is a repeat.
export interface ScanSibling {
  order_no: string | null;
  tracking_id: string | null;
  order_status: string;
  total_cod: number;
  shipped_at: string | null;
  created_at: string;
}

// A parcel packed this long after booking may no longer be wanted.
export const STALE_BOOKING_DAYS = 3;

export interface ScanNote {
  body: string;
  remind_on: string | null; // YYYY-MM-DD (Colombo calendar day)
}

export interface ScanJudgement {
  verdict: ScanVerdict;
  tone: ScanTone;
  headline: string;
  detail: string;
  warnings: string[];
  // true = stamp the order as scanned & shipped.
  mark: boolean;
}

// Scanner guns and phone cameras hand over the same label in slightly
// different shapes: stray spaces, lower case, or an AIM symbology prefix
// such as "]C0" in front of a Code-128 value.
export function normalizeScanCode(raw: string): string {
  let code = String(raw ?? "").trim();
  if (/^\][A-Za-z]\d/.test(code)) code = code.slice(3);
  return code.replace(/\s+/g, "").toUpperCase();
}

const TIME = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Colombo",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

export function scanTime(iso: string): string {
  return TIME.format(new Date(iso));
}

const DAY = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" });

export function noteDay(day: string): string {
  return DAY.format(new Date(`${day}T00:00:00Z`));
}

function rs(n: number): string {
  return `Rs. ${Number(n || 0).toLocaleString("en-LK")}`;
}

const DATE_ONLY = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Colombo", day: "numeric", month: "short" });

function siblingLine(s: ScanSibling): string {
  const ref = s.order_no || "an earlier order";
  if (s.order_status === "delivered") {
    return `Same customer already received ${ref} (ordered ${DATE_ONLY.format(new Date(s.created_at))}). Is this a new order or a duplicate?`;
  }
  if (s.order_status === "returned") {
    return `Same customer sent back ${ref} (ordered ${DATE_ONLY.format(new Date(s.created_at))}). Check before sending again.`;
  }
  const parts = [s.order_no || "an order", s.tracking_id ? `waybill ${s.tracking_id}` : "not booked yet"];
  const paid = s.total_cod > 0 ? `COD ${rs(s.total_cod)}` : "Rs. 0 to collect";
  const state = s.shipped_at ? `already scanned ${scanTime(s.shipped_at)}` : s.order_status;
  return `Same customer has another parcel: ${parts.join(", ")} (${paid}, ${state}). Check it isn't a duplicate.`;
}

function noteLine(n: ScanNote): string {
  return n.remind_on ? `📝 ${noteDay(n.remind_on)}: ${n.body}` : `📝 ${n.body}`;
}

export function judgeScan(input: {
  code: string;
  order: ScanOrder | null;
  // When the code is a waybill that was replaced (rebooked), the order's
  // current waybill. Only looked up when `order` is null.
  replacement?: { order_no: string | null; tracking_id: string } | null;
  siblings?: ScanSibling[];
  notes?: ScanNote[];
  now?: Date;
}): ScanJudgement {
  const { code, order } = input;
  const notes = (input.notes ?? []).map(noteLine);

  if (!order) {
    if (input.replacement) {
      return {
        verdict: "do_not_ship",
        tone: "stop",
        headline: "Old label — don't ship",
        detail:
          `${code} was replaced. ${input.replacement.order_no || "This order"} now ships as ` +
          `${input.replacement.tracking_id}. Print the new label and scan that one.`,
        warnings: [],
        mark: false,
      };
    }
    return {
      verdict: "unknown",
      tone: "stop",
      headline: "Not in the system",
      detail: `No order has waybill or order number ${code}. Don't ship it until you've checked.`,
      warnings: [],
      mark: false,
    };
  }

  const ref = order.order_no || "This order";
  const stop = (headline: string, detail: string): ScanJudgement => ({
    verdict: "do_not_ship",
    tone: "stop",
    headline,
    detail,
    warnings: notes,
    mark: false,
  });

  if (order.order_status === "cancelled") {
    return stop(
      "Cancelled — don't ship",
      `${ref} was cancelled${order.cancel_reason ? `: ${order.cancel_reason}` : ""}. Take this parcel out.`
    );
  }
  if (order.archived_at) {
    return stop("Archived order — don't ship", `${ref} was archived. Check it before it goes out.`);
  }
  if (order.order_status === "delivered" || order.order_status === "returned") {
    return stop(
      `Already ${order.order_status} — don't ship`,
      `${ref} is marked ${order.order_status}. This label must be an old one.`
    );
  }
  if (order.order_status !== "booked" || !order.tracking_id) {
    return stop("Not booked yet — don't ship", `${ref} has no courier booking. Book it first.`);
  }

  if (order.tracking_id.toUpperCase() !== code && order.order_no?.toUpperCase() === code) {
    // Typed the order number instead of scanning the label: fine, but say
    // which waybill the parcel must carry.
    notes.unshift(`Make sure the label on the parcel says ${order.tracking_id}.`);
  }

  const warnings = [...notes];
  if (order.booked_at && !order.shipped_at) {
    const days = Math.floor(((input.now ?? new Date()).getTime() - Date.parse(order.booked_at)) / 86_400_000);
    if (days >= STALE_BOOKING_DAYS) {
      warnings.push(
        `Booked ${days} days ago (${DATE_ONLY.format(new Date(order.booked_at))}). Check the customer still wants it before it goes.`
      );
    }
  }
  if (order.courier_checkpoint && order.courier_checkpoint !== "booked") {
    warnings.push(`Courier already shows: ${order.courier_checkpoint.split("\n")[0]}`);
  }
  for (const s of input.siblings ?? []) warnings.push(siblingLine(s));

  if (order.shipped_at) {
    return {
      verdict: "already_scanned",
      tone: "warn",
      headline: "Already scanned",
      detail: `${ref} was scanned at ${scanTime(order.shipped_at)}. Is this a second label for the same parcel?`,
      warnings,
      mark: false,
    };
  }

  return {
    verdict: "shipped",
    tone: warnings.length > 0 ? "warn" : "ok",
    headline: warnings.length > 0 ? "Shipped — read the notes" : "Shipped",
    detail: `${ref} · ${order.customer_name} · ${order.city || order.district}`,
    warnings,
    mark: true,
  };
}
