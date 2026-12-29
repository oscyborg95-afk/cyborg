import { randomUUID } from "crypto";
import {
  ALERT_SLOTS,
  alertText,
  colomboClock,
  dueSlot,
  isSplitPromise,
  nextMorning,
  promisedDay,
  readBranchMessage,
  RETRY_MINUTES,
  retryHours,
  type BranchCallOutcome,
} from "./branch-calls-policy.ts";
import { branchDisplayName } from "./courier-branches.ts";
import { getOrder, listDeliveryAttempts, listManifests, listOrders, queryDatabase, usingSupabase } from "./db.ts";
import { phoneToChatId } from "./phone.ts";
import { sendPush, type PushMessage, type PushResult } from "./push.ts";
import { phoneKey } from "./risk.ts";
import { markSchemaCurrent, schemaIsCurrent } from "./schema-once.ts";
import { isSelfDelivery } from "./self-delivery.ts";
import { requireTenantSession } from "./tenant-context.ts";

// The branches the owner promised to call. An entry comes from the "Call branch
// tomorrow" button or from their own WhatsApp message ("mn branch ekt gannam"),
// and stays on the list until they say what the branch answered.

export interface BranchCall {
  id: string;
  order_id: string | null;
  chat_id: string;
  phone_number: string;
  customer_name: string;
  call_on: string; // YYYY-MM-DD, Colombo
  promise: string; // what we told the customer, empty when added by button
  source: "button" | "message";
  promised_at: string;
  attempts: number;
  retry_at: string | null;
  outcome: BranchCallOutcome | null;
  delivery_on: string | null;
  done_at: string | null;
}

export interface BranchCallItem extends BranchCall {
  order_no: string | null;
  tracking_id: string | null;
  city: string;
  order_status: string | null;
  branch: string | null;
  courier_status: string | null;
  /** The courier has it on the road today: the call can wait. */
  out_today: boolean;
}

const g = globalThis as unknown as {
  __branchCallsReady?: Set<string>;
  __branchCalls?: Map<string, BranchCall>;
  __branchCallAlerts?: Set<string>;
};
const mem: Map<string, BranchCall> = (g.__branchCalls ??= new Map());
const memAlerts: Set<string> = (g.__branchCallAlerts ??= new Set());
const schemaDb = { query: queryDatabase };

async function ensureBranchCallSchema(): Promise<void> {
  const { tenantId } = await requireTenantSession();
  const ready = (g.__branchCallsReady ??= new Set());
  if (ready.has(tenantId)) return;
  if (!(await schemaIsCurrent(schemaDb, "branch-calls", ensureBranchCallSchema))) {
    await queryDatabase(`create table if not exists branch_calls (
      id            uuid primary key default gen_random_uuid(),
      order_id      uuid references orders(id) on delete cascade,
      chat_id       varchar(80) not null default '',
      phone_number  varchar not null default '',
      customer_name varchar not null default '',
      call_on       date not null,
      promise       text not null default '',
      source        varchar(10) not null,
      promised_at   timestamptz not null default now(),
      attempts      int not null default 0,
      retry_at      timestamptz,
      outcome       varchar(20),
      delivery_on   date,
      done_at       timestamptz
    )`);
    await queryDatabase(
      "create unique index if not exists uq_branch_calls_open on branch_calls((coalesce(order_id::text, chat_id))) where done_at is null"
    );
    await queryDatabase("create index if not exists idx_branch_calls_done on branch_calls(done_at desc) where done_at is not null");
    await queryDatabase(`create table if not exists branch_call_reads (
      message_id text primary key,
      read_at    timestamptz not null default now()
    )`);
    await queryDatabase(`create table if not exists branch_call_alerts (
      key     varchar(120) primary key,
      sent_at timestamptz not null default now()
    )`);
    await markSchemaCurrent(schemaDb, "branch-calls", ensureBranchCallSchema);
  }
  ready.add(tenantId);
}

