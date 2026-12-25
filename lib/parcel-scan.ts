import { randomUUID } from "crypto";
import { listManifests, listOrders, queryDatabase, usingSupabase } from "./db.ts";
import { itemsSummary, parseItems } from "./items.ts";
import { listOpenNotes } from "./order-notes.ts";
import { CourierWaybillNotFoundError } from "./public-tracking.ts";
import {
  judgeScan,
  normalizeScanCode,
  type ScanJudgement,
  type ScanOrder,
  type ScanSibling,
} from "./parcel-scan-policy.ts";
import { markSchemaCurrent, schemaIsCurrent } from "./schema-once.ts";
import { isSelfDelivery } from "./self-delivery.ts";
import { requireTenantSession } from "./tenant-context.ts";
import type { Order } from "./types.ts";

// Packing-table scan: the phone reads the waybill barcode on a packed parcel,
// we check the order and stamp it "scanned & shipped" (orders.shipped_at).
// Every scan is logged in parcel_scans, so a double scan or a stray label
// shows up later too.

export interface ScanResult extends ScanJudgement {
  code: string;
  order: (ScanOrder & { invoice_printed_at: string | null }) | null;
  scanned_at: string;
}

export interface ScanBoardItem {
  id: string;
  order_no: string | null;
  customer_name: string;
  city: string;
  tracking_id: string;
  booked_at: string;
  invoice_printed_at: string | null;
}

export interface ScanLogItem {
  id: string;
  code: string;
  verdict: string;
  order_id: string | null;
  order_no: string | null;
  customer_name: string | null;
  created_at: string;
}

export interface ScanBoard {
  scanned_today: number;
  to_scan: ScanBoardItem[];
  recent: ScanLogItem[];
}

const g = globalThis as unknown as {
  __parcelScanReady?: Set<string>;
  __parcelShippedAt?: Map<string, string>;
  __parcelScanLog?: ScanLogItem[];
};
const memShipped: Map<string, string> = (g.__parcelShippedAt ??= new Map());
const memLog: ScanLogItem[] = (g.__parcelScanLog ??= []);
const schemaDb = { query: queryDatabase };

async function ensureParcelScanSchema(): Promise<void> {
  if (!usingSupabase) return;
  const tenantId = (await requireTenantSession()).tenantId;
  const ready = (g.__parcelScanReady ??= new Set());
  if (ready.has(tenantId)) return;
  if (await schemaIsCurrent(schemaDb, "parcel-scan", ensureParcelScanSchema)) {
    ready.add(tenantId);
    return;
  }
  await queryDatabase("alter table orders add column if not exists shipped_at timestamptz");
  await queryDatabase(
    "create index if not exists idx_orders_shipped on orders(shipped_at desc) where shipped_at is not null"
  );
  await queryDatabase(`create table if not exists parcel_scans (
    id         uuid primary key default gen_random_uuid(),
    code       varchar(80) not null,
    order_id   uuid references orders(id) on delete set null,
    verdict    varchar(20) not null,
    created_at timestamptz not null default now()
  )`);
  await queryDatabase("create index if not exists idx_parcel_scans_created on parcel_scans(created_at desc)");
  await markSchemaCurrent(schemaDb, "parcel-scan", ensureParcelScanSchema);
  ready.add(tenantId);
}

type OrderRow = Pick<
  Order,
  | "id" | "order_no" | "customer_name" | "phone_number" | "city" | "district" | "item_name" | "items"
  | "total_cod" | "payment_method" | "order_status" | "cancel_reason" | "archived_at" | "invoice_printed_at"
> & { shipped_at: string | null; tracking_id: string | null; courier_checkpoint: string | null; booked_at: string | null };

function toScanOrder(row: OrderRow): ScanOrder & { invoice_printed_at: string | null } {
  const items = parseItems(row.items);
  return {
    id: row.id,
    order_no: row.order_no ?? null,
    customer_name: row.customer_name,
    phone_number: row.phone_number,
    city: row.city,
    district: row.district,
    item_summary: items && items.length > 0 ? itemsSummary(items) : row.item_name,
    total_cod: Number(row.total_cod),
    payment_method: row.payment_method ?? null,
    order_status: row.order_status,
    cancel_reason: row.cancel_reason ?? null,
    archived_at: row.archived_at ?? null,
    shipped_at: row.shipped_at ?? null,
    tracking_id: row.tracking_id,
    courier_checkpoint: row.courier_checkpoint,
    booked_at: row.booked_at ?? null,
    invoice_printed_at: row.invoice_printed_at ?? null,
  };
}

