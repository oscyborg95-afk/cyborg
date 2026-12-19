// The missed-order finder: people who wanted to buy on WhatsApp and have no
// order. Rules pick who to look at (lib/missed-orders-policy.ts), Gemini reads
// those chats a few at a time, and the result waits on the Missed orders page.
// Nothing here books an order or messages a customer.

import { getSettings, queryDatabase, usingSupabase } from "./db";
import { googleGenerateContentRequest } from "./google-genai";
import {
  BATCH_SIZE,
  buildChatBlock,
  finalVerdict,
  findCandidates,
  MAX_MESSAGES,
  minuteLimitWaitMs,
  MISSED_ORDER_PROMPT,
  MODEL_VERDICTS,
  needsSecondLook,
  parseModelReads,
  phoneKeysIn,
  secondLookOrder,
  SHOWN_VERDICTS,
  WINDOW_MS,
  type Candidate,
  type MissedVerdict,
  type ModelRead,
  type ShownVerdict,
  type TranscriptMessage,
} from "./missed-orders-policy";
import { markSchemaCurrent, schemaIsCurrent } from "./schema-once";
import { requireTenantSession } from "./tenant-context";

// Free limits differ by model, so the scan uses another one than the address
// parser: a long scan must not leave the operator unable to parse an address.
// When Google retires it (May 2027 at the earliest) the parser's model takes over.
const PARSER_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
let scanModel = process.env.MISSED_ORDER_MODEL || "gemini-3.1-flash-lite";
const CONCURRENCY = 2;
const CALL_TIMEOUT_MS = 15_000;
// All tries for one batch together, so a scan knows when it is too late to
// start another.
const BATCH_DEADLINE_MS = 30_000;
const BATCH_TRIES = 3;
// The second look. Free-tier calls to the bigger models wait in a slow queue
// (12-60s even for a one-word reply in Dec 2026) and often answer "high
// demand" at once, so a batch retries once within one window and whatever does
// not fit waits for the next scan. Nothing here may push a call past the
// route's 60s limit. Its free tier allows only 20 calls a day (Dec 2026), and
// failed calls seem to count, so retries are kept few: 20 calls is up to 100
// chats, about twice a normal day's second looks.
const CHECK_MODEL = process.env.MISSED_ORDER_CHECK_MODEL || "gemini-3.8-flash";
const CHECK_CONCURRENCY = 3;
const CHECK_CALL_MS = 42_000;
const CHECK_TRIES = 2;

export interface MissedOrder {
  customer_key: string;
  chat_id: string;
  name: string;
  phone_key: string;
  verdict: ShownVerdict;
  reason: string;
  quote: string;
  sent_phone: boolean;
  ordered_before: boolean;
  last_inbound_ts: number;
  // The stronger model has read this chat as it stands now.
  double_checked: boolean;
}

export interface ScanResult {
  read: number;
  remaining: number;
  // Why it stopped early, in words for the owner. Null when it did not.
  stopped: string | null;
  // Gemini's per-minute limit was reached: call again after this long.
  waitMs: number;
  // Second looks done in this call, and how many still wait for one.
  checked: number;
  toCheck: number;
  // Why second looks stopped, in words for the owner. Null when they did not.
  checkNote: string | null;
}

const ready = new Set<string>();
const schemaDb = { query: queryDatabase };

async function ensureMissedOrderSchema(): Promise<void> {
  const { tenantId } = await requireTenantSession();
  if (ready.has(tenantId)) return;
  if (!(await schemaIsCurrent(schemaDb, "missed-orders", ensureMissedOrderSchema))) {
    await queryDatabase(`
      create table if not exists missed_order_checks (
        customer_key varchar(80) primary key,
        chat_id varchar(80) not null,
        chat_ids jsonb not null default '[]'::jsonb,
        phone_key varchar(9) not null default '',
        phone_keys jsonb not null default '[]'::jsonb,
        name varchar not null default '',
        verdict varchar(20) not null,
        reason text not null default '',
        quote text not null default '',
        sent_phone boolean not null default false,
        ordered_before boolean not null default false,
        since_ts bigint not null default 0,
        last_inbound_ts bigint not null default 0,
        read_ts bigint not null default 0,
        cleared_ts bigint not null default 0,
        updated_at timestamptz not null default now()
      );
      -- read_ts of the transcript the stronger model last read; equal to
      -- read_ts when the verdict shown is its own.
      alter table missed_order_checks add column if not exists checked_ts bigint not null default 0;
      create table if not exists missed_order_scans (
        id int primary key default 1,
        finished_at timestamptz not null default now()
      );
    `);
    await markSchemaCurrent(schemaDb, "missed-orders", ensureMissedOrderSchema);
  }
  ready.add(tenantId);
}