const COLUMNS = `id, order_id, chat_id, phone_number, customer_name, to_char(call_on, 'YYYY-MM-DD') as call_on, promise, source,
  promised_at, attempts, retry_at, outcome, to_char(delivery_on, 'YYYY-MM-DD') as delivery_on, done_at`;

type CallRow = BranchCall & Record<string, unknown>;

// --- Reading the list --------------------------------------------------------

async function withOrders(calls: BranchCall[], now: number): Promise<BranchCallItem[]> {
  const ids = [...new Set(calls.flatMap((c) => (c.order_id ? [c.order_id] : [])))];
  const [orders, manifests, attempts] = await Promise.all([
    ordersByIds(ids),
    listManifests(ids),
    ids.length ? listDeliveryAttempts(ids) : [],
  ]);
  const today = colomboClock(now).day;
  return calls.map((call) => {
    const order = orders.get(call.order_id ?? "");
    const manifest = manifests.find((m) => m.order_id === call.order_id);
    const latest = attempts
      .filter((a) => a.order_id === call.order_id)
      .sort((a, b) => Date.parse(b.last_event_at) - Date.parse(a.last_event_at))[0];
    return {
      ...call,
      order_no: order?.order_no ?? null,
      tracking_id: manifest?.tracking_id ?? null,
      city: order?.city ?? "",
      order_status: order?.order_status ?? null,
      branch: manifest?.courier_branch ? branchDisplayName(manifest.courier_branch) : null,
      courier_status: manifest?.last_checkpoint ?? null,
      out_today:
        latest?.status === "out_for_delivery" && colomboClock(Date.parse(latest.last_event_at)).day === today,
    };
  });
}

interface OrderBits {
  id: string;
  order_no: string | null;
  city: string;
  order_status: string;
}

async function ordersByIds(ids: string[]): Promise<Map<string, OrderBits>> {
  if (ids.length === 0) return new Map();
  if (usingSupabase) {
    const { rows } = await queryDatabase<OrderBits & Record<string, unknown>>(
      "select id, order_no, city, order_status from orders where id = any($1::uuid[])",
      [ids]
    );
    return new Map(rows.map((o) => [o.id, o]));
  }
  const wanted = new Set(ids);
  return new Map(
    (await listOrders(true))
      .filter((o) => wanted.has(o.id))
      .map((o) => [o.id, { id: o.id, order_no: o.order_no ?? null, city: o.city, order_status: o.order_status }])
  );
}

/** Every open call, oldest promise first. A parcel that has finished drops off by itself. */
export async function listOpenBranchCalls(now = Date.now()): Promise<BranchCallItem[]> {
  let calls: BranchCall[];
  if (usingSupabase) {
    await ensureBranchCallSchema();
    calls = (
      await queryDatabase<CallRow>(
        `select ${COLUMNS} from branch_calls
          where done_at is null
            and (order_id is null or exists (select 1 from orders o
                  where o.id = order_id and o.order_status = 'booked' and o.archived_at is null))
          order by call_on, promised_at limit 300`
      )
    ).rows;
  } else {
    calls = [...mem.values()]
      .filter((c) => !c.done_at)
      .sort((a, b) => a.call_on.localeCompare(b.call_on) || Date.parse(a.promised_at) - Date.parse(b.promised_at));
  }
  return (await withOrders(calls, now)).filter((c) => !c.order_id || c.order_status === "booked");
}

/** Calls finished since midnight in Colombo, newest first, so a wrong tap can be undone. */
export async function listDoneBranchCalls(now = Date.now()): Promise<BranchCallItem[]> {
  const since = new Date(`${colomboClock(now).day}T00:00:00+05:30`).toISOString();
  let calls: BranchCall[];
  if (usingSupabase) {
    await ensureBranchCallSchema();
    calls = (
      await queryDatabase<CallRow>(
        `select ${COLUMNS} from branch_calls where done_at >= $1 and outcome <> 'removed' order by done_at desc limit 100`,
        [since]
      )
    ).rows;
  } else {
    calls = [...mem.values()]
      .filter((c) => c.done_at && c.done_at >= since && c.outcome !== "removed")
      .sort((a, b) => b.done_at!.localeCompare(a.done_at!));
  }
  return withOrders(calls, now);
}