const ORDER_SELECT = `select o.id, o.order_no, o.customer_name, o.phone_number, o.city, o.district, o.item_name,
    o.items, o.total_cod, o.payment_method, o.order_status, o.cancel_reason, o.archived_at,
    o.invoice_printed_at, o.shipped_at, m.tracking_id, m.last_checkpoint as courier_checkpoint,
    m.created_at as booked_at
  from orders o left join shipping_manifests m on m.order_id = o.id`;

const phoneKey = (phone: string) => phone.replace(/\D/g, "").slice(-9);

// The label's waybill first (indexed); an order number typed by hand second.
async function findOrder(code: string): Promise<OrderRow | null> {
  if (usingSupabase) {
    const byWaybill = await queryDatabase<OrderRow & Record<string, unknown>>(
      `${ORDER_SELECT} where m.tracking_id = $1 limit 1`,
      [code]
    );
    if (byWaybill.rows[0]) return byWaybill.rows[0];
    const byOrderNo = await queryDatabase<OrderRow & Record<string, unknown>>(
      `${ORDER_SELECT} where upper(o.order_no) = $1 limit 1`,
      [code]
    );
    return byOrderNo.rows[0] ?? null;
  }
  const manifests = await listManifests();
  const orders = new Map((await listOrders(true)).map((o) => [o.id, o]));
  const byWaybill = manifests.find((m) => m.tracking_id.toUpperCase() === code);
  const order = byWaybill
    ? orders.get(byWaybill.order_id)
    : [...orders.values()].find((o) => (o.order_no ?? "").toUpperCase() === code);
  if (!order) return null;
  const manifest = byWaybill ?? manifests.find((m) => m.order_id === order.id);
  return {
    ...order,
    shipped_at: memShipped.get(order.id) ?? null,
    tracking_id: manifest?.tracking_id ?? null,
    courier_checkpoint: manifest?.last_checkpoint ?? null,
    booked_at: manifest?.created_at ?? null,
  };
}

// A waybill swapped out by a rebook is only remembered in the timeline note
// written at the time ("… old waybill BH515713 was lost …").
async function findReplacement(code: string): Promise<{ order_no: string | null; tracking_id: string } | null> {
  if (!usingSupabase || !/^[A-Z0-9-]{4,40}$/.test(code)) return null;
  const { rows } = await queryDatabase<{ order_no: string | null; tracking_id: string }>(
    `select o.order_no, m.tracking_id
       from tracking_events e
       join orders o on o.id = e.order_id
       join shipping_manifests m on m.order_id = o.id
      where e.checkpoint like 'Re-booked with %' and position($1 in e.checkpoint) > 0
      order by e.created_at desc limit 1`,
    [`old waybill ${code} `]
  );
  return rows[0] ?? null;
}

// Other orders for the same phone number from the last 14 days: live ones
// (pending/booked) and ones that were delivered or returned.
async function findSiblings(order: OrderRow): Promise<ScanSibling[]> {
  const key = phoneKey(order.phone_number);
  if (key.length < 9) return [];
  if (usingSupabase) {
    const { rows } = await queryDatabase<ScanSibling & Record<string, unknown>>(
      `select o.order_no, m.tracking_id, o.order_status, o.total_cod, o.shipped_at, o.created_at
         from orders o left join shipping_manifests m on m.order_id = o.id
        where o.id <> $1 and o.archived_at is null
          and o.order_status in ('pending', 'booked', 'delivered', 'returned')
          and o.created_at > now() - interval '14 days'
          and right(regexp_replace(o.phone_number, '\\D', '', 'g'), 9) = $2
        order by o.created_at desc limit 5`,
      [order.id, key]
    );
    return rows.map((r) => ({ ...r, total_cod: Number(r.total_cod) }));
  }
  const manifests = await listManifests();
  const since = Date.now() - 14 * 86_400_000;
  return (await listOrders(false))
    .filter(
      (o) =>
        o.id !== order.id &&
        ["pending", "booked", "delivered", "returned"].includes(o.order_status) &&
        Date.parse(o.created_at) > since &&
        phoneKey(o.phone_number) === key
    )
    .slice(0, 5)
    .map((o) => ({
      order_no: o.order_no ?? null,
      tracking_id: manifests.find((m) => m.order_id === o.id)?.tracking_id ?? null,
      order_status: o.order_status,
      total_cod: Number(o.total_cod),
      shipped_at: memShipped.get(o.id) ?? null,
      created_at: o.created_at,
    }));
}