// Each shop's worker keeps its chats in that shop's own schema. A shop that has
// never linked WhatsApp has no such tables, and an unqualified name would fall
// through the search path to another shop's chats.
async function hasOwnChats(): Promise<boolean> {
  const { rows } = await queryDatabase<{ ok: boolean }>(
    `select count(*) = 3 as ok from information_schema.tables
      where table_schema = current_schema() and table_name in ('wa_chats', 'wa_messages', 'wa_auth')`
  );
  return Boolean(rows[0]?.ok);
}

interface SavedCheck {
  readTs: number;
  checkedTs: number;
  verdict: string;
  sentPhone: boolean;
}

async function loadCandidates(now: number): Promise<{ candidates: Candidate[]; saved: Map<string, SavedCheck> }> {
  const from = now - WINDOW_MS;
  const [chats, checks] = await Promise.all([
    queryDatabase<{ jid: string; name: string; last_ts: string; phone: string | null }>(
      `select c.jid, c.name, c.last_ts,
              case when c.jid like '%@lid' then split_part(trim(both '"' from a.data), ':', 1)
                   else split_part(c.jid, '@', 1) end as phone
         from wa_chats c
         left join wa_auth a on c.jid like '%@lid'
           and a.id = 'lid-mapping-' || split_part(c.jid, '@', 1) || '_reverse'
        where c.last_ts > $1 and (c.jid like '%@lid' or c.jid like '%@s.whatsapp.net')`,
      [from]
    ),
    queryDatabase<{
      customer_key: string;
      read_ts: string;
      cleared_ts: string;
      checked_ts: string;
      verdict: string;
      sent_phone: boolean;
    }>(
      "select customer_key, read_ts, cleared_ts, checked_ts, verdict, sent_phone from missed_order_checks"
    ),
  ]);

  const saved = new Map(
    checks.rows.map((r) => [
      r.customer_key,
      {
        readTs: Number(r.read_ts),
        checkedTs: Number(r.checked_ts),
        verdict: r.verdict,
        sentPhone: Boolean(r.sent_phone),
      },
    ])
  );
  const cleared = new Map(checks.rows.map((r) => [r.customer_key, Number(r.cleared_ts)]));

  const normalizedChats = chats.rows.map((c) => ({
    jid: c.jid,
    name: c.name ?? "",
    last_ts: Number(c.last_ts),
    phone_key: (c.phone ?? "").replace(/\D/g, "").slice(-9),
  }));

  // Group chats by person key first so we skip downloading 14 days of messages
  // and full order history for chats that were already read and double-checked.
  const maxTsByPerson = new Map<string, number>();
  for (const c of normalizedChats) {
    const key = c.phone_key.length === 9 ? c.phone_key : c.jid;
    maxTsByPerson.set(key, Math.max(maxTsByPerson.get(key) ?? 0, c.last_ts));
  }

  const pendingChats = normalizedChats.filter((c) => {
    const key = c.phone_key.length === 9 ? c.phone_key : c.jid;
    const personLastTs = maxTsByPerson.get(key) ?? c.last_ts;
    const s = saved.get(key);
    if (!s || s.readTs < personLastTs) return true;
    return s.checkedTs < s.readTs && needsSecondLook(s.verdict, s.sentPhone);
  });

  if (pendingChats.length === 0) {
    return { candidates: [], saved };
  }

  const pendingJids = [...new Set(pendingChats.map((c) => c.jid))];
  const [inbound, shipped] = await Promise.all([
    queryDatabase<{ jid: string; ts: string; body: string }>(
      `select m.jid, m.ts, left(m.body, 600) as body
         from wa_messages m
        where m.jid = any($1::text[]) and m.ts > $2 and not m.from_me`,
      [pendingJids, from]
    ),
    // Dispatching from the inbox stamps the chat itself, which catches an order
    // booked under a number that never appears in the chat.
    queryDatabase<{ chat_id: string; at: string }>(
      "select chat_id, updated_at as at from chat_states where state = 'SHIPPED' and chat_id = any($1::text[])",
      [pendingJids]
    ),
  ]);

  const relevantPhones = [
    ...new Set([
      ...pendingChats.map((c) => c.phone_key).filter((k) => k.length === 9),
      ...inbound.rows.flatMap((m) => phoneKeysIn(m.body)),
    ]),
  ];
  const orders =
    relevantPhones.length > 0
      ? await queryDatabase<{ phone_key: string; at: string }>(
          `select k as phone_key, max(o.created_at) as at
             from orders o,
                  lateral unnest(array[
                    right(regexp_replace(o.phone_number, '\\D', '', 'g'), 9),
                    right(regexp_replace(coalesce(o.phone_2, ''), '\\D', '', 'g'), 9)
                  ]) as k
            where k = any($1::text[])
            group by k`,
          [relevantPhones]
        )
      : { rows: [] };

  return {
    candidates: findCandidates({
      chats: pendingChats,
      inbound: inbound.rows.map((m) => ({ jid: m.jid, ts: Number(m.ts), body: m.body })),
      handled: [
        ...orders.rows.map((o) => ({ phone_keys: [o.phone_key], at: Date.parse(o.at) })),
        ...shipped.rows.map((s) => ({ phone_keys: [], chat_id: s.chat_id, at: Date.parse(s.at) })),
      ],
      cleared,
      now,
    }),
    saved,
  };
}