/** Calls the owner should be making now: not future, not waiting for a retry, not already on the road. */
export function callsDue(items: BranchCallItem[], now: number): BranchCallItem[] {
  const today = colomboClock(now).day;
  return items.filter((c) => c.call_on <= today && !c.out_today && (!c.retry_at || Date.parse(c.retry_at) <= now));
}

// --- Adding ------------------------------------------------------------------

export interface NewBranchCall {
  chatId?: string;
  orderId?: string;
  callOn?: string;
  promise?: string;
  promisedAt?: number;
  source: "button" | "message";
}

interface Parcel {
  id: string;
  customer_name: string;
  phone_number: string;
}

// A privacy-ID chat (…@lid) carries no number; the worker keeps the link to it.
async function phoneForChat(chatId: string): Promise<{ key: string; name: string }> {
  const direct = chatId.endsWith("@lid") ? "" : phoneKey(chatId.split("@")[0]);
  if (!usingSupabase || !(await hasOwnChats())) return { key: direct, name: "" };
  const { rows } = await queryDatabase<{ name: string; phone: string | null }>(
    `select c.name, (select split_part(trim(both '"' from a.data), ':', 1) from wa_auth a
                      where a.id = 'lid-mapping-' || split_part(c.jid, '@', 1) || '_reverse') as phone
       from wa_chats c where c.jid = $1`,
    [chatId]
  );
  return { key: direct || phoneKey(rows[0]?.phone ?? ""), name: rows[0]?.name ?? "" };
}

// The customer's parcels that are with the courier now. Usually one.
async function parcelsWithCourier(key: string): Promise<Parcel[]> {
  if (key.length < 9) return [];
  let orders: Parcel[];
  if (usingSupabase) {
    orders = (
      await queryDatabase<Parcel & Record<string, unknown>>(
        `select id, customer_name, phone_number from orders
          where order_status = 'booked' and archived_at is null
            and (right(regexp_replace(phone_number, '\\D', '', 'g'), 9) = $1
              or right(regexp_replace(coalesce(phone_2, ''), '\\D', '', 'g'), 9) = $1)
          order by created_at desc limit 3`,
        [key]
      )
    ).rows;
  } else {
    orders = (await listOrders(false))
      .filter((o) => o.order_status === "booked" && [o.phone_number, o.phone_2 ?? ""].some((p) => phoneKey(p) === key))
      .slice(0, 3);
  }
  const manifests = await listManifests(orders.map((o) => o.id));
  return orders.filter((o) => manifests.some((m) => m.order_id === o.id && !isSelfDelivery(m)));
}

export class BranchCallError extends Error {}

/** Puts a customer's parcels on the list. One already there keeps its earlier day. */
export async function addBranchCalls(input: NewBranchCall): Promise<BranchCall[]> {
  const at = input.promisedAt ?? Date.now();
  const callOn = input.callOn ?? nextMorning(at);
  let chatId = input.chatId ?? "";
  let parcels: Parcel[];
  let fallback = { key: "", name: "" };
  if (input.orderId) {
    const order = await getOrder(input.orderId);
    if (!order) throw new BranchCallError("Order not found");
    parcels = [order];
    chatId ||= phoneToChatId(order.phone_number);
  } else {
    if (!chatId) throw new BranchCallError("Pick a chat or an order first");
    fallback = await phoneForChat(chatId);
    parcels = await parcelsWithCourier(fallback.key);
  }
  const promise = (input.promise ?? "").trim().slice(0, 300);
  const base = { chat_id: chatId, call_on: callOn, promise, source: input.source, promised_at: new Date(at).toISOString() };
  const rows = parcels.length
    ? parcels.map((p) => ({ ...base, order_id: p.id as string | null, phone_number: p.phone_number, customer_name: p.customer_name }))
    : // Their order may be under another number: still a promise to keep.
      [{ ...base, order_id: null, phone_number: fallback.key ? `0${fallback.key}` : "", customer_name: fallback.name }];

  const saved: BranchCall[] = [];
  for (const row of rows) saved.push(await saveCall(row));
  return saved;
}