async function logScan(code: string, orderId: string | null, verdict: string, orderNo: string | null, name: string | null) {
  if (usingSupabase) {
    await queryDatabase("insert into parcel_scans (code, order_id, verdict) values ($1, $2, $3)", [
      code.slice(0, 80),
      orderId,
      verdict,
    ]);
    return;
  }
  memLog.unshift({
    id: randomUUID(),
    code,
    verdict,
    order_id: orderId,
    order_no: orderNo,
    customer_name: name,
    created_at: new Date().toISOString(),
  });
  memLog.length = Math.min(memLog.length, 200);
}

// Returns the stamp when this call set it, or null when the order was already
// stamped (or is no longer booked) — so two phones scanning the same parcel at
// once still give one "Shipped" and one "Already scanned".
async function stampShipped(orderId: string): Promise<string | null> {
  if (usingSupabase) {
    const { rows } = await queryDatabase<{ shipped_at: string }>(
      `update orders set shipped_at = now()
        where id = $1 and shipped_at is null and order_status = 'booked' and archived_at is null
        returning shipped_at`,
      [orderId]
    );
    return rows[0]?.shipped_at ?? null;
  }
  if (memShipped.has(orderId)) return null;
  const at = new Date().toISOString();
  memShipped.set(orderId, at);
  return at;
}

export async function scanParcel(raw: string): Promise<ScanResult> {
  const code = normalizeScanCode(raw);
  if (!code) throw new Error("Scan a label or type a waybill");
  if (code.length > 80) throw new Error("That code is too long to be a waybill");
  await ensureParcelScanSchema();

  for (let attempt = 0; attempt < 2; attempt++) {
    const row = await findOrder(code);
    const [replacement, siblings, notes] = row
      ? [null, await findSiblings(row), (await listOpenNotes([row.id])).get(row.id) ?? []]
      : [await findReplacement(code), [], []];
    const judgement = judgeScan({ code, order: row ? toScanOrder(row) : null, replacement, siblings, notes });
    const order = row ? toScanOrder(row) : null;

    if (judgement.mark && row) {
      const stamped = await stampShipped(row.id);
      if (!stamped) continue; // someone else stamped it a moment ago: judge again
      order!.shipped_at = stamped;
    }
    await logScan(code, row?.id ?? null, judgement.verdict, row?.order_no ?? null, row?.customer_name ?? null);
    return { ...judgement, code, order, scanned_at: new Date().toISOString() };
  }
  throw new Error("The order changed while scanning — scan it again");
}

// Take a scan back (wrong parcel scanned). The order goes back to "to scan".
export async function undoScan(orderId: string): Promise<boolean> {
  await ensureParcelScanSchema();
  if (usingSupabase) {
    const { rows } = await queryDatabase<{ order_no: string | null; customer_name: string }>(
      "update orders set shipped_at = null where id = $1 and shipped_at is not null returning order_no, customer_name",
      [orderId]
    );
    if (!rows[0]) return false;
    await logScan(rows[0].order_no ?? orderId, orderId, "undone", rows[0].order_no, rows[0].customer_name);
    return true;
  }
  if (!memShipped.delete(orderId)) return false;
  await logScan(orderId, orderId, "undone", null, null);
  return true;
}

export type CourierCheck =
  | { state: "found"; status: string | null }
  | { state: "missing"; unstamped: boolean }
  | { state: "unreachable" }
  | { state: "skipped" };