async function loadTranscripts(batch: Candidate[], now: number): Promise<Map<string, TranscriptMessage[]>> {
  const { rows } = await queryDatabase<{ jid: string; ts: string; body: string; from_me: boolean }>(
    `select m.jid, m.ts, m.from_me, m.body
       from unnest($1::text[]) as j(jid)
       cross join lateral (
         select jid, ts, from_me, left(body, 600) as body from wa_messages
          where jid = j.jid and ts > $2
            -- Our photo albums would push the real conversation out of the limit.
            and not (from_me and body in ('[photo]', '[sticker]'))
          order by ts desc limit $3
       ) m`,
    [batch.flatMap((c) => c.chatIds), now - WINDOW_MS, MAX_MESSAGES]
  );
  return new Map(
    batch.map((c) => [
      c.key,
      rows
        .filter((r) => c.chatIds.includes(r.jid) && Number(r.ts) > c.since && r.body.trim())
        .map((r) => ({ fromMe: r.from_me, ts: Number(r.ts), body: r.body }))
        .sort((a, b) => a.ts - b.ts),
    ])
  );
}

class StopScan extends Error {}
class PauseScan extends Error {
  readonly waitMs: number;
  constructor(waitMs: number) {
    super("Gemini's per-minute limit");
    this.waitMs = waitMs;
  }
}

interface ReadOptions {
  model: string;
  deadlineMs: number;
  // Longest one call may take; the whole deadline when unset.
  callMs?: number;
  tries: number;
  // The first read falls back to the parser's model when Google retires its own.
  fallback?: string;
}

const FIRST_READ: () => ReadOptions = () => ({
  model: scanModel,
  deadlineMs: BATCH_DEADLINE_MS,
  callMs: CALL_TIMEOUT_MS,
  tries: BATCH_TRIES,
  fallback: PARSER_MODEL,
});