type CallInput = Pick<
  BranchCall,
  "order_id" | "chat_id" | "phone_number" | "customer_name" | "call_on" | "promise" | "source" | "promised_at"
>;

async function saveCall(row: CallInput): Promise<BranchCall> {
  if (usingSupabase) {
    await ensureBranchCallSchema();
    const { rows } = await queryDatabase<CallRow>(
      `insert into branch_calls (order_id, chat_id, phone_number, customer_name, call_on, promise, source, promised_at)
       values ($1, $2, $3, $4, $5::date, $6, $7, $8)
       on conflict ((coalesce(order_id::text, chat_id))) where done_at is null do update
         set call_on = least(branch_calls.call_on, excluded.call_on),
             promise = case when excluded.promise <> '' then excluded.promise else branch_calls.promise end,
             promised_at = greatest(branch_calls.promised_at, excluded.promised_at)
       returning ${COLUMNS}`,
      [row.order_id, row.chat_id, row.phone_number, row.customer_name, row.call_on, row.promise, row.source, row.promised_at]
    );
    return rows[0];
  }
  const key = row.order_id ?? row.chat_id;
  const open = [...mem.values()].find((c) => !c.done_at && (c.order_id ?? c.chat_id) === key);
  const next: BranchCall = open
    ? {
        ...open,
        call_on: open.call_on < row.call_on ? open.call_on : row.call_on,
        promise: row.promise || open.promise,
        promised_at: open.promised_at > row.promised_at ? open.promised_at : row.promised_at,
      }
    : { ...row, id: randomUUID(), attempts: 0, retry_at: null, outcome: null, delivery_on: null, done_at: null };
  mem.set(next.id, next);
  return next;
}

// --- After the call ----------------------------------------------------------

export type BranchCallAction =
  | { action: "coming_today" | "called" | "remove" | "no_answer" | "tomorrow" | "reopen" }
  | { action: "another_day"; day: string };

export async function applyBranchCallAction(id: string, input: BranchCallAction, now = Date.now()): Promise<BranchCall | null> {
  const today = colomboClock(now).day;
  const at = new Date(now).toISOString();
  const patch: Partial<BranchCall> = (() => {
    switch (input.action) {
      case "coming_today":
        return { outcome: "coming_today", delivery_on: today, done_at: at, retry_at: null };
      case "another_day":
        return { outcome: "another_day", delivery_on: input.day, done_at: at, retry_at: null };
      case "called":
        return { outcome: "called", done_at: at, retry_at: null };
      case "remove":
        return { outcome: "removed", done_at: at, retry_at: null };
      case "no_answer":
        return { retry_at: new Date(now + RETRY_MINUTES * 60_000).toISOString() };
      case "tomorrow":
        return { call_on: nextMorning(now), retry_at: null };
      case "reopen":
        return { outcome: null, delivery_on: null, done_at: null, retry_at: null };
    }
  })();
  const tried = input.action === "no_answer" ? 1 : 0;
  if (usingSupabase) {
    await ensureBranchCallSchema();
    const fields = Object.entries(patch);
    try {
      const { rows } = await queryDatabase<CallRow>(
        `update branch_calls set attempts = attempts + $2${fields.map(([name], i) => `, ${name} = $${i + 3}`).join("")}
          where id = $1 returning ${COLUMNS}`,
        [id, tried, ...fields.map(([, value]) => value)]
      );
      return rows[0] ?? null;
    } catch (error) {
      if ((error as { code?: string }).code === "23505") throw new BranchCallError("This parcel is already on the list again.");
      throw error;
    }
  }
  const call = mem.get(id);
  if (!call) return null;
  const next = { ...call, ...patch, attempts: call.attempts + tried };
  mem.set(id, next);
  return next;
}

// --- Reading the owner's messages --------------------------------------------

