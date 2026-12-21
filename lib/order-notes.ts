import { randomUUID } from "crypto";
import { getOrder, listOrders, queryDatabase, usingSupabase } from "./db.ts";
import { markSchemaCurrent, schemaIsCurrent } from "./schema-once.ts";
import { requireTenantSession } from "./tenant-context.ts";

// Notes on an order ("deliver on the 24th", "call before sending"), each with
// an optional reminder day. Open notes show on the order, on the parcel scan
// and, once their day comes, in the reminders list.

export interface OrderNote {
  id: string;
  order_id: string;
  body: string;
  remind_on: string | null; // YYYY-MM-DD, Colombo calendar day
  done_at: string | null;
  created_at: string;
}

export interface ReminderItem extends OrderNote {
  order_no: string | null;
  customer_name: string;
  phone_number: string;
  city: string;
  order_status: string;
}

const g = globalThis as unknown as {
  __orderNotesReady?: Set<string>;
  __orderNotes?: Map<string, OrderNote>;
};
const memNotes: Map<string, OrderNote> = (g.__orderNotes ??= new Map());
const schemaDb = { query: queryDatabase };

export const MAX_NOTE_LENGTH = 500;

async function ensureOrderNotesSchema(): Promise<void> {
  if (!usingSupabase) return;
  const tenantId = (await requireTenantSession()).tenantId;
  const ready = (g.__orderNotesReady ??= new Set());
  if (ready.has(tenantId)) return;
  if (await schemaIsCurrent(schemaDb, "order-notes", ensureOrderNotesSchema)) {
    ready.add(tenantId);
    return;
  }
  await queryDatabase(`create table if not exists order_notes (
    id         uuid primary key default gen_random_uuid(),
    order_id   uuid not null references orders(id) on delete cascade,
    body       text not null,
    remind_on  date,
    done_at    timestamptz,
    created_at timestamptz not null default now()
  )`);
  await queryDatabase("create index if not exists idx_order_notes_order on order_notes(order_id)");
  await queryDatabase(
    "create index if not exists idx_order_notes_open_remind on order_notes(remind_on) where done_at is null and remind_on is not null"
  );
  await markSchemaCurrent(schemaDb, "order-notes", ensureOrderNotesSchema);
  ready.add(tenantId);
}

// Today's calendar day in Colombo as YYYY-MM-DD.
export function colomboToday(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Colombo" }).format(now);
}