async function readWithGemini(
  batch: Candidate[],
  transcripts: Map<string, TranscriptMessage[]>,
  keys: string[],
  options: ReadOptions
): Promise<Map<string, ModelRead>> {
  const ids = new Map(batch.map((c, i) => [String(i + 1), c]));
  const body = JSON.stringify({
    system_instruction: { parts: [{ text: MISSED_ORDER_PROMPT }] },
    contents: [
      { role: "user", parts: [{ text: [...ids].map(([id, c]) => buildChatBlock(id, c, transcripts.get(c.key) ?? [])).join("\n\n") }] },
    ],
    generationConfig: {
      temperature: 0,
      responseMimeType: "application/json",
      responseSchema: {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: {
            id: { type: "STRING", description: "The chat's number" },
            quote: { type: "STRING" },
            reason: { type: "STRING" },
            verdict: { type: "STRING", enum: [...MODEL_VERDICTS] },
          },
          required: ["id", "quote", "reason", "verdict"],
          propertyOrdering: ["id", "quote", "reason", "verdict"],
        },
      },
      thinkingConfig: { thinkingLevel: "low" },
    },
  });

  // Busy (503) and slow answers are common on the free tier and pass quickly; a
  // used-up quota (429) does not, so that only moves on to another key.
  const deadline = Date.now() + options.deadlineMs;
  const spent = new Set<string>();
  let model = options.model;
  for (let attempt = 0; attempt < options.tries; attempt++) {
    const key = keys.filter((k) => !spent.has(k))[attempt % (keys.length - spent.size)];
    const canRetry = attempt < options.tries - 1 && deadline - Date.now() > 5_000;
    const request = googleGenerateContentRequest(key, model);
    let res: Response;
    try {
      const timeout = Math.max(1_000, Math.min(options.callMs ?? options.deadlineMs, deadline - Date.now()));
      res = await fetch(request.url, { method: "POST", headers: request.headers, body, signal: AbortSignal.timeout(timeout) });
    } catch {
      if (canRetry) continue;
      throw new StopScan("Gemini is not answering right now. Try again in a few minutes.");
    }
    if (res.status === 429) {
      spent.add(key);
      const waitMs = minuteLimitWaitMs(await res.text());
      if (canRetry && spent.size < keys.length) continue;
      if (waitMs !== null) throw new PauseScan(waitMs);
      throw new StopScan("The free Gemini limit is used up for now. The rest will be read next time.");
    }
    if (res.status === 404 && options.fallback && model !== options.fallback && canRetry) {
      model = scanModel = options.fallback;
      continue;
    }
    if (res.status >= 500 && canRetry) {
      await new Promise((r) => setTimeout(r, 2_000));
      continue;
    }
    if (!res.ok) {
      console.error(`[missed-orders] Gemini ${model} ${res.status}: ${(await res.text()).slice(0, 200)}`);
      throw new StopScan(res.status === 401 || res.status === 403
        ? "Google rejected the Gemini key. Check it in Settings."
        : "Gemini could not read the chats right now. Try again in a few minutes.");
    }
    const data = (await res.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
    const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      console.error("[missed-orders] Gemini sent an unreadable answer");
    }
    const asked = new Map([...ids].map(([id, c]) => [id, transcripts.get(c.key) ?? []]));
    return new Map([...parseModelReads(parsed, asked)].map(([id, read]) => [ids.get(id)!.key, read]));
  }
  return new Map();
}

async function saveCheck(c: Candidate, verdict: MissedVerdict, reason: string, quote: string, readTs: number): Promise<void> {
  await queryDatabase(
    `insert into missed_order_checks
       (customer_key, chat_id, chat_ids, phone_key, phone_keys, name, verdict, reason, quote,
        sent_phone, ordered_before, since_ts, last_inbound_ts, read_ts)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
     on conflict (customer_key) do update set
       chat_id = excluded.chat_id, chat_ids = excluded.chat_ids, phone_key = excluded.phone_key,
       phone_keys = excluded.phone_keys, name = excluded.name, verdict = excluded.verdict,
       reason = excluded.reason, quote = excluded.quote, sent_phone = excluded.sent_phone,
       ordered_before = excluded.ordered_before, since_ts = excluded.since_ts,
       last_inbound_ts = excluded.last_inbound_ts, read_ts = excluded.read_ts, updated_at = now()`,
    [
      c.key, c.chatId, JSON.stringify(c.chatIds), c.phoneKey, JSON.stringify(c.phoneKeys), c.name, verdict, reason, quote,
      c.sentPhone, c.orderedBefore, c.since, c.lastInbound, readTs,
    ]
  );
}