async function hasOwnChats(): Promise<boolean> {
  const { rows } = await queryDatabase<{ ok: boolean }>(
    `select count(*) = 3 as ok from information_schema.tables
      where table_schema = current_schema() and table_name in ('wa_chats', 'wa_messages', 'wa_auth')`
  );
  return Boolean(rows[0]?.ok);
}

export interface OwnMessage {
  id: string;
  jid: string;
  ts: number;
  body: string;
  /** Our bubbles within a minute of this one, itself included: people split sentences. */
  nearby: string;
}

const LOOK_BACK_MS = 36 * 3_600_000;
// Give a sentence split over several bubbles time to finish.
const SETTLE_MS = 90_000;
// The same words to this many chats is a broadcast, not a promise.
const BROADCAST_CHATS = 5;

/** Acts on messages oldest first, so "I'll call" then "I called" ends up done. */
export async function readOwnMessages(messages: OwnMessage[]): Promise<{ added: number; closed: number }> {
  const chatsByBody = new Map<string, Set<string>>();
  for (const m of messages) chatsByBody.set(m.body, (chatsByBody.get(m.body) ?? new Set()).add(m.jid));
  const result = { added: 0, closed: 0 };
  for (const m of [...messages].sort((a, b) => a.ts - b.ts)) {
    if (chatsByBody.get(m.body)!.size >= BROADCAST_CHATS) continue;
    let kind = readBranchMessage(m.body);
    let text = m.body;
    if (!kind && isSplitPromise(m.body, m.nearby)) {
      kind = "promise";
      text = m.nearby;
    }
    if (kind === "promise") {
      await addBranchCalls({ chatId: m.jid, callOn: promisedDay(text, m.ts), promise: text, promisedAt: m.ts, source: "message" });
      result.added++;
    } else if (kind === "called") {
      result.closed += await closeCalled(m.jid, m.ts);
    }
  }
  return result;
}

async function closeCalled(chatId: string, ts: number): Promise<number> {
  // The same customer can have a phone chat and a privacy-ID chat.
  const { key } = await phoneForChat(chatId);
  const at = new Date(ts).toISOString();
  if (usingSupabase) {
    const { rowCount } = await queryDatabase(
      `update branch_calls set outcome = 'called', done_at = $3, retry_at = null
        where done_at is null and promised_at < $3
          and (chat_id = $1 or ($2 <> '' and right(regexp_replace(phone_number, '\\D', '', 'g'), 9) = $2))`,
      [chatId, key, at]
    );
    return rowCount;
  }
  let closed = 0;
  for (const call of mem.values()) {
    if (call.done_at || call.promised_at >= at) continue;
    if (call.chat_id !== chatId && (!key || phoneKey(call.phone_number) !== key)) continue;
    mem.set(call.id, { ...call, outcome: "called", done_at: at, retry_at: null });
    closed++;
  }
  return closed;
}

async function scanOwnMessages(now: number): Promise<{ added: number; closed: number }> {
  if (!usingSupabase || !(await hasOwnChats())) return { added: 0, closed: 0 };
  // The database does the filtering, and each message is fetched only once:
  // this runs every ten minutes on a plan with a small download allowance.
  const { rows } = await queryDatabase<{ id: string; jid: string; ts: string; body: string; nearby: string }>(
    `select m.id, m.jid, m.ts, m.body,
            (select left(string_agg(n.body, ' ' order by n.ts), 260) from wa_messages n
              where n.jid = m.jid and n.from_me and n.ts between m.ts - 60000 and m.ts + 60000) as nearby
       from wa_chats c
       cross join lateral (
         select id, jid, ts, body from wa_messages
          where jid = c.jid and ts > $1 and ts < $2 and from_me and length(body) <= 260
            and body ~* '(branch|brnch|brach|brnach|barnch|රාන්ච්|ශාඛාව)'
       ) m
      where c.last_ts > $1 and (c.jid like '%@lid' or c.jid like '%@s.whatsapp.net')
        and not exists (select 1 from branch_call_reads r where r.message_id = m.id)
      order by m.ts limit 200`,
    [now - LOOK_BACK_MS, now - SETTLE_MS]
  );
  if (rows.length === 0) return { added: 0, closed: 0 };
  const result = await readOwnMessages(rows.map((r) => ({ ...r, ts: Number(r.ts) })));
  await queryDatabase(
    "insert into branch_call_reads (message_id) select unnest($1::text[]) on conflict do nothing",
    [rows.map((r) => r.id)]
  );
  return result;
}