// Does the courier's own system know this parcel's waybill? On 2026-12-21
// Trans Express lost 34 bookings in a system change while our labels still
// printed fine, so a booked order alone doesn't prove the courier has it.
// A "not found" is asked twice before it counts, and then the scan's shipped
// stamp is taken back so the parcel shows up as still to deal with.
export async function checkParcelAtCourier(
  orderId: string,
  lookup: (waybill: string) => Promise<{ currentStatus: string | null }>,
  options: { retryDelayMs?: number } = {}
): Promise<CourierCheck> {
  const [manifest] = await listManifests([orderId]);
  if (!manifest || isSelfDelivery(manifest) || /\(mock\)/i.test(manifest.courier_name)) return { state: "skipped" };
  const delay = options.retryDelayMs ?? 1200;
  let notFound = 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    try {
      const live = await lookup(manifest.tracking_id);
      return { state: "found", status: live.currentStatus };
    } catch (err) {
      if (err instanceof CourierWaybillNotFoundError) notFound += 1;
    }
  }
  if (notFound < 2) return { state: "unreachable" };

  let unstamped = false;
  if (usingSupabase) {
    await ensureParcelScanSchema();
    const { rowCount } = await queryDatabase("update orders set shipped_at = null where id = $1 and shipped_at is not null", [
      orderId,
    ]);
    unstamped = rowCount > 0;
  } else {
    unstamped = memShipped.delete(orderId);
  }
  await logScan(manifest.tracking_id, orderId, "courier_missing", null, null);
  return { state: "missing", unstamped };
}

// Colombo midnight of today, as an instant.
function colomboMidnight(now = new Date()): Date {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Colombo" }).format(now);
  return new Date(`${day}T00:00:00+05:30`);
}

// What the scan screen shows: how many went out today, which booked parcels
// (booked in the last `days` days, courier hasn't picked up) are still not
// scanned, and today's scan log.
export async function getScanBoard(days = 3): Promise<ScanBoard> {
  await ensureParcelScanSchema();
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const midnight = colomboMidnight().toISOString();
  if (usingSupabase) {
    const [count, toScan, recent] = await Promise.all([
      queryDatabase<{ n: string }>("select count(*) as n from orders where shipped_at >= $1", [midnight]),
      queryDatabase<ScanBoardItem & Record<string, unknown>>(
        `select o.id, o.order_no, o.customer_name, o.city, m.tracking_id, m.created_at as booked_at, o.invoice_printed_at
           from orders o join shipping_manifests m on m.order_id = o.id
          where o.order_status = 'booked' and o.shipped_at is null and o.archived_at is null
            and m.last_checkpoint = 'booked' and m.created_at >= $1
          order by m.created_at asc limit 400`,
        [since]
      ),
      queryDatabase<ScanLogItem & Record<string, unknown>>(
        `select s.id, s.code, s.verdict, s.order_id, o.order_no, o.customer_name, s.created_at
           from parcel_scans s left join orders o on o.id = s.order_id
          where s.created_at >= $1 order by s.created_at desc limit 40`,
        [midnight]
      ),
    ]);
    return { scanned_today: Number(count.rows[0]?.n ?? 0), to_scan: toScan.rows, recent: recent.rows };
  }
  const manifests = new Map((await listManifests()).map((m) => [m.order_id, m]));
  const orders = await listOrders(false);
  return {
    scanned_today: [...memShipped.values()].filter((at) => at >= midnight).length,
    to_scan: orders
      .filter((o) => {
        const m = manifests.get(o.id);
        return o.order_status === "booked" && !memShipped.has(o.id) && m && m.last_checkpoint === "booked" && m.created_at >= since;
      })
      .map((o) => {
        const m = manifests.get(o.id)!;
        return {
          id: o.id,
          order_no: o.order_no ?? null,
          customer_name: o.customer_name,
          city: o.city,
          tracking_id: m.tracking_id,
          booked_at: m.created_at,
          invoice_printed_at: o.invoice_printed_at ?? null,
        };
      })
      .sort((a, b) => a.booked_at.localeCompare(b.booked_at)),
    recent: memLog.filter((l) => l.created_at >= midnight).slice(0, 40),
  };
}