// Reads as many unread candidates as fit in the time given. Safe to call again
// and again: a chat is only re-read once it has a new message.
export async function scanMissedOrders(budgetMs: number): Promise<ScanResult> {
  const started = Date.now();
  if (!usingSupabase) return { read: 0, remaining: 0, waitMs: 0, checked: 0, toCheck: 0, checkNote: null, stopped: "Chats are only stored when the database is connected." };
  await ensureMissedOrderSchema();
  if (!(await hasOwnChats())) return { read: 0, remaining: 0, waitMs: 0, checked: 0, toCheck: 0, checkNote: null, stopped: "Link WhatsApp first, so there are chats to read." };

  const { candidates, saved } = await loadCandidates(started);
  const todo = candidates.filter((c) => (saved.get(c.key)?.readTs ?? 0) < c.lastTs);
  // Read before and not yet seen by the stronger model. Chats read in this call
  // join as they are saved.
  const toCheck: ToCheck[] = candidates
    .filter((c) => {
      const s = saved.get(c.key);
      return s && s.readTs >= c.lastTs && s.checkedTs < s.readTs && needsSecondLook(s.verdict, c.sentPhone);
    })
    .map((c) => ({ ...c, verdict: saved.get(c.key)!.verdict, readTs: saved.get(c.key)!.readTs }));
  const settings = await getSettings();
  const keys = [...new Set((settings.gemini_api_key || process.env.GEMINI_API_KEY || "").split(/[\s,]+/).filter(Boolean))];

  let read = 0;
  let stopped = keys.length === 0 && todo.length > 0 ? "Add a free Gemini key in Settings so the chats can be read." : null;
  let resumeAt = 0;
  const queue = [...todo];
  const lastStart = started + budgetMs - BATCH_DEADLINE_MS;
  const worker = async () => {
    while (queue.length > 0 && !stopped && Math.max(Date.now(), resumeAt) < lastStart) {
      if (resumeAt > Date.now()) {
        await new Promise((r) => setTimeout(r, resumeAt - Date.now()));
        continue;
      }
      const batch = queue.splice(0, BATCH_SIZE);
      try {
        const transcripts = await loadTranscripts(batch, started);
        const reads = await readWithGemini(batch, transcripts, keys, FIRST_READ());
        for (const c of batch) {
          const answer = reads.get(c.key);
          const verdict = answer ? finalVerdict(answer, c) : "check";
          // A chat the model skipped is shown for a person to read, and counts
          // as read so one odd chat cannot hold up every scan.
          await saveCheck(c, verdict, answer?.reason ?? "Gemini could not read this chat.", answer?.quote ?? "", c.lastTs);
          if (needsSecondLook(verdict, c.sentPhone)) toCheck.push({ ...c, verdict, readTs: c.lastTs });
          read++;
        }
      } catch (error) {
        queue.unshift(...batch);
        if (error instanceof StopScan) stopped = error.message;
        else if (error instanceof PauseScan) resumeAt = Math.max(resumeAt, Date.now() + error.waitMs);
        else throw error;
      }
    }
  };
  if (!stopped) await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  // Without Gemini the strongest sign still works on its own. read_ts 0 keeps
  // them in line for a proper read later.
  if (stopped) {
    for (const c of queue.filter((c) => c.sentPhone)) {
      await saveCheck(c, "check", "Sent a phone number but has no order.", "", 0);
    }
  }
  if (queue.length === 0) {
    await queryDatabase(
      `insert into missed_order_scans (id, finished_at) values (1, now())
       on conflict (id) do update set finished_at = now()`
    );
  }

  // Second looks only once every chat has its first read, so the slow model
  // never holds up the fast one.
  toCheck.sort(secondLookOrder);
  const { checked, note: checkNote } =
    queue.length === 0 && !stopped ? await secondLook(toCheck, keys, started + budgetMs, started) : { checked: 0, note: null };
  return {
    read,
    remaining: queue.length,
    stopped,
    waitMs: queue.length > 0 ? Math.max(0, resumeAt - Date.now()) : 0,
    checked,
    toCheck: toCheck.length,
    checkNote,
  };
}

// Takes chats off the front of `toCheck` as they are done. Any failure (slow
// queue, limit, outage) just ends the round: the first read stays on the page
// and the chat is tried again next scan.
type ToCheck = Candidate & { verdict: string; readTs: number };

async function secondLook(
  toCheck: ToCheck[],
  keys: string[],
  endAt: number,
  now: number
): Promise<{ checked: number; note: string | null }> {
  let checked = 0;
  let failed = false;
  let note: string | null = null;
  const options: ReadOptions = { model: CHECK_MODEL, deadlineMs: CHECK_CALL_MS, tries: CHECK_TRIES };
  const worker = async () => {
    while (toCheck.length > 0 && !failed && Date.now() + CHECK_CALL_MS + 3_000 < endAt) {
      const batch = toCheck.splice(0, BATCH_SIZE);
      try {
        const transcripts = await loadTranscripts(batch, now);
        const reads = await readWithGemini(batch, transcripts, keys, options);
        for (const c of batch) {
          const answer = reads.get(c.key);
          // Skipped by the stronger model: the first read stands, and is not
          // asked about again until the customer writes more.
          await queryDatabase(
            `update missed_order_checks
                set verdict = coalesce($3, verdict), reason = coalesce($4, reason), quote = coalesce($5, quote),
                    checked_ts = read_ts, updated_at = now()
              where customer_key = $1 and read_ts = $2`,
            [c.key, c.readTs, answer ? finalVerdict(answer, c) : null, answer?.reason ?? null, answer?.quote ?? null]
          );
          checked++;
        }
      } catch (error) {
        toCheck.unshift(...batch);
        failed = true;
        if (!(error instanceof StopScan || error instanceof PauseScan)) throw error;
        console.warn(`[missed-orders] second look stopped: ${error.message}`);
        note = error instanceof StopScan && /limit is used up/.test(error.message)
          ? "The stronger model's free limit for today is used up; the rest are double-checked tomorrow."
          : "The stronger model is busy right now; the rest are double-checked in a later scan.";
      }
    }
  };
  if (keys.length > 0) await Promise.all(Array.from({ length: CHECK_CONCURRENCY }, worker));
  return { checked, note };
}