// --- Alerts ------------------------------------------------------------------

type Send = (message: PushMessage) => Promise<PushResult>;

async function claimAlert(key: string): Promise<boolean> {
  if (!usingSupabase) {
    if (memAlerts.has(key)) return false;
    memAlerts.add(key);
    return true;
  }
  const { rowCount } = await queryDatabase("insert into branch_call_alerts (key) values ($1) on conflict do nothing", [key]);
  return rowCount > 0;
}

async function releaseAlert(key: string): Promise<void> {
  if (usingSupabase) await queryDatabase("delete from branch_call_alerts where key = $1", [key]);
  else memAlerts.delete(key);
}

async function sendOnce(keys: string[], message: PushMessage, send: Send): Promise<boolean> {
  const claimed: string[] = [];
  for (const key of keys) if (await claimAlert(key)) claimed.push(key);
  if (claimed.length === 0) return false;
  const result = await send(message).catch(() => ({ devices: 0, sent: 0 }));
  if (result.sent > 0) return true;
  // Nobody heard it: leave it owed, so the next tick tries again.
  for (const key of claimed) await releaseAlert(key);
  return false;
}

// The tick runs all day; most of the time there is nothing to do, and this
// finds that out without loading the list.
async function alertOwed(slotKey: string | null, now: number): Promise<boolean> {
  if (!usingSupabase) return true;
  const { rows } = await queryDatabase<{ owed: boolean }>(
    `select ($1::text is not null and not exists (select 1 from branch_call_alerts where key = $1::text))
         or exists (select 1 from branch_calls where done_at is null and retry_at <= $2::timestamptz) as owed`,
    [slotKey, new Date(now).toISOString()]
  );
  return rows[0].owed;
}

export async function sendDueAlerts(now = Date.now(), send: Send = sendPush): Promise<string | null> {
  const slot = dueSlot(now);
  const retrying = retryHours(now);
  if ((!slot && !retrying) || !(await alertOwed(slot?.key ?? null, now))) return null;
  const due = callsDue(await listOpenBranchCalls(now), now);
  if (due.length === 0) {
    // Used up: a promise typed at 9:50 must not set off the 9:15 alert.
    if (slot) await claimAlert(slot.key);
    return null;
  }

  const link = { url: "/branch-calls", tag: "branch-calls" };
  const retries = due.filter((c) => c.retry_at);
  const retryKeys = retries.map((c) => `retry:${c.id}:${Date.parse(c.retry_at!)}`);
  if (slot && (await sendOnce([slot.key], { ...alertText(due, slot.slot === ALERT_SLOTS[0] ? "first" : "again"), ...link }, send))) {
    // That alert named every retry due with it, so mark those as heard too.
    for (const key of retryKeys) await claimAlert(key);
    return slot.key;
  }
  if (retrying && retries.length && (await sendOnce(retryKeys, { ...alertText(retries, "retry"), ...link }, send))) return "retry";
  return null;
}

/** One tick: pick up new promises, then alert if it is time. The worker calls it every 10 minutes. */
export async function runBranchCalls(now = Date.now()): Promise<{ added: number; closed: number; alert: string | null }> {
  if (usingSupabase) await ensureBranchCallSchema();
  // Reading messages must never cost the owner their alert.
  const read = await scanOwnMessages(now).catch((error) => {
    console.error("[branch-calls] reading messages failed:", error instanceof Error ? error.message : error);
    return { added: 0, closed: 0 };
  });
  return { ...read, alert: await sendDueAlerts(now) };
}