export function cleanRemindOn(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const day = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`))) {
    throw new Error("Reminder date must look like 2026-12-24");
  }
  return day;
}

const NOTE_COLUMNS = "id, order_id, body, to_char(remind_on, 'YYYY-MM-DD') as remind_on, done_at, created_at";

// Open notes for these orders, reminder day first, then oldest first.
export async function listOpenNotes(orderIds: string[]): Promise<Map<string, OrderNote[]>> {
  const out = new Map<string, OrderNote[]>();
  if (orderIds.length === 0) return out;
  let notes: OrderNote[];
  if (usingSupabase) {
    await ensureOrderNotesSchema();
    const { rows } = await queryDatabase<OrderNote & Record<string, unknown>>(
      `select ${NOTE_COLUMNS} from order_notes
        where order_id = any($1::uuid[]) and done_at is null
        order by remind_on asc nulls last, created_at asc`,
      [orderIds]
    );
    notes = rows;
  } else {
    const ids = new Set(orderIds);
    notes = [...memNotes.values()]
      .filter((n) => ids.has(n.order_id) && !n.done_at)
      .sort((a, b) => (a.remind_on ?? "9999").localeCompare(b.remind_on ?? "9999") || a.created_at.localeCompare(b.created_at));
  }
  for (const note of notes) {
    const list = out.get(note.order_id) ?? [];
    list.push(note);
    out.set(note.order_id, list);
  }
  return out;
}

// Every note of one order, open first, for the order page.
export async function listOrderNotes(orderId: string): Promise<OrderNote[]> {
  if (usingSupabase) {
    await ensureOrderNotesSchema();
    const { rows } = await queryDatabase<OrderNote & Record<string, unknown>>(
      `select ${NOTE_COLUMNS} from order_notes where order_id = $1
        order by (done_at is not null), remind_on asc nulls last, created_at desc`,
      [orderId]
    );
    return rows;
  }
  return [...memNotes.values()]
    .filter((n) => n.order_id === orderId)
    .sort((a, b) => Number(!!a.done_at) - Number(!!b.done_at) || (a.remind_on ?? "9999").localeCompare(b.remind_on ?? "9999"));
}

export async function addOrderNote(orderId: string, body: string, remindOn: string | null): Promise<OrderNote> {
  const text = body.trim().slice(0, MAX_NOTE_LENGTH);
  if (!text) throw new Error("Write the note first");
  if (!(await getOrder(orderId))) throw new Error("Order not found");
  if (usingSupabase) {
    await ensureOrderNotesSchema();
    const { rows } = await queryDatabase<OrderNote & Record<string, unknown>>(
      `insert into order_notes (order_id, body, remind_on) values ($1, $2, $3::date) returning ${NOTE_COLUMNS}`,
      [orderId, text, remindOn]
    );
    return rows[0];
  }
  const note: OrderNote = {
    id: randomUUID(),
    order_id: orderId,
    body: text,
    remind_on: remindOn,
    done_at: null,
    created_at: new Date().toISOString(),
  };
  memNotes.set(note.id, note);
  return note;
}

export async function updateOrderNote(
  id: string,
  patch: { done?: boolean; body?: string; remind_on?: string | null }
): Promise<OrderNote | null> {
  if (usingSupabase) {
    await ensureOrderNotesSchema();
    const sets: string[] = [];
    const values: unknown[] = [id];
    if (patch.done !== undefined) sets.push(patch.done ? "done_at = coalesce(done_at, now())" : "done_at = null");
    if (patch.body !== undefined) {
      values.push(patch.body.trim().slice(0, MAX_NOTE_LENGTH));
      sets.push(`body = $${values.length}`);
    }
    if (patch.remind_on !== undefined) {
      values.push(patch.remind_on);
      sets.push(`remind_on = $${values.length}::date`);
    }
    if (sets.length === 0) return null;
    const { rows } = await queryDatabase<OrderNote & Record<string, unknown>>(
      `update order_notes set ${sets.join(", ")} where id = $1 returning ${NOTE_COLUMNS}`,
      values
    );
    return rows[0] ?? null;
  }
  const note = memNotes.get(id);
  if (!note) return null;
  const next: OrderNote = {
    ...note,
    ...(patch.done !== undefined ? { done_at: patch.done ? note.done_at ?? new Date().toISOString() : null } : {}),
    ...(patch.body !== undefined ? { body: patch.body.trim().slice(0, MAX_NOTE_LENGTH) } : {}),
    ...(patch.remind_on !== undefined ? { remind_on: patch.remind_on } : {}),
  };
  memNotes.set(id, next);
  return next;
}

export async function deleteOrderNote(id: string): Promise<boolean> {
  if (usingSupabase) {
    await ensureOrderNotesSchema();
    const { rowCount } = await queryDatabase("delete from order_notes where id = $1", [id]);
    return rowCount > 0;
  }
  return memNotes.delete(id);
}

// Open notes with a reminder day up to `untilDay` (inclusive): overdue and due
// first. Notes on cancelled or archived orders are left out.
export async function listReminders(untilDay: string): Promise<ReminderItem[]> {
  if (usingSupabase) {
    await ensureOrderNotesSchema();
    const { rows } = await queryDatabase<ReminderItem & Record<string, unknown>>(
      `select n.id, n.order_id, n.body, to_char(n.remind_on, 'YYYY-MM-DD') as remind_on, n.done_at, n.created_at,
              o.order_no, o.customer_name, o.phone_number, o.city, o.order_status
         from order_notes n join orders o on o.id = n.order_id
        where n.done_at is null and n.remind_on is not null and n.remind_on <= $1::date
          and o.order_status <> 'cancelled' and o.archived_at is null
        order by n.remind_on asc, n.created_at asc
        limit 300`,
      [untilDay]
    );
    return rows;
  }
  const orders = new Map((await listOrders(false)).map((o) => [o.id, o]));
  return [...memNotes.values()]
    .filter((n) => !n.done_at && n.remind_on && n.remind_on <= untilDay)
    .flatMap((n) => {
      const o = orders.get(n.order_id);
      if (!o || o.order_status === "cancelled") return [];
      return [{ ...n, order_no: o.order_no ?? null, customer_name: o.customer_name, phone_number: o.phone_number, city: o.city, order_status: o.order_status }];
    })
    .sort((a, b) => (a.remind_on ?? "").localeCompare(b.remind_on ?? ""));
}