export async function countAgreedMissedOrders(): Promise<number> {
  if (!usingSupabase) return 0;
  await ensureMissedOrderSchema();
  const { rows } = await queryDatabase<{ count: number }>(
    `select count(*)::int as count
       from missed_order_checks c
      where c.verdict = 'agreed'
        and c.last_inbound_ts > $1 and c.last_inbound_ts > c.cleared_ts
        and not exists (
          select 1 from orders o
           where o.created_at > to_timestamp(c.since_ts / 1000.0) + interval '1 second'
             and (c.phone_keys ? right(regexp_replace(o.phone_number, '\\D', '', 'g'), 9)
               or c.phone_keys ? right(regexp_replace(coalesce(o.phone_2, ''), '\\D', '', 'g'), 9)))
        and not exists (
          select 1 from chat_states s
           where s.state = 'SHIPPED' and c.chat_ids ? s.chat_id
             and s.updated_at > to_timestamp(c.since_ts / 1000.0) + interval '1 second')`,
    [Date.now() - WINDOW_MS]
  );
  return Number(rows[0]?.count ?? 0);
}

export async function listMissedOrders(): Promise<{ items: MissedOrder[]; lastScan: string | null }> {
  if (!usingSupabase) return { items: [], lastScan: null };
  await ensureMissedOrderSchema();
  // Orders are checked again here, so someone booked since the last scan is
  // gone straight away. The extra second absorbs since_ts being whole
  // milliseconds of the very order it came from.
  const [items, scan] = await Promise.all([
    queryDatabase(
      `select c.customer_key, c.chat_id, c.name, c.phone_key, c.verdict, c.reason, c.quote,
              c.sent_phone, c.ordered_before, c.last_inbound_ts,
              c.checked_ts > 0 and c.checked_ts >= c.read_ts as double_checked
         from missed_order_checks c
        where c.verdict = any($1::text[])
          and c.last_inbound_ts > $2 and c.last_inbound_ts > c.cleared_ts
          and not exists (
            select 1 from orders o
             where o.created_at > to_timestamp(c.since_ts / 1000.0) + interval '1 second'
               and (c.phone_keys ? right(regexp_replace(o.phone_number, '\\D', '', 'g'), 9)
                 or c.phone_keys ? right(regexp_replace(coalesce(o.phone_2, ''), '\\D', '', 'g'), 9)))
          and not exists (
            select 1 from chat_states s
             where s.state = 'SHIPPED' and c.chat_ids ? s.chat_id
               and s.updated_at > to_timestamp(c.since_ts / 1000.0) + interval '1 second')
        order by c.sent_phone desc, c.last_inbound_ts desc`,
      [[...SHOWN_VERDICTS], Date.now() - WINDOW_MS]
    ),
    queryDatabase<{ finished_at: string }>("select finished_at from missed_order_scans where id = 1"),
  ]);
  return {
    items: items.rows.map((r) => ({ ...r, last_inbound_ts: Number(r.last_inbound_ts) }) as MissedOrder),
    lastScan: scan.rows[0]?.finished_at ?? null,
  };
}

// Cleared people stay gone until they write again; what they said before this
// moment is never counted a second time. `undo` puts them back.
export async function clearMissedOrder(customerKey: string, undo = false): Promise<boolean> {
  if (!usingSupabase) return false;
  await ensureMissedOrderSchema();
  const { rowCount } = await queryDatabase(
    "update missed_order_checks set cleared_ts = $2, updated_at = now() where customer_key = $1",
    [customerKey, undo ? 0 : Date.now()]
  );
  return rowCount > 0;
}
