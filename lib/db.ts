import { Pool, types } from "pg";
import type { PoolClient } from "pg";
import { randomUUID } from "crypto";
import type {
  AdSpend,
  AlertKind,
  BankPaymentStatus,
  BusinessSettings,
  ChatState,
  ChatStateValue,
  CustomerAlert,
  CourierRemittance,
  CourierWebhookEvent,
  DeliveryAttempt,
  DeliveryCallStatus,
  DeliveryEvent,
  DeliveryEventStatus,
  NewOrder,
  NewProduct,
  Order,
  OrderStatus,
  Product,
  SalesAccount,
  SellerSettlement,
  SellerSettlementLine,
  ShippingManifest,
  TrackingEvent,
  TrackingHealth,
  TrackingNotificationJob,
} from "./types";
import type { CourierInvoiceLine, ParsedCourierInvoice } from "./remittance-invoice";
import type { ChargeSample, LatestInvoiceTotals, OutstandingParcel } from "./payout-estimate.ts";
import {
  courierCancelReason,
  isTerminalDeliveryStatus,
  orderStatusForDeliveryEvent,
  reopensReturnedOrder,
  RETURN_RECHECK_DAYS,
  TERMINAL_DELIVERY_STATUSES,
} from "./delivery-events.ts";
import type { LiveTotals } from "./metrics.ts";
import { getTenantSession, requireTenantSession } from "./tenant-context.ts";
import { authorizedTenantSchema } from "./tenants.ts";
import { markSchemaCurrent, schemaIsCurrent } from "./schema-once.ts";
import { SELF_DELIVERY_COURIER, isSelfDelivery, selfDeliveryWaybill } from "./self-delivery.ts";

// Data layer. Connects directly to Postgres (Supabase) when DATABASE_URL is set,
// otherwise falls back to an in-memory store so the dashboard works before the
// database is provisioned. In-memory data is lost on server restart.
//
// Type parsers keep the shapes identical to what the app expects:
//   numeric (money)  -> JS number, so price math never becomes string concat
//   timestamptz      -> ISO string, matching the previous Supabase-JS behaviour
types.setTypeParser(1700, (v) => (v === null ? null : parseFloat(v)));
const toIso = (v: string | null) => (v === null ? null : new Date(v).toISOString());
types.setTypeParser(1184, toIso); // timestamptz
types.setTypeParser(1114, toIso); // timestamp
types.setTypeParser(1082, (v) => v); // date -> keep as "YYYY-MM-DD" string

const DATABASE_URL = process.env.DATABASE_URL;
export const usingSupabase = Boolean(DATABASE_URL);

// Survive Next.js dev-server hot reloads (one pool, one set of fallback maps).
const g = globalThis as unknown as {
  __cyborgTenantPools?: Map<string, Pool>;
  __cyborgOrders?: Map<string, Order>;
  __cyborgManifests?: Map<string, ShippingManifest>;
  __cyborgChatStates?: Map<string, ChatState>;
  __cyborgSettings?: BusinessSettings;
  __cyborgProducts?: Map<string, Product>;
  __cyborgTrackingEvents?: TrackingEvent[];
  __cyborgAdSpend?: Map<string, number>;
  __cyborgOrderSeq?: number; // in-memory running number for short order refs
  __orderNoReady?: Set<string>;
  __orderSafetyReady?: Set<string>;
  __cyborgAlerts?: Map<string, CustomerAlert>; // in-memory customer-alert log
  __alertsReady?: Set<string>;
  __cyborgOrderLocks?: Map<string, Promise<void>>;
  __cyborgTrackingSyncRunning?: Set<string>;
  __cyborgWebhookEvents?: Map<string, CourierWebhookEvent>;
  __cyborgNotificationJobs?: Map<string, TrackingNotificationJob>;
  __cyborgDeliveryEvents?: Map<string, DeliveryEvent>;
  __cyborgDeliveryAttempts?: Map<string, DeliveryAttempt>;
  __trackingOpsReady?: Set<string>;
  __cyborgRemittances?: Map<string, CourierRemittance>;
  __cyborgRemittanceFiles?: Map<string, { data: Buffer; filename: string; mime: string }>;
  __remittancesReady?: Set<string>;
  __salesAccountsReady?: Set<string>;
  __cyborgSalesAccounts?: Map<string, SalesAccount>;
  __cyborgSellerSettlements?: Map<string, SellerSettlement>;
  __cyborgSellerSettlementLines?: Map<string, SellerSettlementLine[]>;
  __cyborgRemittanceLines?: Array<SellerSettlementLine & { sales_account_id: string; settled: boolean }>;
};

const tenantPools = (g.__cyborgTenantPools ??= new Map<string, Pool>());

async function activePool(): Promise<Pool> {
  if (!DATABASE_URL) throw new Error("Database is not configured");
  const { tenantId, userId } = await requireTenantSession();
  const schema = await authorizedTenantSchema(tenantId, userId);
  let tenantPool = tenantPools.get(tenantId);
  if (tenantPool) return tenantPool;
  if (!/^(public|tenant_[a-f0-9]{32})$/.test(schema)) throw new Error("Invalid tenant schema");
  tenantPool = new Pool({
    connectionString: DATABASE_URL,
    ssl: { rejectUnauthorized: false },
    options: `-c search_path=${schema},public`,
    max: 5,
    connectionTimeoutMillis: 5_000,
    query_timeout: 10_000,
    statement_timeout: 10_000,
    idle_in_transaction_session_timeout: 15_000,
  });
  tenantPools.set(tenantId, tenantPool);
  return tenantPool;
}

// A tenant-selecting facade preserves the existing data-layer API. Every
// standalone query and transaction resolves its pool from the signed session
// (or an explicit withTenant context for webhooks/cron jobs).
const pool: Pool | null = DATABASE_URL
  ? ({
      query: (...args: Parameters<Pool["query"]>) => activePool().then((selected) => selected.query(...args)),
      connect: () => activePool().then((selected) => selected.connect()),
    } as unknown as Pool)
  : null;

// Either the pool or a single checked-out client mid-transaction. Data functions
// take an optional executor so a caller can thread several writes through one
// BEGIN/COMMIT; default to the pool for standalone, auto-committed queries.
type Queryable = Pick<Pool, "query">;

// Narrow escape hatch for bounded feature modules that share this pool. New
// domains (CRM, attention, AI agent) keep their queries out of this already
// large operational data file while still reusing one hot-reload-safe pool.
export async function queryDatabase<T extends Record<string, unknown> = Record<string, unknown>>(
  text: string,
  values: unknown[] = []
): Promise<{ rows: T[]; rowCount: number }> {
  if (!pool) throw new Error("Database is not configured");
  const result = await pool.query(text, values);
  return { rows: result.rows as T[], rowCount: result.rowCount ?? 0 };
}

// Run `fn` inside a single Postgres transaction. In memory-fallback mode (no
// pool) there is nothing to transact, so it just runs the body with a null
// executor and the data functions hit their in-memory maps as usual.
export async function withTransaction<T>(
  fn: (db: Queryable | null) => Promise<T>
): Promise<T> {
  if (!pool) return fn(null);
  const client: PoolClient = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

const memOrders = (g.__cyborgOrders ??= new Map<string, Order>());
const memManifests = (g.__cyborgManifests ??= new Map<string, ShippingManifest>());
const memChatStates = (g.__cyborgChatStates ??= new Map<string, ChatState>());
const memProducts = (g.__cyborgProducts ??= new Map<string, Product>());
const memTrackingEvents = (g.__cyborgTrackingEvents ??= []);
const memAdSpend = (g.__cyborgAdSpend ??= new Map<string, number>()); // day -> Rs.
const memAlerts = (g.__cyborgAlerts ??= new Map<string, CustomerAlert>());
const memOrderLocks = (g.__cyborgOrderLocks ??= new Map<string, Promise<void>>());
const memRemittances = (g.__cyborgRemittances ??= new Map<string, CourierRemittance>());
const memRemittanceFiles = (g.__cyborgRemittanceFiles ??= new Map());
const memWebhookEvents = (g.__cyborgWebhookEvents ??= new Map<string, CourierWebhookEvent>());
const memNotificationJobs = (g.__cyborgNotificationJobs ??= new Map<string, TrackingNotificationJob>());
const memDeliveryEvents = (g.__cyborgDeliveryEvents ??= new Map<string, DeliveryEvent>());
const memDeliveryAttempts = (g.__cyborgDeliveryAttempts ??= new Map<string, DeliveryAttempt>());
const DEFAULT_SALES_ACCOUNT_ID = "00000000-0000-4000-8000-000000000001";
const SISTER_SALES_ACCOUNT_ID = "00000000-0000-4000-8000-000000000002";
const memSalesAccounts = (g.__cyborgSalesAccounts ??= new Map<string, SalesAccount>());
const memSellerSettlements = (g.__cyborgSellerSettlements ??= new Map<string, SellerSettlement>());
const memSellerSettlementLines = (g.__cyborgSellerSettlementLines ??= new Map<string, SellerSettlementLine[]>());
const memRemittanceLines = (g.__cyborgRemittanceLines ??= []);

function seedMemSalesAccounts(): void {
  const now = new Date().toISOString();
  if (!memSalesAccounts.has(DEFAULT_SALES_ACCOUNT_ID)) {
    memSalesAccounts.set(DEFAULT_SALES_ACCOUNT_ID, {
      id: DEFAULT_SALES_ACCOUNT_ID, name: "My business", code: "OWN", color: "#2f855a",
      is_default: true, active: true, created_at: now,
    });
  }
  if (!memSalesAccounts.has(SISTER_SALES_ACCOUNT_ID)) {
    memSalesAccounts.set(SISTER_SALES_ACCOUNT_ID, {
      id: SISTER_SALES_ACCOUNT_ID, name: "Sister", code: "SISTER", color: "#7c3aed",
      is_default: false, active: true, created_at: now,
    });
  }
}

const DEFAULT_SETTINGS: BusinessSettings = {
  bank_cash: 0,
  stock_units: 0,
  stock_unit_cost: 155.83,
  business_name: "Daily Cart",
  business_address: "",
  business_phone_1: "",
  business_phone_2: "",
  order_prefix: "DC",
  templates: {},
  courier_cost_base: 350,
  courier_return_cost: 200,
  courier_cost_overrides: {},
  gemini_api_key: "",
};

// --- Orders ------------------------------------------------------------------

// Idempotently make sure the short-order-number schema exists (sequence + the
// order_no / order_prefix columns). Runs once per process — matches the app's
// existing self-migration pattern so a fresh DB works without a manual schema run.
async function ensureOrderSafetySchema(db: Queryable): Promise<void> {
  const tenantId = (await requireTenantSession()).tenantId;
  const ready = (g.__orderSafetyReady ??= new Set());
  if (ready.has(tenantId)) return;
  if (await schemaIsCurrent(db, "order-safety", ensureOrderSafetySchema)) {
    ready.add(tenantId);
    return;
  }
  await db.query(`create table if not exists sales_accounts (
    id uuid primary key default gen_random_uuid(), name varchar(120) not null,
    code varchar(20) not null unique, color varchar(20) not null default '#6b7280',
    is_default boolean not null default false, active boolean not null default true,
    created_at timestamptz not null default now()
  )`);
  await db.query("create unique index if not exists uq_sales_accounts_default on sales_accounts(is_default) where is_default");
  await db.query(
    `insert into sales_accounts (id,name,code,color,is_default) values
      ($1,'My business','OWN','#2f855a',true), ($2,'Sister','SISTER','#7c3aed',false)
     on conflict (id) do nothing`,
    [DEFAULT_SALES_ACCOUNT_ID, SISTER_SALES_ACCOUNT_ID]
  );
  await db.query("alter table orders add column if not exists sales_account_id uuid references sales_accounts(id)");
  await db.query("update orders set sales_account_id = $1 where sales_account_id is null", [DEFAULT_SALES_ACCOUNT_ID]);
  await db.query("alter table orders alter column sales_account_id set default '00000000-0000-4000-8000-000000000001'");
  await db.query("alter table orders alter column sales_account_id set not null");
  await db.query("create index if not exists idx_orders_sales_account on orders(sales_account_id, created_at desc)");
  await db.query("alter table orders add column if not exists idempotency_key varchar");
  await db.query("alter table orders add column if not exists archived_at timestamptz");
  // Payment method replaced the old "zero the parcel with a full discount"
  // workaround; legacy rows default to cod, which is what they always were.
  await db.query(
    "alter table orders add column if not exists payment_method varchar not null default 'cod'"
  );
  // Whether a bank transfer's money arrived: paid | unpaid | null = not checked.
  await db.query("alter table orders add column if not exists bank_payment_status varchar");
  await db.query("alter table orders add column if not exists bank_checked_at timestamptz");
  await db.query(
    "create index if not exists idx_orders_bank_transfer on orders(created_at desc) where payment_method = 'bank_transfer'"
  );
  await db.query(
    "alter table orders add column if not exists replaces_order_id uuid references orders(id) on delete set null"
  );
  await db.query(
    "create index if not exists idx_orders_replaces on orders(replaces_order_id) where replaces_order_id is not null"
  );
  await db.query(
    "create unique index if not exists uq_orders_idempotency_key on orders(idempotency_key) where idempotency_key is not null"
  );
  await db.query(
    "create unique index if not exists uq_shipping_manifests_order on shipping_manifests(order_id)"
  );
  // Cancelling after booking: when and why, so the audit trail survives.
  await db.query("alter table orders add column if not exists cancelled_at timestamptz");
  await db.query("alter table orders add column if not exists cancel_reason varchar not null default ''");
  // When the operator confirmed this order's invoice came out of the printer,
  // so the next batch is "everything not printed yet" instead of a date hunt.
  await db.query("alter table orders add column if not exists invoice_printed_at timestamptz");
  // When it last went to the print dialog, so a batch nobody confirmed still
  // shows up in print history instead of being forgotten.
  await db.query("alter table orders add column if not exists invoice_sent_at timestamptz");
  // Short-lived claim stamp while an external courier booking HTTP call is in
  // flight, so bookOrderOnce never holds an open Postgres transaction across I/O.
  await db.query("alter table orders add column if not exists booking_claimed_at timestamptz");
  await db.query(
    "create index if not exists idx_orders_unprinted on orders(created_at) where invoice_printed_at is null and order_status = 'booked'"
  );
  // Print history reads the latest printed batches newest-first.
  await db.query(
    "create index if not exists idx_orders_printed on orders(invoice_printed_at desc) where invoice_printed_at is not null"
  );
  // The invoice printer reads one day/range at a time; without this every
  // batch scans the whole table to find it.
  await db.query("create index if not exists idx_orders_created on orders(created_at desc)");
  await markSchemaCurrent(db, "order-safety", ensureOrderSafetySchema);
  ready.add(tenantId);
}

async function ensureOrderNoSchema(db: Queryable): Promise<void> {
  await ensureOrderSafetySchema(db);
  const tenantId = (await requireTenantSession()).tenantId;
  const ready = (g.__orderNoReady ??= new Set());
  if (ready.has(tenantId)) return;
  if (await schemaIsCurrent(db, "order-no", ensureOrderNoSchema)) {
    ready.add(tenantId);
    return;
  }
  await db.query("create sequence if not exists order_number_seq start 1001");
  await db.query("alter table orders add column if not exists order_no varchar");
  await db.query(
    "alter table business_settings add column if not exists order_prefix varchar not null default 'DC'"
  );
  // Courier-cost columns power the real-profit numbers; add them here so a DB
  // created before the profit brain existed self-heals on first settings read.
  await db.query(
    "alter table business_settings add column if not exists courier_cost_base numeric not null default 350"
  );
  await db.query(
    "alter table business_settings add column if not exists courier_return_cost numeric not null default 200"
  );
  await db.query(
    "alter table business_settings add column if not exists courier_cost_overrides jsonb not null default '{}'::jsonb"
  );
  // getSettings also reads these; older DBs created before they existed would
  // fail the SELECT, so self-heal them here too (idempotent).
  await db.query(
    "alter table business_settings add column if not exists templates jsonb not null default '{}'::jsonb"
  );
  await db.query(
    "alter table business_settings add column if not exists business_name varchar not null default ''"
  );
  await db.query(
    "alter table business_settings add column if not exists business_address varchar not null default ''"
  );
  await db.query(
    "alter table business_settings add column if not exists business_phone_1 varchar not null default ''"
  );
  await db.query(
    "alter table business_settings add column if not exists business_phone_2 varchar not null default ''"
  );
  await db.query(
    "alter table business_settings add column if not exists gemini_api_key varchar not null default ''"
  );
  await markSchemaCurrent(db, "order-no", ensureOrderNoSchema);
  ready.add(tenantId);
}

// Next short reference: "<prefix>-<running number>", e.g. "DC-1001". The prefix
// comes from business_settings; the number from the atomic Postgres sequence.
async function nextOrderNo(db: Queryable): Promise<string> {
  const settings = await db.query("select order_prefix from business_settings where id = 1");
  const prefix = (settings.rows[0]?.order_prefix as string) || "DC";
  const { rows } = await db.query("select nextval('order_number_seq') as n");
  return `${prefix}-${rows[0].n}`;
}

export async function listSalesAccounts(activeOnly = true): Promise<SalesAccount[]> {
  if (pool) {
    await ensureOrderSafetySchema(pool);
    const { rows } = await pool.query(
      `select * from sales_accounts where ($1::boolean = false or active = true)
       order by is_default desc, created_at asc`,
      [activeOnly]
    );
    return rows as SalesAccount[];
  }
  seedMemSalesAccounts();
  return [...memSalesAccounts.values()].filter((account) => !activeOnly || account.active);
}

export async function renameSalesAccount(id: string, name: string): Promise<SalesAccount | null> {
  const clean = name.trim().slice(0, 120);
  if (!clean) throw new Error("Account name is required");
  if (pool) {
    await ensureOrderSafetySchema(pool);
    const { rows } = await pool.query(
      "update sales_accounts set name = $1 where id = $2 returning *",
      [clean, id]
    );
    return (rows[0] as SalesAccount | undefined) ?? null;
  }
  seedMemSalesAccounts();
  const account = memSalesAccounts.get(id);
  if (!account) return null;
  const updated = { ...account, name: clean };
  memSalesAccounts.set(id, updated);
  return updated;
}

export async function updateOrderSalesAccount(id: string, salesAccountId: string): Promise<Order> {
  if (pool) {
    await ensureOrderSafetySchema(pool);
    return withTransaction(async (db) => {
      const account = await db!.query("select id from sales_accounts where id = $1 and active = true", [salesAccountId]);
      if (!account.rows[0]) throw new Error("Sales account not found");
      const current = await db!.query("select * from orders where id = $1 for update", [id]);
      const order = current.rows[0] as Order | undefined;
      if (!order) throw new Error("Order not found");
      if (order.remitted_at) throw new Error("A remitted order's sales account cannot be changed");
      const own = await db!.query(
        `select 1 from shipping_manifests m, sales_accounts a
          where m.order_id = $1 and m.courier_name = $2 and a.id = $3 and not a.is_default`,
        [id, SELF_DELIVERY_COURIER, salesAccountId]
      );
      if (own.rows[0]) throw new Error("An order you deliver yourself cannot be changed to another seller");
      const { rows } = await db!.query(
        "update orders set sales_account_id = $1 where id = $2 returning *",
        [salesAccountId, id]
      );
      return rows[0] as Order;
    });
  }
  seedMemSalesAccounts();
  const order = memOrders.get(id);
  if (!order) throw new Error("Order not found");
  if (!memSalesAccounts.has(salesAccountId)) throw new Error("Sales account not found");
  if (order.remitted_at) throw new Error("A remitted order's sales account cannot be changed");
  if (
    !memSalesAccounts.get(salesAccountId)!.is_default &&
    [...memManifests.values()].some((m) => m.order_id === id && isSelfDelivery(m))
  ) {
    throw new Error("An order you deliver yourself cannot be changed to another seller");
  }
  const updated = { ...order, sales_account_id: salesAccountId };
  memOrders.set(id, updated);
  return updated;
}

export async function createOrder(
  input: NewOrder,
  db: Queryable | null = pool,
  idempotencyKey: string | null = null
): Promise<Order> {
  if (db) {
    await ensureOrderNoSchema(db);
    if (idempotencyKey) {
      const prior = await db.query("select * from orders where idempotency_key = $1", [idempotencyKey]);
      if (prior.rows[0]) return prior.rows[0] as Order;
    }
    const order_no = await nextOrderNo(db);
    const { rows } = await db.query(
      `insert into orders
         (order_no, sales_account_id, customer_name, phone_number, phone_2, raw_address, parsed_address, city, city_id, district,
          product_id, item_name, items, product_price, shipping_fee, discount, total_cod,
          payment_method, replaces_order_id, idempotency_key, order_status)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,'pending')
       on conflict (idempotency_key) where idempotency_key is not null do nothing
       returning *`,
      [
        order_no,
        input.sales_account_id || DEFAULT_SALES_ACCOUNT_ID,
        input.customer_name,
        input.phone_number,
        input.phone_2,
        input.raw_address,
        input.parsed_address,
        input.city,
        input.city_id,
        input.district,
        input.product_id,
        input.item_name,
        // pg serializes arrays as Postgres arrays — jsonb needs explicit JSON.
        input.items && input.items.length > 0 ? JSON.stringify(input.items) : null,
        input.product_price,
        input.shipping_fee,
        input.discount,
        input.total_cod,
        input.payment_method ?? "cod",
        input.replaces_order_id ?? null,
        idempotencyKey,
      ]
    );
    if (rows[0]) return rows[0] as Order;
    const existing = await db.query("select * from orders where idempotency_key = $1", [idempotencyKey]);
    if (!existing.rows[0]) throw new Error("Idempotent order creation failed");
    return existing.rows[0] as Order;
  }
  if (idempotencyKey) {
    const existing = [...memOrders.values()].find((o) => o.idempotency_key === idempotencyKey);
    if (existing) return existing;
  }
  const seq = (g.__cyborgOrderSeq = (g.__cyborgOrderSeq ?? 1000) + 1);
  const prefix = (g.__cyborgSettings ?? DEFAULT_SETTINGS).order_prefix || "DC";
  const order: Order = {
    ...input,
    sales_account_id: input.sales_account_id || DEFAULT_SALES_ACCOUNT_ID,
    id: randomUUID(),
    order_no: `${prefix}-${seq}`,
    order_status: "pending",
    payment_method: input.payment_method ?? "cod",
    replaces_order_id: input.replaces_order_id ?? null,
    remitted_at: null,
    idempotency_key: idempotencyKey,
    archived_at: null,
    created_at: new Date().toISOString(),
  };
  memOrders.set(order.id, order);
  return order;
}

async function withMemOrderLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const previous = memOrderLocks.get(id) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const tail = previous.then(() => gate);
  memOrderLocks.set(id, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (memOrderLocks.get(id) === tail) memOrderLocks.delete(id);
  }
}

// Archive instead of deleting business history. Booked parcels must first be
// returned/cancelled with the courier so they cannot disappear while in flight.
export async function archiveOrder(id: string): Promise<void> {
  const run = async (db: Queryable | null) => {
    const order = db
      ? ((await db.query("select * from orders where id = $1 for update", [id])).rows[0] as Order | undefined)
      : memOrders.get(id);
    if (!order) return;
    if (order.order_status === "booked") {
      throw new Error("Booked orders cannot be archived until they are delivered or returned");
    }
    if (order.order_status === "delivered" && !order.remitted_at) {
      throw new Error("Delivered orders cannot be archived until their COD payout is recorded");
    }
    const archivedAt = new Date().toISOString();
    if (db) await db.query("update orders set archived_at = $1 where id = $2", [archivedAt, id]);
    else memOrders.set(id, { ...order, archived_at: archivedAt });
  };
  if (pool) await withTransaction(run);
  else await withMemOrderLock(id, () => run(null));
}

export async function listOrders(includeArchived = false): Promise<Order[]> {
  if (pool) {
    await ensureOrderNoSchema(pool);
    const { rows } = await pool.query(
      `select * from orders
       where ($1::boolean or archived_at is null)
       order by created_at desc limit 200`,
      [includeArchived]
    );
    return rows as Order[];
  }
  return [...memOrders.values()]
    .filter((o) => includeArchived || !o.archived_at)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}

// Order columns the browser screens read. raw_address (the pasted chat text,
// often the widest column) and idempotency_key are never read back by a page.
const ORDER_SCREEN_COLUMNS = `id, sales_account_id, order_no, customer_name, phone_number, phone_2,
  parsed_address, city, city_id, district, product_id, item_name, items, product_price, shipping_fee,
  discount, total_cod, payment_method, bank_payment_status, replaces_order_id, order_status, remitted_at, remittance_id,
  archived_at, cancelled_at, cancel_reason, created_at, '' as raw_address`;

// The Orders screen: the newest `limit` orders for browsing history, plus
// every order that still needs work no matter how old — pending (to book),
// booked (in flight) and delivered-but-unpaid (to reconcile) — so paging the
// history can never hide an operational task. `total` lets the page say how
// much older history is left to load.
export async function listOrdersPage(limit: number): Promise<{ orders: Order[]; total: number }> {
  if (pool) {
    await ensureOrderNoSchema(pool);
    const [{ rows }, count] = await Promise.all([
      pool.query(
        `with recent as (
           select id from orders where archived_at is null order by created_at desc limit $1
         )
         select ${ORDER_SCREEN_COLUMNS}
           from orders
          where archived_at is null
            and (id in (select id from recent)
                 or order_status in ('pending', 'booked')
                 or (order_status = 'delivered' and remitted_at is null))
          order by created_at desc`,
        [limit]
      ),
      pool.query("select count(*)::int as total from orders where archived_at is null"),
    ]);
    return { orders: rows as Order[], total: (count.rows[0]?.total as number) ?? rows.length };
  }
  const live = [...memOrders.values()]
    .filter((o) => !o.archived_at)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  const recent = new Set(live.slice(0, limit).map((o) => o.id));
  const orders = live.filter(
    (o) =>
      recent.has(o.id) ||
      o.order_status === "pending" ||
      o.order_status === "booked" ||
      (o.order_status === "delivered" && !o.remitted_at)
  );
  return { orders, total: live.length };
}

// The Workspace and Broadcast screens: newest orders for risk/history checks,
// without the address blob nobody reads back.
export async function listOrdersLite(limit = 200): Promise<Order[]> {
  if (pool) {
    await ensureOrderNoSchema(pool);
    const { rows } = await pool.query(
      `select ${ORDER_SCREEN_COLUMNS} from orders
        where archived_at is null order by created_at desc limit $1`,
      [limit]
    );
    return rows as Order[];
  }
  return (await listOrders()).slice(0, limit);
}

// CRM, reporting and lifetime-metric queries must never inherit the 200-row
// operational screen cap — a capped feed makes cumulative counters (level
// progress, badges, monthly P&L) stall once the shop passes 200 orders.
// Archived orders are included because they remain part of the history.
export async function listAllOrders(): Promise<Order[]> {
  if (pool) {
    await ensureOrderNoSchema(pool);
    const { rows } = await pool.query("select * from orders order by created_at desc");
    return rows as Order[];
  }
  return [...memOrders.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
}

// listAllOrders without the free-text address and idempotency columns, which
// are about half of every row and never feed a metric. /api/metrics reads the
// whole table, so the trimmed width is directly less database egress.
export async function listAllOrdersForMetrics(): Promise<Order[]> {
  if (pool) {
    await ensureOrderNoSchema(pool);
    const { rows } = await pool.query(
      `select id, '' as sales_account_id, null::varchar as order_no, customer_name, phone_number,
              '' as phone_2, '' as city, null::int as city_id, district, product_id, item_name,
              items, product_price, shipping_fee, discount, total_cod, payment_method,
              bank_payment_status, null::uuid as replaces_order_id, order_status, remitted_at,
              null::uuid as remittance_id, null::timestamptz as archived_at, created_at,
              '' as raw_address, '' as parsed_address
         from orders order by created_at desc`
    );
    return rows as Order[];
  }
  return listAllOrders();
}

// Slim order projection for customer directory summaries: skips raw_address,
// parsed_address, items JSONB, and other unused operational fields (~65% narrower).
export async function listAllOrdersForCustomers(): Promise<Order[]> {
  if (pool) {
    await ensureOrderNoSchema(pool);
    const { rows } = await pool.query(
      `select id, sales_account_id, null::varchar as order_no, customer_name, phone_number, phone_2,
              '' as raw_address, '' as parsed_address, '' as city, null::int as city_id, '' as district,
              null::uuid as product_id, '' as item_name, null::jsonb as items,
              product_price, shipping_fee, discount, total_cod, payment_method, bank_payment_status,
              null::uuid as replaces_order_id, order_status, remitted_at, null::uuid as remittance_id,
              archived_at, created_at
         from orders order by created_at desc`
    );
    return rows as Order[];
  }
  return listAllOrders();
}

// Which of the given 9-digit phone keys have at least one order on file.
// Used by the 2.5-minute follow-up ticker so it never downloads the whole
// orders table just to build a Set of ordered phone keys.
export async function listOrderedPhoneKeys(phoneKeys: string[]): Promise<Set<string>> {
  const keys = [...new Set(phoneKeys.filter((k) => k.length === 9))];
  if (keys.length === 0) return new Set();
  if (pool) {
    const { rows } = await pool.query(
      `select distinct k
         from orders o,
              lateral unnest(array[
                right(regexp_replace(coalesce(o.phone_number, ''), '\\D', '', 'g'), 9),
                right(regexp_replace(coalesce(o.phone_2, ''), '\\D', '', 'g'), 9)
              ]) as k
        where k = any($1::text[])`,
      [keys]
    );
    return new Set(rows.map((r) => String(r.k)));
  }
  const wanted = new Set(keys);
  const found = new Set<string>();
  for (const order of memOrders.values()) {
    const k1 = order.phone_number.replace(/\D/g, "").slice(-9);
    const k2 = (order.phone_2 ?? "").replace(/\D/g, "").slice(-9);
    if (wanted.has(k1)) found.add(k1);
    if (wanted.has(k2)) found.add(k2);
  }
  return found;
}

// Cheap change marker for the data behind /api/metrics: row counts plus the
// newest xmin on orders/settlement events, and count + latest created_at on
// manifests (intermediate checkpoint updates touch shipping_manifests.xmin
// every 10m without changing anything computeMetrics reads).
export async function getMetricsDataVersion(): Promise<string | null> {
  if (!pool) return null;
  const { rows } = await pool.query(
    `select concat_ws('|',
       (select count(*) || ':' || coalesce(max(xmin::text::bigint), 0) from orders),
       (select count(*) || ':' || coalesce(extract(epoch from max(created_at))::bigint, 0) from shipping_manifests),
       (select count(*) || ':' || coalesce(max(xmin::text::bigint), 0) from tracking_events
         where outcome in ('delivered', 'returned', 'returned_to_ho'))
     ) as version`
  );
  return (rows[0]?.version as string) ?? null;
}

// The headline numbers behind /api/metrics, added up by Postgres so a dispatch
// shows at once without downloading the order history. `day` is a Colombo date.
export async function getMetricsLiveTotals(day: string): Promise<LiveTotals | null> {
  if (!pool) return null;
  const { rows } = await pool.query(
    `select count(*) filter (where order_status = 'delivered')::int as "delivered",
            count(*) filter (where order_status = 'returned')::int as "returned",
            count(*) filter (where order_status not in ('pending', 'cancelled'))::int as "totalPackages",
            coalesce(sum(total_cod) filter (where order_status = 'booked'), 0) as "cashInFlight",
            coalesce(sum(total_cod) filter (where order_status = 'delivered' and remitted_at is null), 0) as "awaitingPayout",
            count(*) filter (where order_status = 'delivered' and remitted_at is null)::int as "awaitingPayoutCount",
            (select count(*)::int from shipping_manifests m join orders o on o.id = m.order_id
              where o.order_status <> 'cancelled'
                and m.created_at >= $1::date::timestamp at time zone 'Asia/Colombo'
                and m.created_at < ($1::date + 1)::timestamp at time zone 'Asia/Colombo') as "shippedToday"
       from orders`,
    [day]
  );
  return rows[0] as LiveTotals;
}

export async function listCustomerOrders(phoneKeyValue: string): Promise<Order[]> {
  const key = phoneKeyValue.replace(/\D/g, "").slice(-9);
  if (key.length < 9) return [];
  if (pool) {
    await ensureOrderNoSchema(pool);
    const { rows } = await pool.query(
      `select * from orders
       where right(regexp_replace(coalesce(phone_number, ''), '\\D', '', 'g'), 9) = $1
          or right(regexp_replace(coalesce(phone_2, ''), '\\D', '', 'g'), 9) = $1
       order by created_at desc`,
      [key]
    );
    return rows as Order[];
  }
  return [...memOrders.values()]
    .filter(
      (order) =>
        order.phone_number.replace(/\D/g, "").slice(-9) === key ||
        order.phone_2.replace(/\D/g, "").slice(-9) === key
    )
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export interface OrderSearchHit {
  order: Order;
  tracking_id: string | null;
  courier_branch: string | null;
}

// Digits a phone-ish query should match on: "+94 77 123 4567", "0771234567"
// and "771234567" all become "771234567". Short fragments ("4567") stay as-is.
export function searchPhoneDigits(query: string): string {
  let digits = query.replace(/\D/g, "");
  if (digits.startsWith("94") && digits.length >= 11) digits = digits.slice(2);
  if (digits.startsWith("0") && digits.length >= 10) digits = digits.slice(1);
  return digits;
}

/**
 * Find orders by waybill, order number, customer name or phone across the
 * whole history (archived included), not just the page the Orders list has
 * loaded. Exact waybill / order-number matches come first, then newest.
 */
export async function searchOrders(query: string, limit = 25): Promise<OrderSearchHit[]> {
  const q = query.trim();
  if (q.length < 2) return [];
  const digits = searchPhoneDigits(q);
  const phoneLike = digits.length >= 4 ? `%${digits}%` : null;
  if (pool) {
    await ensureOrderNoSchema(pool);
    await ensureTrackingOpsSchema(pool);
    const { rows } = await pool.query(
      `select o.*, m.tracking_id as hit_tracking_id, m.courier_branch as hit_courier_branch
         from orders o
         left join shipping_manifests m on m.order_id = o.id
        where m.tracking_id ilike $1
           or o.order_no ilike $1
           or o.customer_name ilike $1
           or ($2::text is not null and (
                regexp_replace(coalesce(o.phone_number, ''), '\\D', '', 'g') like $2
             or regexp_replace(coalesce(o.phone_2, ''), '\\D', '', 'g') like $2))
        order by (upper(m.tracking_id) = upper($3) or upper(o.order_no) = upper($3)) desc,
                 o.created_at desc
        limit $4`,
      [`%${q}%`, phoneLike, q, limit]
    );
    return rows.map((row) => {
      const { hit_tracking_id, hit_courier_branch, ...order } = row as Order & {
        hit_tracking_id: string | null;
        hit_courier_branch: string | null;
      };
      return { order: order as Order, tracking_id: hit_tracking_id, courier_branch: hit_courier_branch };
    });
  }
  const needle = q.toLowerCase();
  const manifestByOrder = new Map([...memManifests.values()].map((m) => [m.order_id, m]));
  const exact = (o: Order) => {
    const m = manifestByOrder.get(o.id);
    return m?.tracking_id.toLowerCase() === needle || (o.order_no ?? "").toLowerCase() === needle;
  };
  return [...memOrders.values()]
    .filter((o) => {
      const m = manifestByOrder.get(o.id);
      return (
        (m?.tracking_id ?? "").toLowerCase().includes(needle) ||
        (o.order_no ?? "").toLowerCase().includes(needle) ||
        o.customer_name.toLowerCase().includes(needle) ||
        (phoneLike !== null &&
          (o.phone_number.replace(/\D/g, "").includes(digits) ||
            (o.phone_2 ?? "").replace(/\D/g, "").includes(digits)))
      );
    })
    .sort((a, b) => Number(exact(b)) - Number(exact(a)) || b.created_at.localeCompare(a.created_at))
    .slice(0, limit)
    .map((order) => {
      const m = manifestByOrder.get(order.id);
      return { order, tracking_id: m?.tracking_id ?? null, courier_branch: m?.courier_branch ?? null };
    });
}

export async function listPendingOrders(): Promise<Order[]> {
  if (pool) {
    await ensureOrderNoSchema(pool);
    const { rows } = await pool.query(
      "select * from orders where archived_at is null and order_status = 'pending' order by created_at asc"
    );
    return rows as Order[];
  }
  return [...memOrders.values()]
    .filter((order) => !order.archived_at && order.order_status === "pending")
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

export async function getOrder(
  id: string,
  db: Queryable | null = pool
): Promise<Order | null> {
  if (db) {
    const { rows } = await db.query("select * from orders where id = $1", [id]);
    return (rows[0] as Order) ?? null;
  }
  return memOrders.get(id) ?? null;
}

// How many units of stock a status implies are OUT of the shed.
// pending: still on the shelf. booked: riding with the courier. delivered: sold.
// returned: physically back on the shelf.
const STOCK_OUT: Record<OrderStatus, number> = {
  pending: 0,
  booked: 1,
  delivered: 1,
  returned: 0,
  cancelled: 0, // never left the shop
};

export async function updateOrderStatus(
  id: string,
  status: OrderStatus,
  db?: Queryable | null
): Promise<void> {
  // Standalone transitions create their own transaction/mutex. Callers already
  // holding an order transaction pass its executor explicitly.
  if (db === undefined) {
    if (pool) return withTransaction((tx) => updateOrderStatus(id, status, tx));
    return withMemOrderLock(id, () => updateOrderStatus(id, status, null));
  }
  const order = db
    ? (((await db.query("select * from orders where id = $1 for update", [id])).rows[0] as Order) ?? null)
    : await getOrder(id, null);
  if (!order) throw new Error("Order not found");
  const oldStatus = order.order_status;

  // Moving off "cancelled" (undo) clears the cancellation stamp with it.
  const clearCancel = oldStatus === "cancelled" && status !== "cancelled";
  if (db) {
    await db.query(
      clearCancel
        ? "update orders set order_status = $1, cancelled_at = null, cancel_reason = '' where id = $2"
        : "update orders set order_status = $1 where id = $2",
      [status, id]
    );
  } else {
    memOrders.set(id, {
      ...order,
      order_status: status,
      ...(clearCancel ? { cancelled_at: null, cancel_reason: "" } : {}),
    });
  }

  // Keep the products' physical stock in sync with where the parcel is.
  // Multi-product orders move each line item by its quantity; legacy orders
  // fall back to the single product_id (one unit).
  if (oldStatus !== status) {
    const delta = STOCK_OUT[oldStatus] - STOCK_OUT[status];
    if (delta !== 0) {
      if (order.items && order.items.length > 0) {
        for (const item of order.items) {
          if (item.product_id && item.qty > 0) {
            await adjustProductStock(item.product_id, delta * item.qty, db);
          }
        }
      } else if (order.product_id) {
        await adjustProductStock(order.product_id, delta, db);
      }
    }
  }
}

// A status the operator picked by hand. For a courier parcel that is only the
// status (and its stock). A self-delivered parcel has no courier to report the
// outcome or pay out later, so picking it also records when it was settled and
// that the cash is in. Picking another status takes that record back, so a
// wrong tap leaves nothing behind in the reports.
export async function setOrderStatusByHand(id: string, status: OrderStatus): Promise<void> {
  const settled = status === "delivered" || status === "returned";
  const checkpoint = status === "delivered" ? "Delivered by you" : "Not accepted, brought back by you";
  if (pool) {
    await ensureOrderNoSchema(pool);
    await ensureRemittanceSchema(pool);
    return withTransaction(async (tx) => {
      const db = tx!;
      const order = (await db.query("select * from orders where id = $1 for update", [id])).rows[0] as Order | undefined;
      if (!order) throw new Error("Order not found");
      const manifest = (await db.query("select * from shipping_manifests where order_id = $1 limit 1", [id]))
        .rows[0] as ShippingManifest | undefined;
      if (!isSelfDelivery(manifest)) return updateOrderStatus(id, status, db);
      if (order.order_status === status) return; // a second tap keeps the first time
      await updateOrderStatus(id, status, db);
      await db.query("update orders set remitted_at = case when $2::boolean then now() end where id = $1", [
        id,
        status === "delivered",
      ]);
      await db.query("delete from tracking_events where order_id = $1 and outcome in ('delivered', 'returned')", [id]);
      if (settled) await addTrackingEvent(id, checkpoint, status, db);
      if (status === "pending") {
        // Off the delivery round: drop our waybill so it can go by courier, and
        // the old label's stamps so the new label is printed and scanned.
        await db.query("delete from shipping_manifests where id = $1", [manifest!.id]);
        const stamps = ["invoice_printed_at", "invoice_sent_at", "shipped_at"].filter((column) => column in order);
        if (stamps.length > 0) {
          await db.query(`update orders set ${stamps.map((column) => `${column} = null`).join(", ")} where id = $1`, [id]);
        }
      }
    });
  }
  return withMemOrderLock(id, async () => {
    const order = memOrders.get(id);
    if (!order) throw new Error("Order not found");
    const manifest = [...memManifests.values()].find((m) => m.order_id === id);
    if (!isSelfDelivery(manifest)) return updateOrderStatus(id, status, null);
    if (order.order_status === status) return;
    await updateOrderStatus(id, status, null);
    memOrders.set(id, {
      ...memOrders.get(id)!,
      remitted_at: status === "delivered" ? new Date().toISOString() : null,
      ...(status === "pending" ? { invoice_printed_at: null, invoice_sent_at: null } : {}),
    });
    for (let i = memTrackingEvents.length - 1; i >= 0; i--) {
      const event = memTrackingEvents[i];
      if (event.order_id === id && (event.outcome === "delivered" || event.outcome === "returned")) {
        memTrackingEvents.splice(i, 1);
      }
    }
    if (settled) await addTrackingEvent(id, checkpoint, status, null);
    if (status === "pending") memManifests.delete(manifest!.id);
  });
}

export class OrderCancelConflictError extends Error {}

// The customer called it off after booking (or a duplicate slipped through).
// Only orders that have not left the shop can be cancelled here: a parcel the
// courier already picked up comes back through the normal return flow. Stock
// goes back on the shelf via updateOrderStatus.
export async function cancelOrder(id: string, reason: string): Promise<Order> {
  const cleanReason = reason.trim().slice(0, 200);
  const run = async (db: Queryable | null): Promise<Order> => {
    const order = db
      ? (((await db.query("select * from orders where id = $1 for update", [id])).rows[0] as Order) ?? null)
      : await getOrder(id, null);
    if (!order) throw new Error("Order not found");
    if (order.order_status !== "pending" && order.order_status !== "booked") {
      throw new OrderCancelConflictError(`A ${order.order_status} order cannot be cancelled`);
    }
    if (order.remitted_at) throw new OrderCancelConflictError("A remitted order cannot be cancelled");
    await updateOrderStatus(id, "cancelled", db);
    const cancelledAt = new Date().toISOString();
    if (db) {
      const { rows } = await db.query(
        "update orders set cancelled_at = $1, cancel_reason = $2 where id = $3 returning *",
        [cancelledAt, cleanReason, id]
      );
      return rows[0] as Order;
    }
    const updated: Order = {
      ...memOrders.get(id)!,
      cancelled_at: cancelledAt,
      cancel_reason: cleanReason,
    };
    memOrders.set(id, updated);
    return updated;
  };
  if (pool) {
    await ensureOrderNoSchema(pool);
    return withTransaction(run);
  }
  return withMemOrderLock(id, () => run(null));
}

export type BankTransferOrder = Pick<
  Order,
  | "id" | "order_no" | "customer_name" | "phone_number" | "phone_2" | "item_name" | "items"
  | "product_price" | "shipping_fee" | "discount" | "order_status" | "payment_method"
  | "bank_payment_status" | "bank_checked_at" | "created_at"
> & { tracking_id: string | null };

// Every bank-transfer order still to settle (not checked, or marked not paid),
// plus the latest `paidLimit` that are paid, newest first. A cancelled order
// only matters here when the customer had already paid for it.
export async function listBankTransferOrders(paidLimit = 300): Promise<BankTransferOrder[]> {
  if (pool) {
    await ensureOrderNoSchema(pool);
    const { rows } = await pool.query(
      `with bank as (
         select o.id, o.order_no, o.customer_name, o.phone_number, o.phone_2, o.item_name, o.items,
                o.product_price, o.shipping_fee, o.discount, o.order_status, o.payment_method,
                o.bank_payment_status, o.bank_checked_at, o.created_at, m.tracking_id,
                row_number() over (
                  partition by o.bank_payment_status = 'paid' order by o.created_at desc
                ) as n
           from orders o
           left join shipping_manifests m on m.order_id = o.id
          where o.payment_method = 'bank_transfer' and o.archived_at is null
            and (o.order_status <> 'cancelled' or o.bank_payment_status = 'paid')
       )
       select id, order_no, customer_name, phone_number, phone_2, item_name, items, product_price,
              shipping_fee, discount, order_status, payment_method, bank_payment_status,
              bank_checked_at, created_at, tracking_id
         from bank
        where bank_payment_status is distinct from 'paid' or n <= $1
        order by created_at desc`,
      [paidLimit]
    );
    return rows as BankTransferOrder[];
  }
  const waybills = new Map([...memManifests.values()].map((m) => [m.order_id, m.tracking_id]));
  let paid = 0;
  return [...memOrders.values()]
    .filter((o) => o.payment_method === "bank_transfer" && !o.archived_at)
    .filter((o) => o.order_status !== "cancelled" || o.bank_payment_status === "paid")
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .filter((o) => o.bank_payment_status !== "paid" || ++paid <= paidLimit)
    .map((o) => ({ ...o, tracking_id: waybills.get(o.id) ?? null }));
}

// Record whether a bank transfer arrived (null = back to "not checked").
// Returns null when the order does not exist or is not a bank transfer.
export async function setBankPaymentStatus(
  id: string,
  status: BankPaymentStatus | null
): Promise<Pick<Order, "id" | "bank_payment_status" | "bank_checked_at"> | null> {
  if (pool) {
    await ensureOrderNoSchema(pool);
    const { rows } = await pool.query(
      `update orders
          set bank_payment_status = $2::varchar,
              bank_checked_at = case when $2::varchar is null then null else now() end
        where id = $1 and payment_method = 'bank_transfer'
        returning id, bank_payment_status, bank_checked_at`,
      [id, status]
    );
    return (rows[0] as Pick<Order, "id" | "bank_payment_status" | "bank_checked_at">) ?? null;
  }
  const order = memOrders.get(id);
  if (!order || order.payment_method !== "bank_transfer") return null;
  const stamp = { bank_payment_status: status, bank_checked_at: status ? new Date().toISOString() : null };
  memOrders.set(id, { ...order, ...stamp });
  return { id, ...stamp };
}

// Columns the invoice printer actually renders — no raw address, no
// idempotency key, no timeline/alerts/attempt feeds.
const INVOICE_ORDER_COLUMNS = `o.id, o.sales_account_id, o.order_no, o.customer_name, o.phone_number, o.phone_2,
  o.parsed_address, o.city, o.district, o.product_id, o.item_name, o.items, o.product_price,
  o.shipping_fee, o.discount, o.total_cod, o.payment_method, o.bank_payment_status, o.order_status,
  o.cancelled_at, o.cancel_reason, o.invoice_printed_at, o.invoice_sent_at, o.created_at`;

// Just enough of a neighbouring order to judge "is this a duplicate?".
export type DuplicateContextOrder = Pick<
  Order,
  "id" | "order_no" | "customer_name" | "phone_number" | "phone_2" | "item_name" | "items" | "total_cod" | "order_status" | "created_at"
>;

const invoicePhoneKey = (phone: string | null | undefined) => (phone ?? "").replace(/\D/g, "").slice(-9);

// Orders for one invoice batch plus their manifests, and — for duplicate
// highlighting — the few other live orders from the same phone numbers within
// `windowHours` of the batch. Only dispatched orders (with a manifest) are
// returned, bounded by the date range, so the read is one batch rather than the
// shop's history. With no range, the latest `limit` dispatched orders.
// `unprinted` instead returns every booked order whose invoice has not been
// printed yet, whatever day it was dispatched.
export async function listInvoiceBatch(input: {
  from: string | null;
  to: string | null;
  windowHours: number;
  limit?: number;
  unprinted?: boolean;
  /** Print history: invoices already printed, plus batches sent to the printer
   *  but never confirmed, latest print first, any day. */
  printed?: boolean;
  /** Exactly these orders (still dispatched ones only), any day. Overrides the
   *  other filters; callers validate and cap the list. */
  ids?: string[];
}): Promise<{ orders: Order[]; manifests: ShippingManifest[]; related: DuplicateContextOrder[] }> {
  const limit = input.limit ?? 300;
  let orders: Order[];
  let manifests: ShippingManifest[];
  if (pool) {
    await ensureOrderNoSchema(pool);
    const ranged = !input.ids && !input.unprinted && !input.printed && Boolean(input.from && input.to);
    const filterParams: unknown[] = input.ids ? [input.ids] : ranged ? [input.from, input.to] : [];
    const { rows } = await pool.query(
      `select ${INVOICE_ORDER_COLUMNS},
              m.id as m_id, m.courier_name as m_courier_name, m.tracking_id as m_tracking_id,
              m.created_at as m_created_at
         from orders o
         join shipping_manifests m on m.order_id = o.id
        where o.archived_at is null
          ${ranged ? "and o.created_at >= $1 and o.created_at < $2" : ""}
          ${input.ids ? "and o.id = any($1::uuid[])" : ""}
          ${!input.ids && input.unprinted ? "and o.order_status = 'booked' and o.invoice_printed_at is null" : ""}
          ${!input.ids && input.printed ? "and (o.invoice_printed_at is not null or (o.invoice_sent_at is not null and o.order_status = 'booked'))" : ""}
        order by ${input.printed ? "coalesce(o.invoice_printed_at, o.invoice_sent_at) desc, o.created_at" : "o.created_at"} desc
        limit $${filterParams.length + 1}`,
      [...filterParams, limit]
    );
    orders = [];
    manifests = [];
    for (const row of rows) {
      const { m_id, m_courier_name, m_tracking_id, m_created_at, ...order } = row;
      orders.push({ ...(order as unknown as Order), raw_address: "" });
      manifests.push({
        id: m_id as string,
        order_id: order.id as string,
        courier_name: m_courier_name as string,
        tracking_id: m_tracking_id as string,
        pdf_label_url: null,
        last_checkpoint: null,
        created_at: m_created_at as string,
      });
    }
  } else {
    const fromT = input.from ? new Date(input.from).getTime() : -Infinity;
    const toT = input.to ? new Date(input.to).getTime() : Infinity;
    const shipped = new Set([...memManifests.values()].map((m) => m.order_id));
    const picked = input.ids ? new Set(input.ids) : null;
    orders = [...memOrders.values()]
      .filter((o) => !o.archived_at)
      .filter((o) => shipped.has(o.id))
      .filter((o) =>
        picked
          ? picked.has(o.id)
          : input.printed
          ? Boolean(o.invoice_printed_at || (o.invoice_sent_at && o.order_status === "booked"))
          : input.unprinted
            ? o.order_status === "booked" && !o.invoice_printed_at
            : new Date(o.created_at).getTime() >= fromT && new Date(o.created_at).getTime() < toT
      )
      .sort((a, b) =>
        input.printed
          ? (b.invoice_printed_at ?? b.invoice_sent_at ?? "").localeCompare(a.invoice_printed_at ?? a.invoice_sent_at ?? "") ||
            b.created_at.localeCompare(a.created_at)
          : b.created_at.localeCompare(a.created_at)
      )
      .slice(0, limit);
    const ids = new Set(orders.map((o) => o.id));
    manifests = [...memManifests.values()].filter((m) => ids.has(m.order_id));
  }

  const keys = [...new Set(orders.map((o) => invoicePhoneKey(o.phone_number)).filter((k) => k.length >= 9))];
  if (keys.length === 0) return { orders, manifests, related: [] };
  const times = orders.map((o) => new Date(o.created_at).getTime());
  const windowMs = input.windowHours * 3_600_000;
  const lo = new Date(Math.min(...times) - windowMs).toISOString();
  const hi = new Date(Math.max(...times) + windowMs).toISOString();
  const ids = orders.map((o) => o.id);
  let related: DuplicateContextOrder[];
  if (pool) {
    const { rows } = await pool.query(
      `select id, order_no, customer_name, phone_number, phone_2, item_name, items, total_cod,
              order_status, created_at
         from orders
        where archived_at is null
          and created_at >= $1 and created_at <= $2
          and not (id = any($3::uuid[]))
          and order_status not in ('returned', 'cancelled')
          and (right(regexp_replace(coalesce(phone_number, ''), '\\D', '', 'g'), 9) = any($4::text[])
            or right(regexp_replace(coalesce(phone_2, ''), '\\D', '', 'g'), 9) = any($4::text[]))
        limit 200`,
      [lo, hi, ids, keys]
    );
    related = rows as DuplicateContextOrder[];
  } else {
    const idSet = new Set(ids);
    const keySet = new Set(keys);
    related = [...memOrders.values()].filter(
      (o) =>
        !o.archived_at &&
        !idSet.has(o.id) &&
        o.order_status !== "returned" &&
        o.order_status !== "cancelled" &&
        o.created_at >= lo &&
        o.created_at <= hi &&
        (keySet.has(invoicePhoneKey(o.phone_number)) || keySet.has(invoicePhoneKey(o.phone_2)))
    );
  }
  return { orders, manifests, related };
}

export type InvoicePrintStamps = { id: string; invoice_printed_at: string | null; invoice_sent_at: string | null };

// Record (or undo) that these orders' invoices came out of the printer.
// A batch confirmed later keeps the time it was really sent to the printer;
// undoing clears both stamps, so the order leaves the print history.
// Returns the new stamps per order so the page can update without a re-read.
export async function markInvoicesPrinted(ids: string[], printed: boolean): Promise<InvoicePrintStamps[]> {
  if (ids.length === 0) return [];
  if (pool) {
    await ensureOrderNoSchema(pool);
    const { rows } = await pool.query(
      `update orders
          set invoice_printed_at = case when $2::boolean then coalesce(invoice_sent_at, now()) else null end,
              invoice_sent_at = case when $2::boolean then invoice_sent_at else null end
        where id = any($1::uuid[])
        returning id, invoice_printed_at, invoice_sent_at`,
      [ids, printed]
    );
    return rows as InvoicePrintStamps[];
  }
  const now = new Date().toISOString();
  return stampMemInvoices(ids, (order) => ({
    invoice_printed_at: printed ? order.invoice_sent_at ?? now : null,
    invoice_sent_at: printed ? order.invoice_sent_at ?? null : null,
  }));
}

// Record that a batch went to the print dialog. The browser can't say whether
// paper came out, so this never marks anything printed — it only keeps the
// batch in print history until the operator confirms it.
export async function markInvoicesSent(ids: string[]): Promise<InvoicePrintStamps[]> {
  if (ids.length === 0) return [];
  if (pool) {
    await ensureOrderNoSchema(pool);
    const { rows } = await pool.query(
      `update orders set invoice_sent_at = now()
        where id = any($1::uuid[])
        returning id, invoice_printed_at, invoice_sent_at`,
      [ids]
    );
    return rows as InvoicePrintStamps[];
  }
  const now = new Date().toISOString();
  return stampMemInvoices(ids, (order) => ({
    invoice_printed_at: order.invoice_printed_at ?? null,
    invoice_sent_at: now,
  }));
}

function stampMemInvoices(
  ids: string[],
  stamps: (order: Order) => Omit<InvoicePrintStamps, "id">
): InvoicePrintStamps[] {
  const out: InvoicePrintStamps[] = [];
  for (const id of ids) {
    const order = memOrders.get(id);
    if (!order) continue;
    const next = stamps(order);
    memOrders.set(id, { ...order, ...next });
    out.push({ id, ...next });
  }
  return out;
}

export class OrderBookingConflictError extends Error {}

// Serialize the external courier call and the local manifest/status writes for
// one order without holding a Postgres transaction open across external HTTP
// (which can trip idle_in_transaction_session_timeout when the courier is slow).
const BOOKING_CLAIM_TTL_SECONDS = 45;
const BOOKING_WAIT_TIMEOUT_MS = 35_000;
const BOOKING_WAIT_POLL_MS = 250;

export async function bookOrderOnce(
  id: string,
  book: (order: Order) => Promise<BookingResultLike>
): Promise<{ order: Order; manifest: ShippingManifest; reused: boolean }> {
  if (!pool) {
    return withMemOrderLock(id, async () => {
      const order = await getOrder(id, null);
      if (!order) throw new Error("Order not found");
      const existing = [...memManifests.values()].find((m) => m.order_id === id);
      if (existing) return { order, manifest: existing, reused: true };
      if (order.order_status !== "pending") {
        throw new OrderBookingConflictError(`Order is already ${order.order_status}`);
      }
      const booking = await book(order);
      const manifest = await createManifest(
        {
          order_id: id,
          courier_name: booking.courier_name,
          tracking_id: booking.tracking_id,
          pdf_label_url: booking.pdf_label_url,
          last_checkpoint: "booked",
        },
        null
      );
      await updateOrderStatus(id, "booked", null);
      await addTrackingEvent(id, bookedCheckpoint(booking.courier_name), "booked", null);
      return { order: { ...order, order_status: "booked" as const }, manifest, reused: false };
    });
  }

  await ensureOrderSafetySchema(pool);
  const waitDeadline = Date.now() + BOOKING_WAIT_TIMEOUT_MS;

  while (true) {
    const step1 = await withTransaction(async (db) => {
      const tx = db!;
      const { rows } = await tx.query(
        `select *, (booking_claimed_at is not null and booking_claimed_at > now() - ($2::int * interval '1 second')) as claim_active
           from orders where id = $1 for update`,
        [id, BOOKING_CLAIM_TTL_SECONDS]
      );
      const row = rows[0] as (Order & { claim_active?: boolean }) | undefined;
      if (!row) throw new Error("Order not found");
      const { claim_active: claimActive, ...order } = row;
      const existing = (
        await tx.query("select * from shipping_manifests where order_id = $1 limit 1", [id])
      ).rows[0] as ShippingManifest | undefined;
      if (existing) return { kind: "reused" as const, order: order as Order, manifest: existing };
      if (order.order_status !== "pending") {
        throw new OrderBookingConflictError(`Order is already ${order.order_status}`);
      }
      if (claimActive) {
        return { kind: "in_flight" as const };
      }
      await tx.query("update orders set booking_claimed_at = now() where id = $1", [id]);
      return { kind: "claimed" as const, order: order as Order };
    });

    if (step1.kind === "reused") {
      return { order: step1.order, manifest: step1.manifest, reused: true };
    }

    if (step1.kind === "in_flight") {
      if (Date.now() >= waitDeadline) {
        throw new Error("Courier booking is already in progress for this order — try again shortly");
      }
      await new Promise((resolve) => setTimeout(resolve, BOOKING_WAIT_POLL_MS));
      continue;
    }

    let booking: BookingResultLike;
    try {
      booking = await book(step1.order);
    } catch (err) {
      await pool
        .query("update orders set booking_claimed_at = null where id = $1 and order_status = 'pending'", [id])
        .catch(() => {});
      throw err;
    }

    return withTransaction(async (db) => {
      const tx = db!;
      const order = ((await tx.query("select * from orders where id = $1 for update", [id])).rows[0] as Order) ?? null;
      if (!order) throw new Error("Order not found");
      const existing = (
        await tx.query("select * from shipping_manifests where order_id = $1 limit 1", [id])
      ).rows[0] as ShippingManifest | undefined;
      if (existing) {
        await tx.query("update orders set booking_claimed_at = null where id = $1", [id]);
        return { order, manifest: existing, reused: true };
      }
      const manifest = await createManifest(
        {
          order_id: id,
          courier_name: booking.courier_name,
          tracking_id: booking.tracking_id,
          pdf_label_url: booking.pdf_label_url,
          last_checkpoint: "booked",
        },
        tx
      );
      await updateOrderStatus(id, "booked", tx);
      await tx.query("update orders set booking_claimed_at = null where id = $1", [id]);
      await addTrackingEvent(id, bookedCheckpoint(booking.courier_name), "booked", tx);
      return { order: { ...order, order_status: "booked" as const }, manifest, reused: false };
    });
  }
}

// "Deliver myself": the same claim, manifest and stock steps as a courier
// booking, with our own waybill in place of the courier's answer.
export async function bookSelfDelivery(
  id: string
): Promise<{ order: Order; manifest: ShippingManifest; reused: boolean }> {
  const accounts = await listSalesAccounts(false);
  const result = await bookOrderOnce(id, async (order) => {
    // Other sellers are paid from the courier's invoices, which will never list
    // this parcel, so their share would be lost.
    if (!accounts.find((account) => account.id === order.sales_account_id)?.is_default) {
      throw new OrderBookingConflictError("Only your own account's orders can be delivered by you");
    }
    return { courier_name: SELF_DELIVERY_COURIER, tracking_id: selfDeliveryWaybill(order), pdf_label_url: null };
  });
  if (!isSelfDelivery(result.manifest)) {
    throw new OrderBookingConflictError(
      `Already booked with ${result.manifest.courier_name} (${result.manifest.tracking_id})`
    );
  }
  return result;
}

const bookedCheckpoint = (courierName: string) =>
  courierName === SELF_DELIVERY_COURIER ? "You deliver this one" : `Booked with ${courierName}`;

interface BookingResultLike {
  courier_name: string;
  tracking_id: string;
  pdf_label_url: string | null;
}

// Only one tracking sweep may run across all app instances. A skipped caller
// returns null immediately instead of duplicating status and message side effects.
export async function withExclusiveTrackingSync<T>(fn: () => Promise<T>): Promise<T | null> {
  if (!pool) {
    // The in-memory fallback runs before a database (and before tenants) exist,
    // so it must not demand a session the way the Postgres path can.
    const tenantId = (await getTenantSession())?.tenantId ?? "local";
    const busy = (g.__cyborgTrackingSyncRunning ??= new Set<string>());
    if (busy.has(tenantId)) return null;
    busy.add(tenantId);
    try {
      return await fn();
    } finally {
      busy.delete(tenantId);
    }
  }
  // Advisory locks are database-wide, but tenants are schemas inside one
  // database — a shared key let one tenant's sync silently skip every other
  // tenant's. The key is namespaced per tenant so they only exclude themselves.
  const { tenantId } = await requireTenantSession();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      "select pg_try_advisory_xact_lock(hashtext($1)) as acquired",
      [`cyborg_tracking_sync:${tenantId}`]
    );
    if (!rows[0]?.acquired) {
      await client.query("ROLLBACK");
      return null;
    }
    const result = await fn();
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// --- Shipping manifests ------------------------------------------------------

export async function createManifest(
  input: Omit<ShippingManifest, "id" | "created_at">,
  db: Queryable | null = pool
): Promise<ShippingManifest> {
  if (db) {
    const { rows } = await db.query(
      `insert into shipping_manifests
         (order_id, courier_name, tracking_id, pdf_label_url, last_checkpoint)
       values ($1,$2,$3,$4,$5)
       returning *`,
      [input.order_id, input.courier_name, input.tracking_id, input.pdf_label_url, input.last_checkpoint]
    );
    return rows[0] as ShippingManifest;
  }
  const manifest: ShippingManifest = {
    ...input,
    id: randomUUID(),
    created_at: new Date().toISOString(),
  };
  memManifests.set(manifest.id, manifest);
  return manifest;
}

// Every parcel still with the courier, paired with its manifest, plus recent
// returns, which the courier may send out again. The tracking
// sync used to start from listOrders(), which is capped at the 200 newest rows
// for the dashboard — once a shop passed 200 orders, older booked parcels
// quietly stopped being polled and their reschedules never surfaced. Tracking
// has to be driven by "is it still in flight", not by recency.
export async function listInFlightTrackedOrders(): Promise<
  // returnedAt: the latest recorded return, set only for a returned order.
  Array<{ order: Order; manifest: ShippingManifest; returnedAt: string | null }>
> {
  if (pool) {
    await ensureOrderNoSchema(pool);
    await ensureTrackingOpsSchema(pool);
    const { rows } = await pool.query(
      `select o.id, o.sales_account_id, o.order_no, o.customer_name, o.phone_number, o.phone_2,
              '' as raw_address, '' as parsed_address, o.city, o.city_id, o.district,
              o.product_id, o.item_name, null::jsonb as items, o.product_price, o.shipping_fee,
              o.discount, o.total_cod, o.payment_method, o.bank_payment_status,
              o.replaces_order_id, o.order_status, o.remitted_at, o.remittance_id,
              o.archived_at, o.cancelled_at, o.cancel_reason, o.created_at,
              json_build_object(
                'id', m.id,
                'order_id', m.order_id,
                'courier_name', m.courier_name,
                'tracking_id', m.tracking_id,
                'pdf_label_url', null,
                'last_checkpoint', null,
                'courier_branch', m.courier_branch,
                'created_at', m.created_at
              ) as manifest,
              r.returned_at
         from shipping_manifests m
         join orders o on o.id = m.order_id
         left join lateral (
           select max(e.occurred_at) as returned_at from delivery_events e
            where o.order_status = 'returned' and e.order_id = o.id and e.status = 'returned_to_ho'
         ) r on true
        where o.archived_at is null
          and m.courier_name <> '${SELF_DELIVERY_COURIER}' -- the courier has never heard of these
          and (o.order_status = 'booked'
            or (o.order_status = 'returned' and o.remitted_at is null
              and r.returned_at > now() - make_interval(days => ${RETURN_RECHECK_DAYS})))
        order by coalesce(
          (select max(e.occurred_at) from delivery_events e where e.order_id = o.id),
          m.created_at
        ) asc
        limit 5000`
    );
    return (rows as Array<Order & { manifest: ShippingManifest; returned_at: Date | string | null }>).map((row) => {
      const { manifest, returned_at, ...order } = row;
      return {
        order: order as Order,
        manifest,
        returnedAt: returned_at ? new Date(returned_at).toISOString() : null,
      };
    });
  }
  const recheckFrom = Date.now() - RETURN_RECHECK_DAYS * 24 * 60 * 60 * 1000;
  const returnedAtByOrder = new Map<string, string>();
  for (const e of memDeliveryEvents.values()) {
    if (e.status !== "returned_to_ho" || Date.parse(e.occurred_at) <= recheckFrom) continue;
    if (e.occurred_at > (returnedAtByOrder.get(e.order_id) ?? "")) returnedAtByOrder.set(e.order_id, e.occurred_at);
  }
  const out: Array<{ order: Order; manifest: ShippingManifest; returnedAt: string | null }> = [];
  for (const manifest of memManifests.values()) {
    const order = memOrders.get(manifest.order_id);
    if (!order || order.archived_at || isSelfDelivery(manifest)) continue;
    if (order.order_status === "booked") {
      out.push({ order, manifest, returnedAt: null });
    } else if (order.order_status === "returned" && !order.remitted_at) {
      const returnedAt = returnedAtByOrder.get(order.id);
      if (returnedAt) out.push({ order, manifest, returnedAt });
    }
  }
  return out;
}

// Known event keys for a set of in-flight orders so the 10-minute tracking
// poller can skip historical courier checkpoints without opening a transaction
// or re-reading the order and delivery attempt for every past checkpoint.
export async function listExistingDeliveryEventKeys(orderIds: string[]): Promise<Set<string>> {
  if (orderIds.length === 0) return new Set();
  if (pool) {
    await ensureTrackingOpsSchema(pool);
    const { rows } = await pool.query(
      "select event_key from delivery_events where order_id = any($1::uuid[])",
      [orderIds]
    );
    return new Set(rows.map((row) => String(row.event_key)));
  }
  const ids = new Set(orderIds);
  return new Set(
    [...memDeliveryEvents.values()]
      .filter((event) => ids.has(event.order_id))
      .map((event) => event.event_key)
  );
}

// Unbounded and ordered: the old `limit 500` had no ORDER BY, so past 500
// manifests Postgres returned an arbitrary slice — today's dispatches could be
// missing from it, breaking the daily goal, the streak and the activity chart.
// Pass orderIds to scope the read to the orders a screen actually shows; the
// whole-table read is database egress proportional to the shop's history.
export async function listManifests(orderIds?: string[]): Promise<ShippingManifest[]> {
  if (orderIds?.length === 0) return [];
  if (pool) {
    const { rows } = orderIds
      ? await pool.query(
          "select * from shipping_manifests where order_id = any($1::uuid[]) order by created_at desc",
          [orderIds]
        )
      : await pool.query("select * from shipping_manifests order by created_at desc");
    return rows as ShippingManifest[];
  }
  const ids = orderIds && new Set(orderIds);
  return [...memManifests.values()].filter((m) => !ids || ids.has(m.order_id));
}

// /api/metrics only needs when each order was dispatched, and which ones the
// owner delivers (no courier fee).
export async function listManifestDispatches(): Promise<ShippingManifest[]> {
  if (pool) {
    const { rows } = await pool.query(
      `select '' as id, order_id, created_at,
              case when courier_name = $1 then courier_name else '' end as courier_name, '' as tracking_id,
              null as pdf_label_url, null as last_checkpoint
         from shipping_manifests order by created_at desc`,
      [SELF_DELIVERY_COURIER]
    );
    return rows as ShippingManifest[];
  }
  return [...memManifests.values()];
}

export async function updateManifestCheckpoint(id: string, checkpoint: string): Promise<void> {
  if (pool) {
    await pool.query("update shipping_manifests set last_checkpoint = $1 where id = $2", [
      checkpoint,
      id,
    ]);
    return;
  }
  const manifest = memManifests.get(id);
  if (manifest) memManifests.set(id, { ...manifest, last_checkpoint: checkpoint });
}

export async function updateManifestBranch(id: string, branch: string): Promise<void> {
  if (pool) {
    await ensureTrackingOpsSchema(pool);
    await pool.query(
      "update shipping_manifests set courier_branch = $1 where id = $2 and courier_branch is distinct from $1",
      [branch, id]
    );
    return;
  }
  const manifest = memManifests.get(id);
  if (manifest) memManifests.set(id, { ...manifest, courier_branch: branch });
}

// --- Durable courier webhook inbox + notification outbox -------------------

async function ensureTrackingOpsSchema(db: Queryable): Promise<void> {
  const tenantId = (await requireTenantSession()).tenantId;
  const ready = (g.__trackingOpsReady ??= new Set());
  if (ready.has(tenantId)) return;
  if (await schemaIsCurrent(db, "tracking-ops", ensureTrackingOpsSchema)) {
    ready.add(tenantId);
    return;
  }
  await db.query(
    `create table if not exists tracking_events (
       id uuid primary key default gen_random_uuid(),
       order_id uuid not null references orders(id) on delete cascade,
       checkpoint varchar not null, outcome varchar not null default 'in_transit',
       created_at timestamptz not null default now())`
  );
  await db.query("create index if not exists idx_tracking_events_order on tracking_events(order_id, created_at)");
  // Serves the settlement-event scan behind every metrics refresh.
  await db.query("create index if not exists idx_tracking_events_outcome on tracking_events(outcome, created_at)");
  await db.query("create unique index if not exists uq_manifests_tracking on shipping_manifests(tracking_id)");
  await db.query(
    `create table if not exists courier_webhook_events (
       id uuid primary key default gen_random_uuid(), fingerprint varchar not null unique,
       tracking_id varchar not null, order_id uuid not null references orders(id) on delete cascade,
       status varchar not null, checkpoint text not null, attempt int,
       payload jsonb not null default '{}'::jsonb, received_at timestamptz not null default now(),
       processed_at timestamptz, processing_error text not null default '')`
  );
  await db.query("create index if not exists idx_webhook_events_order on courier_webhook_events(order_id, received_at desc)");
  await db.query("create index if not exists idx_webhook_events_received on courier_webhook_events(received_at desc)");
  await db.query(
    `create table if not exists delivery_events (
       id uuid primary key default gen_random_uuid(),
       event_key varchar not null unique,
       order_id uuid not null references orders(id) on delete cascade,
       tracking_id varchar not null,
       status varchar not null,
       attempt_no int not null,
       reason text not null default '',
       occurred_at timestamptz not null,
       next_delivery_date date,
       source varchar not null,
       raw_payload jsonb not null default '{}'::jsonb,
       created_at timestamptz not null default now())`
  );
  await db.query("create index if not exists idx_delivery_events_order on delivery_events(order_id, occurred_at)");
  await db.query(
    `create table if not exists delivery_attempts (
       id uuid primary key default gen_random_uuid(),
       order_id uuid not null references orders(id) on delete cascade,
       tracking_id varchar not null,
       attempt_no int not null,
       status varchar not null,
       reason text not null default '',
       first_out_for_delivery_at timestamptz,
       last_event_at timestamptz not null,
       next_delivery_date date,
       date_source varchar not null default 'unknown',
       call_due_at timestamptz,
       call_status varchar not null default 'pending',
       called_at timestamptz,
       call_notes text not null default '',
       customer_replied_at timestamptz,
       customer_reply text not null default '',
       created_at timestamptz not null default now(),
       updated_at timestamptz not null default now(),
       unique(order_id, attempt_no))`
  );
  await db.query("create index if not exists idx_delivery_attempts_due on delivery_attempts(call_status, call_due_at)");
  await db.query("alter table delivery_attempts add column if not exists customer_replied_at timestamptz");
  await db.query("alter table delivery_attempts add column if not exists customer_reply text not null default ''");
  await db.query(
    `create table if not exists tracking_notification_jobs (
       id uuid primary key default gen_random_uuid(),
       webhook_event_id uuid references courier_webhook_events(id) on delete cascade,
       order_id uuid not null references orders(id) on delete cascade,
       recipient varchar not null, alert_kind varchar, chat_id varchar not null, body text not null,
       status varchar not null default 'pending', attempts int not null default 0,
       next_attempt_at timestamptz not null default now(), last_error text not null default '',
       created_at timestamptz not null default now(), sent_at timestamptz,
       notification_type varchar not null default 'tracking',
       dedupe_key varchar,
       delivery_attempt_id uuid references delivery_attempts(id) on delete cascade,
       claimed_at timestamptz)`
  );
  await db.query("alter table tracking_notification_jobs add column if not exists notification_type varchar not null default 'tracking'");
  await db.query("alter table tracking_notification_jobs add column if not exists dedupe_key varchar");
  await db.query("alter table tracking_notification_jobs add column if not exists delivery_attempt_id uuid references delivery_attempts(id) on delete cascade");
  await db.query("alter table tracking_notification_jobs add column if not exists claimed_at timestamptz");
  await db.query(
    `create unique index if not exists uq_tracking_notification_event_recipient
       on tracking_notification_jobs(webhook_event_id, recipient) where webhook_event_id is not null`
  );
  await db.query("create index if not exists idx_tracking_notification_due on tracking_notification_jobs(status, next_attempt_at)");
  await db.query(
    `create index if not exists idx_tracking_notification_claimable
       on tracking_notification_jobs(next_attempt_at asc)
       where status in ('pending', 'failed', 'processing') and attempts < 6`
  );
  // Serves both the per-order message audit and the customer cooldown lookup.
  await db.query(
    "create index if not exists idx_tracking_notification_order on tracking_notification_jobs(order_id, notification_type, created_at desc)"
  );
  // listDeliveryAttempts reads each attempt's latest job per recipient; without
  // this every attempt row seq-scanned the whole jobs table (~300ms per /api/orders).
  await db.query(
    "create index if not exists idx_tracking_notification_attempt on tracking_notification_jobs(delivery_attempt_id, recipient, created_at desc)"
  );
  await db.query(
    "create unique index if not exists uq_tracking_notification_dedupe on tracking_notification_jobs(dedupe_key) where dedupe_key is not null"
  );
  // The courier branch currently holding the parcel, from the tracking API's
  // order_details.branch_name; refreshed on every poll.
  await db.query("alter table shipping_manifests add column if not exists courier_branch varchar");
  await markSchemaCurrent(db, "tracking-ops", ensureTrackingOpsSchema);
  ready.add(tenantId);
}

export interface DeliveryNotificationInput {
  recipient: "customer" | "owner";
  chat_id: string;
  body: string;
  notification_type: string;
  dedupe_key: string;
  next_attempt_at?: string;
}

// Last line of defence against talking over ourselves. Dedupe keys stop the
// *same* event being announced twice; this stops a customer hearing the same
// kind of news repeatedly because the courier kept revising it (a reschedule
// pushed one day at a time used to produce one WhatsApp per revision). Owner
// alerts are exempt — the operator wants every revision.
const CUSTOMER_NOTIFICATION_COOLDOWN_MINUTES = (() => {
  const configured = Number(process.env.CUSTOMER_NOTIFICATION_COOLDOWN_HOURS);
  const hours = Number.isFinite(configured) && configured >= 0 ? configured : 12;
  return Math.round(hours * 60);
})();

function cooldownApplies(job: DeliveryNotificationInput): boolean {
  return job.recipient === "customer" && CUSTOMER_NOTIFICATION_COOLDOWN_MINUTES > 0;
}

export async function ingestDeliveryEvent(input: {
  event_key: string;
  tracking_id: string;
  status: DeliveryEventStatus;
  attempt_no: number;
  reason: string;
  occurred_at: string;
  next_delivery_date: string | null;
  call_due_at: string | null;
  source: "webhook" | "poll";
  raw_payload: Record<string, unknown>;
  notifications: DeliveryNotificationInput[];
}): Promise<{ duplicate: boolean; event_id: string; order_id: string; attempt_id: string }> {
  if (pool) {
    await ensureTrackingOpsSchema(pool);
    // Fast duplicate check outside a transaction: 99% of polled courier
    // checkpoints already exist, so avoid opening a transaction, burning an
    // XID, and re-fetching the full order + attempt row on every poll.
    const existing = await pool.query(
      `select e.id as event_id, e.order_id,
              (select a.id from delivery_attempts a
                where a.order_id = e.order_id and a.attempt_no = $2 limit 1) as attempt_id
         from delivery_events e
        where e.event_key = $1
        limit 1`,
      [input.event_key, input.attempt_no]
    );
    if (existing.rows[0]) {
      return {
        duplicate: true,
        event_id: String(existing.rows[0].event_id),
        order_id: String(existing.rows[0].order_id),
        attempt_id: String(existing.rows[0].attempt_id ?? ""),
      };
    }
    return withTransaction(async (db) => {
      if (!db) throw new Error("Database unavailable");
      const tracked = await getTrackedOrderByWaybill(input.tracking_id, db);
      if (!tracked) throw new Error("Unknown waybill");
      const inserted = await db.query(
        `insert into delivery_events
          (event_key, order_id, tracking_id, status, attempt_no, reason, occurred_at,
           next_delivery_date, source, raw_payload)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)
         on conflict (event_key) do nothing returning id`,
        [
          input.event_key, tracked.order.id, input.tracking_id, input.status,
          input.attempt_no, input.reason, input.occurred_at, input.next_delivery_date,
          input.source, JSON.stringify(input.raw_payload),
        ]
      );
      if (!inserted.rows[0]) {
        const [event, existingAttempt] = await Promise.all([
          db.query("select id from delivery_events where event_key=$1", [input.event_key]),
          db.query("select id from delivery_attempts where order_id=$1 and attempt_no=$2", [
            tracked.order.id,
            input.attempt_no,
          ]),
        ]);
        return {
          duplicate: true,
          event_id: event.rows[0].id,
          order_id: tracked.order.id,
          attempt_id: existingAttempt.rows[0]?.id ?? "",
        };
      }

      const isResolved = isTerminalDeliveryStatus(input.status);
      const dateSource = input.next_delivery_date ? "courier" : "unknown";
      const { rows: attempts } = await db.query(
        `insert into delivery_attempts
          (order_id, tracking_id, attempt_no, status, reason, first_out_for_delivery_at,
           last_event_at, next_delivery_date, date_source, call_due_at, call_status)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         on conflict (order_id, attempt_no) do update set
           status = case
             when excluded.status in ('delivered','returned_to_ho','cancelled') then excluded.status
             when delivery_attempts.status in ('delivered','returned_to_ho','cancelled') then delivery_attempts.status
             when excluded.status = 'branch_rescheduled' and delivery_attempts.status = 'rescheduled' then delivery_attempts.status
             else excluded.status end,
           reason = case when excluded.reason <> '' then excluded.reason else delivery_attempts.reason end,
           first_out_for_delivery_at = coalesce(delivery_attempts.first_out_for_delivery_at, excluded.first_out_for_delivery_at),
           last_event_at = greatest(delivery_attempts.last_event_at, excluded.last_event_at),
           next_delivery_date = coalesce(excluded.next_delivery_date, delivery_attempts.next_delivery_date),
           date_source = case when excluded.next_delivery_date is not null then excluded.date_source else delivery_attempts.date_source end,
           call_due_at = coalesce(excluded.call_due_at, delivery_attempts.call_due_at),
           call_status = case when excluded.status in ('delivered','returned_to_ho','cancelled') then 'resolved' else delivery_attempts.call_status end,
           updated_at = now()
         returning *`,
        [
          tracked.order.id, input.tracking_id, input.attempt_no, input.status, input.reason,
          input.status === "out_for_delivery" ? input.occurred_at : null,
          input.occurred_at, input.next_delivery_date, dateSource, input.call_due_at,
          isResolved ? "resolved" : "pending",
        ]
      );
      const attempt = attempts[0] as DeliveryAttempt;
      if (input.status === "out_for_delivery" && input.attempt_no > 1) {
        await db.query(
          `update delivery_attempts set call_status='resolved',updated_at=now()
            where order_id=$1 and attempt_no < $2
              and call_status not in ('called_confirmed','resolved')`,
          [tracked.order.id, input.attempt_no]
        );
      }
      const checkpoint = [input.status.replaceAll("_", " "), `attempt ${input.attempt_no}`, input.reason]
        .filter(Boolean).join(" — ");
      await db.query("update shipping_manifests set last_checkpoint=$1 where id=$2", [
        checkpoint, tracked.manifest.id,
      ]);
      await addTrackingEvent(tracked.order.id, checkpoint, input.status, db, input.occurred_at);

      const nextOrderStatus = orderStatusForDeliveryEvent(input.status);
      if (tracked.order.order_status === "returned") {
        const { rows } = await db.query(
          "select max(occurred_at) as at from delivery_events where order_id = $1 and status = 'returned_to_ho'",
          [tracked.order.id]
        );
        if (reopensReturnedOrder(tracked.order.order_status, input, rows[0]?.at ?? null)) {
          await updateOrderStatus(tracked.order.id, nextOrderStatus ?? "booked", db);
        }
      } else if (nextOrderStatus && tracked.order.order_status === "booked") {
        await updateOrderStatus(tracked.order.id, nextOrderStatus, db);
        if (nextOrderStatus === "cancelled") {
          // Stamp when the courier cancelled, not when we noticed: the poller
          // can find a cancellation months after it happened.
          await db.query("update orders set cancelled_at = $1, cancel_reason = $2 where id = $3", [
            input.occurred_at, courierCancelReason(input.reason), tracked.order.id,
          ]);
        }
      }

      for (const job of input.notifications) {
        await db.query(
          `insert into tracking_notification_jobs
            (order_id, recipient, alert_kind, chat_id, body, notification_type,
             dedupe_key, delivery_attempt_id, next_attempt_at)
           select $1::uuid,$2::varchar,null,$3::varchar,$4::text,$5::varchar,$6::varchar,$7::uuid,$8::timestamptz
            where not $9::boolean
               or not exists (
                 select 1 from tracking_notification_jobs recent
                  where recent.order_id = $1::uuid
                    and recent.notification_type = $5::varchar
                    and recent.status in ('pending','processing','sent')
                    and recent.created_at > now() - make_interval(mins => $10::int)
               )
           on conflict (dedupe_key) where dedupe_key is not null do nothing`,
          [
            tracked.order.id, job.recipient, job.chat_id, job.body, job.notification_type,
            job.dedupe_key, attempt.id, job.next_attempt_at ?? new Date().toISOString(),
            cooldownApplies(job), CUSTOMER_NOTIFICATION_COOLDOWN_MINUTES,
          ]
        );
      }
      return {
        duplicate: false,
        event_id: inserted.rows[0].id as string,
        order_id: tracked.order.id,
        attempt_id: attempt.id,
      };
    });
  }

  const duplicate = [...memDeliveryEvents.values()].find((event) => event.event_key === input.event_key);
  const tracked = await getTrackedOrderByWaybill(input.tracking_id, null);
  if (!tracked) throw new Error("Unknown waybill");
  const attemptKey = `${tracked.order.id}:${input.attempt_no}`;
  const oldAttempt = memDeliveryAttempts.get(attemptKey);
  if (duplicate && oldAttempt) {
    return {
      duplicate: true, event_id: duplicate.id, order_id: tracked.order.id, attempt_id: oldAttempt.id,
    };
  }
  const now = new Date().toISOString();
  const event: DeliveryEvent = {
    id: randomUUID(), event_key: input.event_key, order_id: tracked.order.id,
    tracking_id: input.tracking_id, status: input.status, attempt_no: input.attempt_no,
    reason: input.reason, occurred_at: input.occurred_at,
    next_delivery_date: input.next_delivery_date, source: input.source,
    raw_payload: input.raw_payload, created_at: now,
  };
  memDeliveryEvents.set(event.id, event);
  const resolved = isTerminalDeliveryStatus(input.status);
  const attempt: DeliveryAttempt = {
    id: oldAttempt?.id ?? randomUUID(),
    order_id: tracked.order.id,
    tracking_id: input.tracking_id,
    attempt_no: input.attempt_no,
    status:
      input.status === "branch_rescheduled" && oldAttempt?.status === "rescheduled"
        ? oldAttempt.status
        : resolved || !TERMINAL_DELIVERY_STATUSES.has(oldAttempt?.status ?? "out_for_delivery")
          ? input.status
          : oldAttempt!.status,
    reason: input.reason || oldAttempt?.reason || "",
    first_out_for_delivery_at:
      oldAttempt?.first_out_for_delivery_at ??
      (input.status === "out_for_delivery" ? input.occurred_at : null),
    last_event_at: input.occurred_at > (oldAttempt?.last_event_at ?? "") ? input.occurred_at : oldAttempt!.last_event_at,
    next_delivery_date: input.next_delivery_date ?? oldAttempt?.next_delivery_date ?? null,
    date_source: input.next_delivery_date ? "courier" : oldAttempt?.date_source ?? "unknown",
    call_due_at: input.call_due_at ?? oldAttempt?.call_due_at ?? null,
    call_status: resolved ? "resolved" : oldAttempt?.call_status ?? "pending",
    called_at: oldAttempt?.called_at ?? null,
    call_notes: oldAttempt?.call_notes ?? "",
    customer_notification_status: oldAttempt?.customer_notification_status ?? null,
    owner_notification_status: oldAttempt?.owner_notification_status ?? null,
    created_at: oldAttempt?.created_at ?? now,
    updated_at: now,
  };
  memDeliveryAttempts.set(attemptKey, attempt);
  if (input.status === "out_for_delivery" && input.attempt_no > 1) {
    for (const [key, previous] of memDeliveryAttempts) {
      if (
        previous.order_id === tracked.order.id &&
        previous.attempt_no < input.attempt_no &&
        !["called_confirmed", "resolved"].includes(previous.call_status)
      ) {
        memDeliveryAttempts.set(key, {
          ...previous, call_status: "resolved", updated_at: now,
        });
      }
    }
  }
  for (const job of input.notifications) {
    if ([...memNotificationJobs.values()].some((item) => item.dedupe_key === job.dedupe_key)) continue;
    if (
      cooldownApplies(job) &&
      [...memNotificationJobs.values()].some(
        (item) =>
          item.order_id === tracked.order.id &&
          item.notification_type === job.notification_type &&
          ["pending", "processing", "sent"].includes(item.status) &&
          Date.parse(item.created_at) >
            Date.now() - CUSTOMER_NOTIFICATION_COOLDOWN_MINUTES * 60_000
      )
    ) continue;
    const notification: TrackingNotificationJob = {
      id: randomUUID(), webhook_event_id: null, order_id: tracked.order.id,
      recipient: job.recipient, alert_kind: null, chat_id: job.chat_id, body: job.body,
      notification_type: job.notification_type, dedupe_key: job.dedupe_key,
      delivery_attempt_id: attempt.id, status: "pending", attempts: 0,
      next_attempt_at: job.next_attempt_at ?? now, last_error: "", created_at: now, sent_at: null,
    };
    memNotificationJobs.set(notification.id, notification);
  }
  await updateManifestCheckpoint(tracked.manifest.id, input.status.replaceAll("_", " "));
  await addTrackingEvent(tracked.order.id, input.status.replaceAll("_", " "), input.status, null, input.occurred_at);
  const nextOrderStatus = orderStatusForDeliveryEvent(input.status);
  if (tracked.order.order_status === "returned") {
    const lastReturnedAt = [...memDeliveryEvents.values()]
      .filter((e) => e.order_id === tracked.order.id && e.status === "returned_to_ho")
      .map((e) => e.occurred_at)
      .sort()
      .at(-1);
    if (reopensReturnedOrder(tracked.order.order_status, input, lastReturnedAt ?? null)) {
      await updateOrderStatus(tracked.order.id, nextOrderStatus ?? "booked", null);
    }
  } else if (nextOrderStatus && tracked.order.order_status === "booked") {
    await updateOrderStatus(tracked.order.id, nextOrderStatus, null);
    if (nextOrderStatus === "cancelled") {
      memOrders.set(tracked.order.id, {
        ...memOrders.get(tracked.order.id)!,
        cancelled_at: input.occurred_at,
        cancel_reason: courierCancelReason(input.reason),
      });
    }
  }
  return { duplicate: false, event_id: event.id, order_id: tracked.order.id, attempt_id: attempt.id };
}

export async function listDeliveryAttempts(orderIds?: string[]): Promise<DeliveryAttempt[]> {
  if (orderIds?.length === 0) return [];
  if (pool) {
    await ensureTrackingOpsSchema(pool);
    const { rows } = await pool.query(
      `select a.*,
        (select j.status from tracking_notification_jobs j
          where j.delivery_attempt_id=a.id and j.recipient='customer'
          order by j.created_at desc limit 1) as customer_notification_status,
        (select j.status from tracking_notification_jobs j
          where j.delivery_attempt_id=a.id and j.recipient='owner'
          order by j.created_at desc limit 1) as owner_notification_status
       from delivery_attempts a
       where $1::uuid[] is null or a.order_id = any($1::uuid[])
       order by a.last_event_at desc limit 1000`,
      [orderIds ?? null]
    );
    return rows as DeliveryAttempt[];
  }
  const ids = orderIds && new Set(orderIds);
  return [...memDeliveryAttempts.values()]
    .filter((attempt) => !ids || ids.has(attempt.order_id))
    .map((attempt) => {
      const jobs = [...memNotificationJobs.values()]
        .filter((job) => job.delivery_attempt_id === attempt.id)
        .sort((a, b) => b.created_at.localeCompare(a.created_at));
      return {
        ...attempt,
        customer_notification_status:
          jobs.find((job) => job.recipient === "customer")?.status ?? null,
        owner_notification_status:
          jobs.find((job) => job.recipient === "owner")?.status ?? null,
      };
    })
    .sort((a, b) => b.last_event_at.localeCompare(a.last_event_at));
}

// Reports need the complete attempt history, not the operational screen's
// newest-1000 cap. Notification statuses are omitted because they aren't part
// of the downloadable courier report.
export async function listAllDeliveryAttempts(): Promise<DeliveryAttempt[]> {
  if (pool) {
    await ensureTrackingOpsSchema(pool);
    const { rows } = await pool.query(
      "select * from delivery_attempts order by last_event_at desc"
    );
    return rows as DeliveryAttempt[];
  }
  return [...memDeliveryAttempts.values()].sort((a, b) =>
    b.last_event_at.localeCompare(a.last_event_at)
  );
}

// We message a customer about a reschedule and then lose the thread: their
// reply lands in WhatsApp while the delivery task still says "waiting on a
// call". Attaching the reply to the open attempt closes that loop — the rescue
// card can show "customer replied 10m ago" instead of sending the operator to
// dial someone who already answered in writing.
//
// It deliberately does not decide what the reply *meant*. Interpreting "ok" as
// a confirmation would silently cancel the owner's reminders on an ambiguous
// message; the human still makes that call, just with the reply in front of them.
export async function recordCustomerDeliveryReply(
  phone: string,
  message: string
): Promise<DeliveryAttempt | null> {
  const key = phone.replace(/\D/g, "").slice(-9);
  if (key.length < 9) return null;
  const snippet = message.trim().slice(0, 500);
  if (!snippet) return null;

  if (pool) {
    await ensureTrackingOpsSchema(pool);
    const { rows } = await pool.query(
      `update delivery_attempts a set
         customer_replied_at = now(),
         customer_reply = $2,
         updated_at = now()
        where a.id = (
          select inner_a.id from delivery_attempts inner_a
            join orders o on o.id = inner_a.order_id
           where inner_a.call_status not in ('called_confirmed','resolved')
             and inner_a.status not in ('delivered','returned_to_ho','cancelled')
             and (
               right(regexp_replace(o.phone_number, '\\D', '', 'g'), 9) = $1
               or right(regexp_replace(coalesce(o.phone_2,''), '\\D', '', 'g'), 9) = $1
             )
           order by inner_a.last_event_at desc
           limit 1
        )
       returning *`,
      [key, snippet]
    );
    return (rows[0] as DeliveryAttempt) ?? null;
  }

  const open = [...memDeliveryAttempts.entries()]
    .filter(([, attempt]) => {
      const order = memOrders.get(attempt.order_id);
      if (!order) return false;
      const matches = [order.phone_number, order.phone_2 ?? ""].some(
        (value) => value.replace(/\D/g, "").slice(-9) === key
      );
      return (
        matches &&
        !["called_confirmed", "resolved"].includes(attempt.call_status) &&
        !TERMINAL_DELIVERY_STATUSES.has(attempt.status)
      );
    })
    .sort(([, a], [, b]) => b.last_event_at.localeCompare(a.last_event_at));
  const found = open[0];
  if (!found) return null;
  const updated: DeliveryAttempt = {
    ...found[1],
    customer_replied_at: new Date().toISOString(),
    customer_reply: snippet,
    updated_at: new Date().toISOString(),
  };
  memDeliveryAttempts.set(found[0], updated);
  return updated;
}

export async function getDeliveryAttempt(id: string): Promise<DeliveryAttempt | null> {
  if (pool) {
    await ensureTrackingOpsSchema(pool);
    const { rows } = await pool.query("select * from delivery_attempts where id=$1", [id]);
    return (rows[0] as DeliveryAttempt) ?? null;
  }
  return [...memDeliveryAttempts.values()].find((attempt) => attempt.id === id) ?? null;
}

export async function updateDeliveryAttempt(input: {
  id: string;
  call_status?: DeliveryCallStatus;
  next_delivery_date?: string | null;
  call_due_at?: string | null;
  call_notes?: string;
}): Promise<DeliveryAttempt | null> {
  if (pool) {
    await ensureTrackingOpsSchema(pool);
    const { rows } = await pool.query(
      `update delivery_attempts set
        call_status=coalesce($2,call_status),
        next_delivery_date=case when $3::boolean then $4::date else next_delivery_date end,
        date_source=case when $3::boolean then 'manual' else date_source end,
        call_due_at=case when $5::boolean then $6::timestamptz else call_due_at end,
        call_notes=coalesce($7,call_notes),
        called_at=case when $2 in ('called_confirmed','called_no_answer','date_change_requested') then now() else called_at end,
        updated_at=now()
       where id=$1 returning *`,
      [
        input.id, input.call_status ?? null,
        input.next_delivery_date !== undefined, input.next_delivery_date ?? null,
        input.call_due_at !== undefined, input.call_due_at ?? null,
        input.call_notes ?? null,
      ]
    );
    return (rows[0] as DeliveryAttempt) ?? null;
  }
  const pair = [...memDeliveryAttempts.entries()].find(([, attempt]) => attempt.id === input.id);
  if (!pair) return null;
  const [key, old] = pair;
  const next: DeliveryAttempt = {
    ...old,
    call_status: input.call_status ?? old.call_status,
    next_delivery_date: input.next_delivery_date !== undefined ? input.next_delivery_date : old.next_delivery_date,
    date_source: input.next_delivery_date !== undefined ? "manual" : old.date_source,
    call_due_at: input.call_due_at !== undefined ? input.call_due_at : old.call_due_at,
    call_notes: input.call_notes ?? old.call_notes,
    called_at: input.call_status && input.call_status !== "pending" ? new Date().toISOString() : old.called_at,
    updated_at: new Date().toISOString(),
  };
  memDeliveryAttempts.set(key, next);
  return next;
}

export async function enqueueDeliveryNotification(input: DeliveryNotificationInput & {
  order_id: string;
  delivery_attempt_id: string;
}): Promise<void> {
  if (pool) {
    await ensureTrackingOpsSchema(pool);
    await pool.query(
      `insert into tracking_notification_jobs
        (order_id,recipient,chat_id,body,notification_type,dedupe_key,delivery_attempt_id,next_attempt_at)
       values($1,$2,$3,$4,$5,$6,$7,$8)
       on conflict(dedupe_key) where dedupe_key is not null do update set
        body=excluded.body,next_attempt_at=excluded.next_attempt_at,
        status=case when tracking_notification_jobs.status='sent' then 'sent' else 'pending' end,
        last_error=case when tracking_notification_jobs.status='sent' then tracking_notification_jobs.last_error else '' end`,
      [
        input.order_id, input.recipient, input.chat_id, input.body, input.notification_type,
        input.dedupe_key, input.delivery_attempt_id, input.next_attempt_at ?? new Date().toISOString(),
      ]
    );
    return;
  }
  const existing = [...memNotificationJobs.values()].find((job) => job.dedupe_key === input.dedupe_key);
  if (existing?.status === "sent") return;
  const now = new Date().toISOString();
  const job: TrackingNotificationJob = {
    id: existing?.id ?? randomUUID(), webhook_event_id: null, order_id: input.order_id,
    recipient: input.recipient, alert_kind: null, chat_id: input.chat_id, body: input.body,
    notification_type: input.notification_type, dedupe_key: input.dedupe_key,
    delivery_attempt_id: input.delivery_attempt_id, status: "pending",
    attempts: existing?.attempts ?? 0, next_attempt_at: input.next_attempt_at ?? now,
    last_error: "", created_at: existing?.created_at ?? now, sent_at: existing?.sent_at ?? null,
  };
  memNotificationJobs.set(job.id, job);
}

// --- Owner digests -----------------------------------------------------------
// The owner used to get one WhatsApp per parcel per reminder, so a morning with
// ten rescheduled parcels was ten messages. Both reminders are now rolled into
// a single digest built from these rows.

export interface OwnerDigestRow {
  order_id: string;
  order_no: string | null;
  customer_name: string;
  phone_number: string;
  tracking_id: string;
  attempt_no: number;
  status: DeliveryEventStatus;
  next_delivery_date: string | null;
  call_status: DeliveryCallStatus;
}

// Open attempts scheduled for `date`. 'resolved' is excluded because the
// delivery already finished (delivered or returned); 'called_confirmed' is kept
// so the digest can show what is already handled instead of hiding it.
export async function listAttemptsForDigestDate(date: string): Promise<OwnerDigestRow[]> {
  if (pool) {
    await ensureTrackingOpsSchema(pool);
    const { rows } = await pool.query(
      `select a.order_id, o.order_no, o.customer_name, o.phone_number,
              a.tracking_id, a.attempt_no, a.status, a.next_delivery_date, a.call_status
         from delivery_attempts a join orders o on o.id = a.order_id
        where a.next_delivery_date = $1 and a.call_status <> 'resolved'
        order by a.attempt_no desc, o.customer_name asc`,
      [date]
    );
    return rows as OwnerDigestRow[];
  }
  return [...memDeliveryAttempts.values()]
    .filter((a) => a.next_delivery_date === date && a.call_status !== "resolved")
    .map(memDigestRow)
    .filter((row): row is OwnerDigestRow => row !== null)
    .sort((a, b) => b.attempt_no - a.attempt_no || a.customer_name.localeCompare(b.customer_name));
}

// Rescheduled parcels the courier never gave a date for. They never reach a
// dated digest, so the evening one lists them separately rather than letting
// them fall silent.
export async function listUndatedOpenAttempts(): Promise<OwnerDigestRow[]> {
  if (pool) {
    await ensureTrackingOpsSchema(pool);
    const { rows } = await pool.query(
      `select a.order_id, o.order_no, o.customer_name, o.phone_number,
              a.tracking_id, a.attempt_no, a.status, a.next_delivery_date, a.call_status
         from delivery_attempts a join orders o on o.id = a.order_id
        where a.next_delivery_date is null
          and a.call_status = 'pending'
          and a.status in ('rescheduled','branch_rescheduled','failed_to_deliver','branch_failed')
          and a.last_event_at > now() - interval '14 days'
        order by a.attempt_no desc, a.last_event_at desc`
    );
    return rows as OwnerDigestRow[];
  }
  const cutoff = Date.now() - 14 * 86_400_000;
  return [...memDeliveryAttempts.values()]
    .filter(
      (a) =>
        !a.next_delivery_date &&
        a.call_status === "pending" &&
        ["rescheduled", "branch_rescheduled", "failed_to_deliver", "branch_failed"].includes(a.status) &&
        Date.parse(a.last_event_at) > cutoff
    )
    .map(memDigestRow)
    .filter((row): row is OwnerDigestRow => row !== null)
    .sort((a, b) => b.attempt_no - a.attempt_no);
}

function memDigestRow(attempt: DeliveryAttempt): OwnerDigestRow | null {
  const order = memOrders.get(attempt.order_id);
  if (!order) return null;
  return {
    order_id: attempt.order_id,
    order_no: order.order_no ?? null,
    customer_name: order.customer_name,
    phone_number: order.phone_number,
    tracking_id: attempt.tracking_id,
    attempt_no: attempt.attempt_no,
    status: attempt.status,
    next_delivery_date: attempt.next_delivery_date,
    call_status: attempt.call_status,
  };
}

// A digest belongs to no single parcel, but tracking_notification_jobs.order_id
// is NOT NULL, so it is filed under the first parcel it covers. The dedupe key
// carries the real identity (one digest per kind per day), so a re-run — a
// retried cron, a webhook-triggered drain — cannot send a second copy.
export async function hasTrackingNotificationByDedupeKey(dedupeKey: string): Promise<boolean> {
  if (pool) {
    await ensureTrackingOpsSchema(pool);
    const { rows } = await pool.query(
      "select 1 from tracking_notification_jobs where dedupe_key = $1 limit 1",
      [dedupeKey]
    );
    return rows.length > 0;
  }
  return [...memNotificationJobs.values()].some((job) => job.dedupe_key === dedupeKey);
}

export async function enqueueOwnerDigest(input: {
  order_id: string;
  chat_id: string;
  body: string;
  notification_type: string;
  dedupe_key: string;
}): Promise<boolean> {
  if (pool) {
    await ensureTrackingOpsSchema(pool);
    const { rowCount } = await pool.query(
      `insert into tracking_notification_jobs
        (order_id,recipient,chat_id,body,notification_type,dedupe_key,next_attempt_at)
       values($1,'owner',$2,$3,$4,$5,now())
       on conflict(dedupe_key) where dedupe_key is not null do nothing`,
      [input.order_id, input.chat_id, input.body, input.notification_type, input.dedupe_key]
    );
    return (rowCount ?? 0) > 0;
  }
  if ([...memNotificationJobs.values()].some((job) => job.dedupe_key === input.dedupe_key)) return false;
  const now = new Date().toISOString();
  const id = randomUUID();
  memNotificationJobs.set(id, {
    id, webhook_event_id: null, order_id: input.order_id, recipient: "owner",
    alert_kind: null, chat_id: input.chat_id, body: input.body,
    notification_type: input.notification_type, dedupe_key: input.dedupe_key,
    delivery_attempt_id: null, status: "pending", attempts: 0, next_attempt_at: now,
    last_error: "", created_at: now, sent_at: null,
  });
  return true;
}

// Per-parcel reminders queued before the digest existed are still sitting in the
// outbox with a future next_attempt_at. Without this the first digest morning
// would ALSO deliver the old blast it was meant to replace.
export async function skipSupersededReminders(): Promise<number> {
  if (pool) {
    await ensureTrackingOpsSchema(pool);
    const { rowCount } = await pool.query(
      `update tracking_notification_jobs
          set status='skipped',last_error='Superseded by owner digest',claimed_at=null
        where notification_type in ('owner_call_reminder','owner_morning_reminder')
          and status in ('pending','failed')`
    );
    return rowCount ?? 0;
  }
  let skipped = 0;
  for (const [id, job] of memNotificationJobs) {
    if (
      ["owner_call_reminder", "owner_morning_reminder"].includes(job.notification_type ?? "") &&
      ["pending", "failed"].includes(job.status)
    ) {
      memNotificationJobs.set(id, { ...job, status: "skipped", last_error: "Superseded by owner digest" });
      skipped++;
    }
  }
  return skipped;
}

export async function cancelPendingAttemptReminders(attemptId: string): Promise<void> {
  if (pool) {
    await ensureTrackingOpsSchema(pool);
    await pool.query(
      `update tracking_notification_jobs
        set status='skipped',last_error='Reminder replaced by updated delivery date',claimed_at=null
       where delivery_attempt_id=$1
         and notification_type in ('owner_call_reminder','owner_morning_reminder')
         and status in ('pending','failed')`,
      [attemptId]
    );
    return;
  }
  for (const [id, job] of memNotificationJobs) {
    if (
      job.delivery_attempt_id === attemptId &&
      ["owner_call_reminder", "owner_morning_reminder"].includes(job.notification_type ?? "") &&
      ["pending", "failed"].includes(job.status)
    ) {
      memNotificationJobs.set(id, {
        ...job,
        status: "skipped",
        last_error: "Reminder replaced by updated delivery date",
      });
    }
  }
}

export async function getTrackedOrderByWaybill(
  trackingId: string,
  db: Queryable | null = pool
): Promise<{ order: Order; manifest: ShippingManifest } | null> {
  if (db) {
    const { rows } = await db.query(
      `select o.*, row_to_json(m) as manifest
         from shipping_manifests m join orders o on o.id = m.order_id
        where m.tracking_id = $1 limit 1`,
      [trackingId]
    );
    if (!rows[0]) return null;
    const { manifest, ...order } = rows[0] as Order & { manifest: ShippingManifest };
    return { order: order as Order, manifest };
  }
  const manifest = [...memManifests.values()].find((m) => m.tracking_id === trackingId);
  const order = manifest ? memOrders.get(manifest.order_id) : null;
  return manifest && order ? { order, manifest } : null;
}

export interface WebhookNotificationInput {
  recipient: "customer" | "owner";
  alert_kind: AlertKind | null;
  chat_id: string;
  body: string;
}

export async function ingestCourierWebhook(input: {
  fingerprint: string;
  tracking_id: string;
  status: string;
  checkpoint: string;
  attempt: number | null;
  payload: Record<string, unknown>;
  notifications: WebhookNotificationInput[];
  terminal_status?: OrderStatus;
}): Promise<{ duplicate: boolean; event_id: string; order_id: string }> {
  if (pool) {
    return withTransaction(async (db) => {
      if (!db) throw new Error("Database unavailable");
      await ensureTrackingOpsSchema(db);
      const tracked = await getTrackedOrderByWaybill(input.tracking_id, db);
      if (!tracked) throw new Error("Unknown waybill");
      const inserted = await db.query(
        `insert into courier_webhook_events
           (fingerprint, tracking_id, order_id, status, checkpoint, attempt, payload)
         values ($1,$2,$3,$4,$5,$6,$7::jsonb)
         on conflict (fingerprint) do nothing returning id`,
        [input.fingerprint, input.tracking_id, tracked.order.id, input.status,
          input.checkpoint, input.attempt, JSON.stringify(input.payload)]
      );
      if (!inserted.rows[0]) {
        const existing = await db.query("select id, order_id from courier_webhook_events where fingerprint = $1", [input.fingerprint]);
        return { duplicate: true, event_id: existing.rows[0].id, order_id: existing.rows[0].order_id };
      }
      const eventId = inserted.rows[0].id as string;
      await db.query("update shipping_manifests set last_checkpoint = $1 where id = $2", [input.checkpoint, tracked.manifest.id]);
      await addTrackingEvent(tracked.order.id, input.checkpoint, input.status, db);
      if (input.terminal_status) await updateOrderStatus(tracked.order.id, input.terminal_status, db);
      for (const job of input.notifications) {
        await db.query(
          `insert into tracking_notification_jobs
             (webhook_event_id, order_id, recipient, alert_kind, chat_id, body)
           values ($1,$2,$3,$4,$5,$6) on conflict do nothing`,
          [eventId, tracked.order.id, job.recipient, job.alert_kind, job.chat_id, job.body]
        );
      }
      await db.query("update courier_webhook_events set processed_at = now() where id = $1", [eventId]);
      return { duplicate: false, event_id: eventId, order_id: tracked.order.id };
    });
  }

  const existing = [...memWebhookEvents.values()].find((e) => e.fingerprint === input.fingerprint);
  if (existing) return { duplicate: true, event_id: existing.id, order_id: existing.order_id };
  const tracked = await getTrackedOrderByWaybill(input.tracking_id, null);
  if (!tracked) throw new Error("Unknown waybill");
  const now = new Date().toISOString();
  const event: CourierWebhookEvent = {
    id: randomUUID(), fingerprint: input.fingerprint, tracking_id: input.tracking_id,
    order_id: tracked.order.id, status: input.status, checkpoint: input.checkpoint,
    payload: input.payload, received_at: now, processed_at: now, processing_error: "",
  };
  memWebhookEvents.set(event.id, event);
  await updateManifestCheckpoint(tracked.manifest.id, input.checkpoint);
  await addTrackingEvent(tracked.order.id, input.checkpoint, input.status, null);
  if (input.terminal_status) await updateOrderStatus(tracked.order.id, input.terminal_status, null);
  for (const item of input.notifications) {
    const job: TrackingNotificationJob = {
      id: randomUUID(), webhook_event_id: event.id, order_id: tracked.order.id,
      ...item, status: "pending", attempts: 0, next_attempt_at: now,
      last_error: "", created_at: now, sent_at: null,
    };
    memNotificationJobs.set(job.id, job);
  }
  return { duplicate: false, event_id: event.id, order_id: tracked.order.id };
}

// Every WhatsApp this order has caused, queued or sent. Duplicate-message bugs
// are invisible from the chat thread alone (the operator sees two identical
// bubbles and no reason why); this is the audit trail that names the job type,
// its dedupe key and its outcome.
export async function listOrderNotifications(
  orderId: string,
  limit = 100
): Promise<TrackingNotificationJob[]> {
  if (pool) {
    await ensureTrackingOpsSchema(pool);
    const { rows } = await pool.query(
      `select * from tracking_notification_jobs
        where order_id = $1
        order by created_at desc
        limit $2`,
      [orderId, limit]
    );
    return rows as TrackingNotificationJob[];
  }
  return [...memNotificationJobs.values()]
    .filter((job) => job.order_id === orderId)
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, limit);
}

// One order that could receive a manual announcement, with everything the
// compose screen needs to decide: which parcel it is, and whether we already
// messaged this customer recently (so a holiday notice does not land minutes
// after an automated "out for delivery").
export interface AnnouncementCandidate {
  order_id: string;
  order_no: string | null;
  customer_name: string;
  phone_number: string;
  city: string;
  district: string;
  total_cod: number;
  order_status: OrderStatus;
  tracking_id: string | null;
  courier_name: string | null;
  booked_at: string;
  last_message_at: string | null;
}

export async function listAnnouncementCandidates(
  statuses: OrderStatus[]
): Promise<AnnouncementCandidate[]> {
  if (statuses.length === 0) return [];
  if (pool) {
    await ensureOrderNoSchema(pool);
    await ensureTrackingOpsSchema(pool);
    const { rows } = await pool.query(
      `select o.id as order_id, o.order_no, o.customer_name, o.phone_number, o.city,
              o.district, o.total_cod, o.order_status,
              m.tracking_id, m.courier_name,
              coalesce(m.created_at, o.created_at) as booked_at,
              n.last_message_at
         from orders o
         left join lateral (
           select tracking_id, courier_name, created_at from shipping_manifests
            where order_id = o.id order by created_at desc limit 1
         ) m on true
         left join lateral (
           select max(coalesce(sent_at, created_at)) as last_message_at
             from tracking_notification_jobs
            where order_id = o.id and recipient = 'customer' and status = 'sent'
         ) n on true
        where o.archived_at is null and o.order_status = any($1::varchar[])
        order by coalesce(m.created_at, o.created_at) desc`,
      [statuses]
    );
    return rows as AnnouncementCandidate[];
  }
  const manifestFor = (orderId: string) =>
    [...memManifests.values()]
      .filter((m) => m.order_id === orderId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))[0] ?? null;
  const lastMessageFor = (orderId: string) =>
    [...memNotificationJobs.values()]
      .filter((j) => j.order_id === orderId && j.recipient === "customer" && j.status === "sent")
      .map((j) => j.sent_at ?? j.created_at)
      .sort()
      .pop() ?? null;
  return [...memOrders.values()]
    .filter((o) => !o.archived_at && statuses.includes(o.order_status))
    .map((o) => {
      const manifest = manifestFor(o.id);
      return {
        order_id: o.id,
        order_no: o.order_no ?? null,
        customer_name: o.customer_name,
        phone_number: o.phone_number,
        city: o.city,
        district: o.district,
        total_cod: o.total_cod,
        order_status: o.order_status,
        tracking_id: manifest?.tracking_id ?? null,
        courier_name: manifest?.courier_name ?? null,
        booked_at: manifest?.created_at ?? o.created_at,
        last_message_at: lastMessageFor(o.id),
      };
    })
    .sort((a, b) => b.booked_at.localeCompare(a.booked_at));
}

// Queue one operator-written announcement. The dedupe key carries the batch id,
// so a double-tapped Send cannot enqueue the same customer twice and the drain
// can be scoped to a single batch. Returns false when the row already existed.
export async function enqueueAnnouncement(input: {
  order_id: string;
  chat_id: string;
  body: string;
  dedupe_key: string;
  next_attempt_at?: string;
}): Promise<boolean> {
  if (pool) {
    await ensureTrackingOpsSchema(pool);
    const result = await pool.query(
      `insert into tracking_notification_jobs
        (order_id, recipient, chat_id, body, notification_type, dedupe_key, next_attempt_at)
       values($1,'customer',$2,$3,'announcement',$4,$5)
       on conflict(dedupe_key) where dedupe_key is not null do nothing`,
      [input.order_id, input.chat_id, input.body, input.dedupe_key,
       input.next_attempt_at ?? new Date().toISOString()]
    );
    return (result.rowCount ?? 0) > 0;
  }
  if ([...memNotificationJobs.values()].some((job) => job.dedupe_key === input.dedupe_key)) {
    return false;
  }
  const now = new Date().toISOString();
  const job: TrackingNotificationJob = {
    id: randomUUID(), webhook_event_id: null, order_id: input.order_id,
    recipient: "customer", alert_kind: null, chat_id: input.chat_id, body: input.body,
    notification_type: "announcement", dedupe_key: input.dedupe_key,
    delivery_attempt_id: undefined, status: "pending", attempts: 0,
    next_attempt_at: input.next_attempt_at ?? now, last_error: "",
    created_at: now, sent_at: null,
  };
  memNotificationJobs.set(job.id, job);
  return true;
}

// Progress for one announcement batch, for the send screen's live tally.
export async function listAnnouncementBatchJobs(
  batchId: string
): Promise<TrackingNotificationJob[]> {
  const prefix = `announce:${batchId}:`;
  if (pool) {
    await ensureTrackingOpsSchema(pool);
    const { rows } = await pool.query(
      `select * from tracking_notification_jobs
        where dedupe_key like $1 || '%' order by created_at asc`,
      [prefix]
    );
    return rows as TrackingNotificationJob[];
  }
  return [...memNotificationJobs.values()]
    .filter((job) => job.dedupe_key?.startsWith(prefix))
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

// `dedupePrefix` narrows the claim to one batch, so the announcement screen can
// pace its own sends without racing the tracking queue's own drain.
export async function claimDueTrackingNotifications(
  limit = 10,
  dedupePrefix?: string
): Promise<TrackingNotificationJob[]> {
  if (pool) {
    await ensureTrackingOpsSchema(pool);
    const { rows } = await pool.query(
      `with due as (
         select id from tracking_notification_jobs
          where status in ('pending','failed','processing')
            and attempts < 6
            and ($2::text is null or dedupe_key like $2 || '%')
            and (
              (status in ('pending','failed') and next_attempt_at <= now())
              or (
                status='processing' and
                (claimed_at is null or claimed_at < now() - interval '10 minutes')
              )
            )
          order by next_attempt_at asc limit $1 for update skip locked
       )
       update tracking_notification_jobs j set
         status = 'processing', attempts = attempts + 1, claimed_at=now()
        from due where j.id = due.id returning j.*`,
      [limit, dedupePrefix ?? null]
    );
    return rows as TrackingNotificationJob[];
  }
  const now = Date.now();
  return [...memNotificationJobs.values()]
    .filter((j) => (!dedupePrefix || j.dedupe_key?.startsWith(dedupePrefix)) && ["pending", "failed"].includes(j.status) && new Date(j.next_attempt_at).getTime() <= now && j.attempts < 6)
    .slice(0, limit)
    .map((j) => {
      const claimed = { ...j, status: "processing" as const, attempts: j.attempts + 1 };
      memNotificationJobs.set(j.id, claimed);
      return claimed;
    });
}

export async function finishTrackingNotification(id: string, error?: string): Promise<void> {
  if (pool) {
    await ensureTrackingOpsSchema(pool);
    if (!error) {
      await pool.query("update tracking_notification_jobs set status='sent', sent_at=now(), last_error='', claimed_at=null where id=$1", [id]);
    } else {
      await pool.query(
        `update tracking_notification_jobs set status='failed', last_error=$2,
           next_attempt_at=now() + make_interval(secs => least(3600, 30 * power(2, greatest(0, attempts - 1)))::int)
           , claimed_at=null
         where id=$1`,
        [id, error.slice(0, 500)]
      );
    }
    return;
  }
  const job = memNotificationJobs.get(id);
  if (!job) return;
  memNotificationJobs.set(id, error
    ? { ...job, status: "failed", last_error: error.slice(0, 500), next_attempt_at: new Date(Date.now() + Math.min(3_600_000, 30_000 * 2 ** Math.max(0, job.attempts - 1))).toISOString() }
    : { ...job, status: "sent", last_error: "", sent_at: new Date().toISOString() });
}

export async function skipTrackingNotification(id: string, reason: string): Promise<void> {
  if (pool) {
    await ensureTrackingOpsSchema(pool);
    await pool.query(
      "update tracking_notification_jobs set status='skipped',last_error=$2,claimed_at=null where id=$1",
      [id, reason.slice(0, 500)]
    );
    return;
  }
  const job = memNotificationJobs.get(id);
  if (job) memNotificationJobs.set(id, { ...job, status: "skipped", last_error: reason.slice(0, 500) });
}

export async function getTrackingHealth(): Promise<TrackingHealth> {
  if (pool) {
    await ensureTrackingOpsSchema(pool);
    const [summary, problems] = await Promise.all([
      pool.query(
        `select
          (select max(received_at) from courier_webhook_events) as last_webhook_at,
          (select max(sent_at) from tracking_notification_jobs where status='sent') as last_notification_at,
          (select count(*)::int from tracking_notification_jobs where status in ('pending','processing')) as queue_pending,
          (select count(*)::int from tracking_notification_jobs where status='failed') as queue_failed,
          (select count(*)::int from shipping_manifests m join orders o on o.id=m.order_id
            where o.order_status='booked' and m.courier_name <> '${SELF_DELIVERY_COURIER}' and coalesce((select max(created_at) from tracking_events t where t.order_id=o.id),m.created_at) < now()-interval '24 hours') as stale_in_flight`
      ),
      pool.query(
        `with latest as (
           select distinct on (e.order_id)
                  e.id, e.order_id, e.tracking_id, e.checkpoint, e.status, e.attempt, e.received_at
             from courier_webhook_events e
            order by e.order_id, e.received_at desc
         )
         select e.order_id, o.order_no, o.customer_name, o.phone_number, o.total_cod,
          e.tracking_id, e.checkpoint, e.status, e.attempt, e.received_at as occurred_at,
          (select case
             when bool_or(j.status='failed') then 'failed'
             when bool_or(j.status in ('pending','processing')) then 'pending'
             when bool_or(j.status='sent') then 'sent'
             else null end
           from tracking_notification_jobs j where j.webhook_event_id=e.id) as notification_status
         from latest e join orders o on o.id=e.order_id
         where e.status in ('rescheduled','failed_to_deliver') and o.order_status='booked'
         order by e.received_at desc limit 50`
      ),
    ]);
    return { ...summary.rows[0], problems: problems.rows } as TrackingHealth;
  }
  const events = [...memWebhookEvents.values()].sort((a, b) => b.received_at.localeCompare(a.received_at));
  const jobs = [...memNotificationJobs.values()];
  return {
    last_webhook_at: events[0]?.received_at ?? null,
    last_notification_at: jobs.filter((j) => j.sent_at).sort((a, b) => (b.sent_at ?? "").localeCompare(a.sent_at ?? ""))[0]?.sent_at ?? null,
    queue_pending: jobs.filter((j) => ["pending", "processing"].includes(j.status)).length,
    queue_failed: jobs.filter((j) => j.status === "failed").length,
    stale_in_flight: 0,
    problems: [],
  };
}

// --- Products (presets + physical stock) -------------------------------------

export async function listProducts(): Promise<Product[]> {
  if (pool) {
    const { rows } = await pool.query("select * from products order by created_at asc");
    return rows as Product[];
  }
  return [...memProducts.values()].sort((a, b) => a.created_at.localeCompare(b.created_at));
}

export async function createProduct(input: NewProduct): Promise<Product> {
  if (pool) {
    const { rows } = await pool.query(
      `insert into products (name, price, unit_cost, stock_units)
       values ($1,$2,$3,$4) returning *`,
      [input.name, input.price, input.unit_cost, input.stock_units]
    );
    return rows[0] as Product;
  }
  const product: Product = {
    ...input,
    id: randomUUID(),
    created_at: new Date().toISOString(),
  };
  memProducts.set(product.id, product);
  return product;
}

const PRODUCT_FIELDS: (keyof NewProduct)[] = ["name", "price", "unit_cost", "stock_units"];

export async function updateProduct(
  id: string,
  patch: Partial<NewProduct>
): Promise<Product | null> {
  if (pool) {
    const cols = PRODUCT_FIELDS.filter((f) => patch[f] !== undefined);
    if (cols.length === 0) {
      const { rows } = await pool.query("select * from products where id = $1", [id]);
      return (rows[0] as Product) ?? null;
    }
    const setClause = cols.map((c, i) => `${c} = $${i + 1}`).join(", ");
    const values = cols.map((c) => patch[c]);
    values.push(id);
    const { rows } = await pool.query(
      `update products set ${setClause} where id = $${values.length} returning *`,
      values
    );
    return (rows[0] as Product) ?? null;
  }
  const product = memProducts.get(id);
  if (!product) return null;
  const next = { ...product, ...patch };
  memProducts.set(id, next);
  return next;
}

export async function deleteProduct(id: string): Promise<void> {
  if (pool) {
    await pool.query("delete from products where id = $1", [id]);
    return;
  }
  memProducts.delete(id);
}

export async function adjustProductStock(
  id: string,
  delta: number,
  db: Queryable | null = pool
): Promise<void> {
  if (db) {
    // Atomic: clamp at zero without a read-then-write race.
    await db.query(
      "update products set stock_units = greatest(0, stock_units + $1) where id = $2",
      [delta, id]
    );
    return;
  }
  const product = memProducts.get(id);
  if (product) {
    memProducts.set(id, { ...product, stock_units: Math.max(0, product.stock_units + delta) });
  }
}

// Buying new stock: add `quantity` units bought at `unitCost` each, and roll the
// product's unit_cost to the new weighted average. This keeps the net-worth
// stock valuation honest when the cost price changes between purchases.
//   new_cost = (old_stock*old_cost + qty*buy_cost) / (old_stock + qty)
export async function receiveProductStock(
  id: string,
  quantity: number,
  unitCost: number,
  db: Queryable | null = pool
): Promise<Product | null> {
  if (db) {
    // Both SET expressions read the pre-update column values, so this is a
    // correct single-statement weighted average with no read-then-write race.
    const { rows } = await db.query(
      `update products set
         unit_cost = case when (stock_units + $2) > 0
           then (stock_units * unit_cost + $2 * $3) / (stock_units + $2)
           else $3 end,
         stock_units = stock_units + $2
       where id = $1
       returning *`,
      [id, quantity, unitCost]
    );
    return (rows[0] as Product) ?? null;
  }
  const product = memProducts.get(id);
  if (!product) return null;
  const newStock = product.stock_units + quantity;
  const newCost =
    newStock > 0
      ? (product.stock_units * product.unit_cost + quantity * unitCost) / newStock
      : unitCost;
  const next = { ...product, stock_units: newStock, unit_cost: newCost };
  memProducts.set(id, next);
  return next;
}

// --- Tracking events (per-order courier timeline) ---------------------------

// Postgres "undefined_table" — the tracking_events migration hasn't been run
// yet. The timeline is additive, so degrade gracefully rather than 500 / break
// a booking until the operator applies the migration.
function isUndefinedTable(err: unknown): boolean {
  return (
    typeof err === "object" && err !== null && (err as { code?: string }).code === "42P01"
  );
}

export async function addTrackingEvent(
  order_id: string,
  checkpoint: string,
  outcome: string,
  db: Queryable | null = pool,
  createdAt?: string
): Promise<void> {
  if (db) {
    try {
      await db.query(
        "insert into tracking_events (order_id, checkpoint, outcome, created_at) values ($1,$2,$3,coalesce($4::timestamptz,now()))",
        [order_id, checkpoint, outcome, createdAt ?? null]
      );
    } catch (err) {
      if (!isUndefinedTable(err)) throw err; // never fail a booking over a timeline row
    }
    return;
  }
  memTrackingEvents.push({
    id: randomUUID(),
    order_id,
    checkpoint,
    outcome,
    created_at: createdAt ?? new Date().toISOString(),
  });
}

// Metrics only ever reads settlement events: the first `delivered` and the
// first terminal `returned` per order. Courier events store a return as
// `returned_to_ho` (only pre-August rows say `returned`), so both come back as
// `returned` here. Filtering in SQL keeps this proportional
// to orders instead of to every in-transit checkpoint ever recorded. Unbounded
// on purpose — delivery speed and the badge cabinet are lifetime records, so a
// window would quietly erode them. Ascending because the callers take the
// FIRST event per order; the old `order by created_at asc limit 2000` kept the
// OLDEST 2000 rows, so past that every new delivery was invisible.
export async function listSettlementEvents(): Promise<TrackingEvent[]> {
  if (pool) {
    try {
      const { rows } = await pool.query(
        `select '' as id, order_id,
                case when outcome = 'delivered' then '' else checkpoint end as checkpoint,
                case when outcome = 'returned_to_ho' then 'returned' else outcome end as outcome,
                created_at
           from tracking_events
          where outcome in ('delivered', 'returned', 'returned_to_ho')
          order by created_at asc`
      );
      return rows as TrackingEvent[];
    } catch (err) {
      if (isUndefinedTable(err)) return [];
      throw err;
    }
  }
  return memTrackingEvents
    .map((e) => (e.outcome === "returned_to_ho" ? { ...e, outcome: "returned" } : e))
    .filter((e) => e.outcome === "delivered" || e.outcome === "returned")
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

// The workspace and the customer drawer render the full courier timeline, but
// only for the orders actually on screen — scoped by id so the
// (order_id, created_at) index does the work and the payload stays
// proportional to what is displayed.
export async function listTrackingEventsForOrders(orderIds: string[]): Promise<TrackingEvent[]> {
  if (orderIds.length === 0) return [];
  if (pool) {
    try {
      const { rows } = await pool.query(
        `select * from tracking_events
          where order_id = any($1::uuid[])
          order by created_at asc`,
        [orderIds]
      );
      return rows as TrackingEvent[];
    } catch (err) {
      if (isUndefinedTable(err)) return [];
      throw err;
    }
  }
  const ids = new Set(orderIds);
  return memTrackingEvents
    .filter((e) => ids.has(e.order_id))
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

// Only the newest checkpoint per order — what an order row shows. The full
// timeline is fetched when someone opens it.
export async function listLatestTrackingEvents(orderIds: string[]): Promise<TrackingEvent[]> {
  if (orderIds.length === 0) return [];
  if (pool) {
    try {
      const { rows } = await pool.query(
        `select distinct on (order_id) *
           from tracking_events
          where order_id = any($1::uuid[])
          order by order_id, created_at desc`,
        [orderIds]
      );
      return rows as TrackingEvent[];
    } catch (err) {
      if (isUndefinedTable(err)) return [];
      throw err;
    }
  }
  const latest = new Map<string, TrackingEvent>();
  const ids = new Set(orderIds);
  for (const e of memTrackingEvents) {
    if (!ids.has(e.order_id)) continue;
    const prev = latest.get(e.order_id);
    if (!prev || e.created_at >= prev.created_at) latest.set(e.order_id, e);
  }
  return [...latest.values()];
}

export async function getLatestTrackingEvent(order_id: string): Promise<TrackingEvent | null> {
  if (pool) {
    try {
      const { rows } = await pool.query(
        "select * from tracking_events where order_id = $1 order by created_at desc limit 1",
        [order_id]
      );
      return (rows[0] as TrackingEvent) ?? null;
    } catch (err) {
      if (isUndefinedTable(err)) return null;
      throw err;
    }
  }
  const evs = memTrackingEvents
    .filter((e) => e.order_id === order_id)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  return evs[0] ?? null;
}

// --- Customer alerts (tracking-driven WhatsApp messages) ---------------------

// Idempotently make sure the customer_alerts table + indexes exist. Runs once
// per process (like ensureOrderNoSchema) so this feature self-heals on a DB
// that predates it, instead of silently swallowing "table does not exist".
async function ensureAlertsSchema(db: Queryable): Promise<void> {
  const tenantId = (await requireTenantSession()).tenantId;
  const ready = (g.__alertsReady ??= new Set());
  if (ready.has(tenantId)) return;
  if (await schemaIsCurrent(db, "alerts", ensureAlertsSchema)) {
    ready.add(tenantId);
    return;
  }
  await db.query(
    `create table if not exists customer_alerts (
       id         uuid primary key default gen_random_uuid(),
       order_id   uuid not null references orders(id) on delete cascade,
       kind       varchar not null,
       body       text not null,
       status     varchar not null default 'sent',
       created_at timestamptz not null default now()
     )`
  );
  await db.query(
    `create unique index if not exists uq_customer_alerts_sent
       on customer_alerts(order_id, kind) where status = 'sent'`
  );
  await db.query(
    "create index if not exists idx_customer_alerts_order on customer_alerts(order_id, created_at)"
  );
  await markSchemaCurrent(db, "alerts", ensureAlertsSchema);
  ready.add(tenantId);
}

export async function listCustomerAlerts(orderIds?: string[]): Promise<CustomerAlert[]> {
  if (orderIds?.length === 0) return [];
  if (pool) {
    await ensureAlertsSchema(pool);
    const { rows } = await pool.query(
      `select * from customer_alerts
        where $1::uuid[] is null or order_id = any($1::uuid[])
        order by created_at desc limit 2000`,
      [orderIds ?? null]
    );
    return rows as CustomerAlert[];
  }
  const ids = orderIds && new Set(orderIds);
  return [...memAlerts.values()]
    .filter((alert) => !ids || ids.has(alert.order_id))
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}

// Which of these orders have any customer alert — enough for a row to offer
// its alert history without shipping every message body to the browser.
export async function listAlertedOrderIds(orderIds: string[]): Promise<string[]> {
  if (orderIds.length === 0) return [];
  if (pool) {
    await ensureAlertsSchema(pool);
    const { rows } = await pool.query(
      "select distinct order_id from customer_alerts where order_id = any($1::uuid[])",
      [orderIds]
    );
    return rows.map((r) => r.order_id as string);
  }
  const ids = new Set(orderIds);
  return [...new Set([...memAlerts.values()].map((a) => a.order_id))].filter((id) => ids.has(id));
}

// Has this exact alert already been delivered for this order? The gate that
// stops the auto-sweep (and a careless manual click) from sending it twice.
export async function hasSentAlert(order_id: string, kind: AlertKind): Promise<boolean> {
  if (pool) {
    await ensureAlertsSchema(pool);
    const { rows } = await pool.query(
      "select 1 from customer_alerts where order_id = $1 and kind = $2 and status = 'sent' limit 1",
      [order_id, kind]
    );
    return rows.length > 0;
  }
  return [...memAlerts.values()].some(
    (a) => a.order_id === order_id && a.kind === kind && a.status === "sent"
  );
}

// Record the outcome of an alert send. A 'sent' row upserts onto the single
// allowed successful row per (order, kind) — so an intentional resend just
// refreshes its timestamp/body rather than piling up duplicates. 'failed' rows
// accumulate as an attempt log.
export async function recordCustomerAlert(
  order_id: string,
  kind: AlertKind,
  body: string,
  status: "sent" | "failed"
): Promise<CustomerAlert> {
  if (pool) {
    await ensureAlertsSchema(pool);
    if (status === "sent") {
      const { rows } = await pool.query(
        `insert into customer_alerts (order_id, kind, body, status, created_at)
         values ($1,$2,$3,'sent', now())
         on conflict (order_id, kind) where status = 'sent'
         do update set body = excluded.body, created_at = now()
         returning *`,
        [order_id, kind, body]
      );
      return rows[0] as CustomerAlert;
    }
    const { rows } = await pool.query(
      `insert into customer_alerts (order_id, kind, body, status)
       values ($1,$2,$3,'failed') returning *`,
      [order_id, kind, body]
    );
    return rows[0] as CustomerAlert;
  }
  const record: CustomerAlert = {
    id: randomUUID(),
    order_id,
    kind,
    body,
    status,
    created_at: new Date().toISOString(),
  };
  // Mirror the DB's single-sent-row rule; keep each failure as its own log line.
  const key = status === "sent" ? `sent:${order_id}:${kind}` : record.id;
  memAlerts.set(key, record);
  return record;
}

// --- Cash reconciliation (courier COD remittances) ---------------------------

async function ensureRemittanceSchema(db: Queryable): Promise<void> {
  const tenantId = (await requireTenantSession()).tenantId;
  const ready = (g.__remittancesReady ??= new Set());
  if (ready.has(tenantId)) return;
  if (await schemaIsCurrent(db, "remittances", ensureRemittanceSchema)) {
    ready.add(tenantId);
    return;
  }
  await ensureOrderSafetySchema(db);
  await db.query(`create table if not exists courier_remittances (
    id uuid primary key default gen_random_uuid(), invoice_no varchar not null unique,
    paid_at timestamptz not null, source_filename varchar not null,
    source_mime varchar not null, source_file bytea not null,
    line_count int not null, matched_count int not null default 0,
    gross_cod numeric not null, collected_cod numeric not null,
    delivery_charges numeric not null, commission numeric not null,
    invoice_vat numeric not null, additional_tax numeric not null default 0,
    other_deductions numeric not null default 0, invoice_payable numeric not null,
    expected_net numeric not null, amount_received numeric not null,
    variance numeric not null, cash_applied boolean not null default true,
    notes text not null default '', created_at timestamptz not null default now()
  )`);
  await db.query(`create table if not exists courier_remittance_lines (
    id uuid primary key default gen_random_uuid(),
    remittance_id uuid not null references courier_remittances(id) on delete cascade,
    matched_order_id uuid references orders(id) on delete set null,
    sales_account_id uuid references sales_accounts(id),
    order_date varchar not null default '', waybill_id varchar not null,
    order_no varchar not null default '', cod numeric not null,
    collected_cod numeric not null, vat numeric not null, commission numeric not null,
    delivery_charge numeric not null, payable numeric not null,
    settlement_amount numeric,
    status varchar not null default ''
  )`);
  await db.query("alter table courier_remittance_lines add column if not exists sales_account_id uuid references sales_accounts(id)");
  await db.query("alter table courier_remittance_lines add column if not exists settlement_amount numeric");
  await db.query(`create table if not exists seller_settlements (
    id uuid primary key default gen_random_uuid(),
    sales_account_id uuid not null references sales_accounts(id),
    amount_due numeric not null, amount_paid numeric not null,
    cash_applied boolean not null default true,
    payment_reference varchar not null default '', paid_at timestamptz not null,
    notes text not null default '', created_at timestamptz not null default now()
  )`);
  await db.query(`create table if not exists seller_settlement_lines (
    id uuid primary key default gen_random_uuid(),
    settlement_id uuid not null references seller_settlements(id) on delete cascade,
    remittance_line_id uuid not null references courier_remittance_lines(id),
    amount numeric not null, unique(remittance_line_id)
  )`);
  await db.query("alter table orders add column if not exists remitted_at timestamptz");
  await db.query(
    "alter table orders add column if not exists remittance_id uuid references courier_remittances(id) on delete set null"
  );
  await db.query(
    "create index if not exists idx_remittance_lines_batch on courier_remittance_lines(remittance_id)"
  );
  await markSchemaCurrent(db, "remittances", ensureRemittanceSchema);
  ready.add(tenantId);
}

export async function findRemittanceMatches(
  orderRefs: string[],
  waybills: string[]
): Promise<Array<{ order: Order; tracking_id: string | null }>> {
  if (pool) {
    await ensureRemittanceSchema(pool);
    const { rows } = await pool.query(
      `select o.*, m.tracking_id
       from orders o left join shipping_manifests m on m.order_id = o.id
       where m.tracking_id = any($1::text[])
          or o.id::text = any($2::text[])
          or o.order_no = any($2::text[])`,
      [waybills, orderRefs]
    );
    return rows.map((row) => ({ order: row as Order, tracking_id: row.tracking_id ?? null }));
  }
  const refs = new Set(orderRefs);
  const bills = new Set(waybills);
  return [...memOrders.values()]
    .map((order) => ({
      order,
      tracking_id: [...memManifests.values()].find((m) => m.order_id === order.id)?.tracking_id ?? null,
    }))
    .filter(({ order, tracking_id }) =>
      Boolean((tracking_id && bills.has(tracking_id)) || refs.has(order.id) || (order.order_no && refs.has(order.order_no)))
    );
}

export interface NewCourierRemittance {
  invoice: ParsedCourierInvoice;
  lines: Array<CourierInvoiceLine & { matched_order_id: string | null;
    sales_account_id: string;
    /** False for a fee the courier deducted without paying the order itself. */
    marks_paid?: boolean;
  }>;
  paid_at: string;
  source_filename: string;
  source_mime: string;
  source_file: Buffer;
  additional_tax: number;
  other_deductions: number;
  amount_received: number;
  cash_applied: boolean;
  notes: string;
}

export async function createCourierRemittance(input: NewCourierRemittance): Promise<CourierRemittance> {
  const expectedNet = Math.max(0, input.invoice.payable - input.additional_tax - input.other_deductions);
  const variance = Math.round((input.amount_received - expectedNet) * 100) / 100;
  const matchedIds = [...new Set(input.lines.flatMap((line) =>
    line.matched_order_id && line.marks_paid !== false ? [line.matched_order_id] : []
  ))];

  if (pool) {
    await ensureRemittanceSchema(pool);
    return withTransaction(async (db) => {
      const inserted = await db!.query(
        `insert into courier_remittances
          (invoice_no, paid_at, source_filename, source_mime, source_file, line_count,
           matched_count, gross_cod, collected_cod, delivery_charges, commission,
           invoice_vat, additional_tax, other_deductions, invoice_payable,
           expected_net, amount_received, variance, cash_applied, notes)
         values ($1,$2,$3,$4,$5,$6,0,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
         returning id, invoice_no, paid_at, source_filename, line_count, matched_count,
           gross_cod, collected_cod, delivery_charges, commission, invoice_vat,
           additional_tax, other_deductions, invoice_payable, expected_net,
           amount_received, variance, cash_applied, notes, created_at`,
        [
          input.invoice.invoice_no, input.paid_at, input.source_filename, input.source_mime,
          input.source_file, input.lines.length, input.invoice.gross_cod,
          input.invoice.collected_cod, input.invoice.delivery_charges, input.invoice.commission,
          input.invoice.vat, input.additional_tax, input.other_deductions, input.invoice.payable,
          expectedNet, input.amount_received, variance, input.cash_applied, input.notes,
        ]
      );
      const id = inserted.rows[0].id as string;
      let allocatedReceipt = 0;
      for (let index = 0; index < input.lines.length; index++) {
        const line = input.lines[index];
        const settlementAmount = index === input.lines.length - 1
          ? Math.round((input.amount_received - allocatedReceipt) * 100) / 100
          : Math.round((input.invoice.payable > 0 ? line.payable / input.invoice.payable * input.amount_received : 0) * 100) / 100;
        allocatedReceipt = Math.round((allocatedReceipt + settlementAmount) * 100) / 100;
        await db!.query(
          `insert into courier_remittance_lines
            (remittance_id, matched_order_id, sales_account_id, order_date, waybill_id, order_no, cod,
             collected_cod, vat, commission, delivery_charge, payable, settlement_amount, status)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
          [id, line.matched_order_id, line.sales_account_id, line.order_date, line.waybill_id, line.order_no,
           line.cod, line.collected_cod, line.vat, line.commission,
           line.delivery_charge, line.payable, settlementAmount, line.status]
        );
      }
      let matchedCount = 0;
      if (matchedIds.length > 0) {
        // Paid after we recorded a return: the courier re-sent it. Going through
        // updateOrderStatus takes the unit back out of stock.
        const { rows: returned } = await db!.query(
          "select id from orders where id = any($1::uuid[]) and order_status = 'returned' and remitted_at is null",
          [matchedIds]
        );
        for (const row of returned) await updateOrderStatus(String(row.id), "delivered", db);
        const updated = await db!.query(
          `update orders set order_status = 'delivered', remitted_at = $1, remittance_id = $2
           where id = any($3::uuid[]) and order_status in ('booked', 'delivered') and remitted_at is null
           returning id`,
          [input.paid_at, id, matchedIds]
        );
        matchedCount = updated.rows.length;
      }
      await db!.query("update courier_remittances set matched_count = $1 where id = $2", [matchedCount, id]);
      if (input.cash_applied) {
        await db!.query("update business_settings set bank_cash = bank_cash + $1 where id = 1", [input.amount_received]);
      }
      return { ...inserted.rows[0], matched_count: matchedCount } as CourierRemittance;
    });
  }

  if ([...memRemittances.values()].some((batch) => batch.invoice_no === input.invoice.invoice_no)) {
    throw new Error("This invoice has already been recorded");
  }
  const id = randomUUID();
  let matchedCount = 0;
  for (const orderId of matchedIds) {
    const stored = memOrders.get(orderId);
    if (stored?.order_status === "returned" && !stored.remitted_at) {
      await updateOrderStatus(orderId, "delivered", null);
    }
    const order = memOrders.get(orderId);
    if (
      order &&
      (order.order_status === "booked" || order.order_status === "delivered") &&
      !order.remitted_at
    ) {
      memOrders.set(orderId, {
        ...order,
        order_status: "delivered",
        remitted_at: input.paid_at,
        remittance_id: id,
      });
      matchedCount++;
    }
  }
  let allocatedReceipt = 0;
  for (let index = 0; index < input.lines.length; index++) {
    const line = input.lines[index];
    if (!line.matched_order_id) continue;
    const order = memOrders.get(line.matched_order_id);
    const settlementAmount = index === input.lines.length - 1
      ? Math.round((input.amount_received - allocatedReceipt) * 100) / 100
      : Math.round((input.invoice.payable > 0 ? line.payable / input.invoice.payable * input.amount_received : 0) * 100) / 100;
    allocatedReceipt = Math.round((allocatedReceipt + settlementAmount) * 100) / 100;
    memRemittanceLines.push({
      remittance_line_id: randomUUID(),
      sales_account_id: line.sales_account_id || order?.sales_account_id || DEFAULT_SALES_ACCOUNT_ID,
      waybill_id: line.waybill_id,
      order_no: line.order_no,
      customer_name: order?.customer_name ?? "",
      amount: settlementAmount,
      settled: false,
    });
  }
  if (input.cash_applied) {
    const settings = g.__cyborgSettings ?? DEFAULT_SETTINGS;
    g.__cyborgSettings = { ...settings, bank_cash: settings.bank_cash + input.amount_received };
  }
  const batch: CourierRemittance = {
    id, invoice_no: input.invoice.invoice_no, paid_at: input.paid_at,
    source_filename: input.source_filename, line_count: input.lines.length, matched_count: matchedCount,
    gross_cod: input.invoice.gross_cod, collected_cod: input.invoice.collected_cod,
    delivery_charges: input.invoice.delivery_charges, commission: input.invoice.commission,
    invoice_vat: input.invoice.vat, additional_tax: input.additional_tax,
    other_deductions: input.other_deductions, invoice_payable: input.invoice.payable,
    expected_net: expectedNet, amount_received: input.amount_received, variance,
    cash_applied: input.cash_applied, notes: input.notes, created_at: new Date().toISOString(),
  };
  memRemittances.set(id, batch);
  memRemittanceFiles.set(id, { data: input.source_file, filename: input.source_filename, mime: input.source_mime });
  return batch;
}

export async function listCourierRemittances(): Promise<CourierRemittance[]> {
  if (pool) {
    await ensureRemittanceSchema(pool);
    const { rows } = await pool.query(
      `select id, invoice_no, paid_at, source_filename, line_count, matched_count,
        gross_cod, collected_cod, delivery_charges, commission, invoice_vat,
        additional_tax, other_deductions, invoice_payable, expected_net,
        amount_received, variance, cash_applied, notes, created_at
       from courier_remittances order by paid_at desc limit 52`
    );
    return rows as CourierRemittance[];
  }
  return [...memRemittances.values()].sort((a, b) => b.paid_at.localeCompare(a.paid_at));
}

export interface PayoutEstimateData {
  parcels: OutstandingParcel[];
  charge_history: ChargeSample[];
  latest_invoice: LatestInvoiceTotals | null;
  last_paid_at: string | null;
}

/**
 * Everything the payout estimate needs, kept small: unsettled delivered orders
 * with their delivery event, and past invoice charges pre-aggregated per place
 * (a few hundred rows however many invoices exist).
 */
export async function getPayoutEstimateData(): Promise<PayoutEstimateData> {
  if (pool) {
    await ensureRemittanceSchema(pool);
    const [parcels, history, latest] = await Promise.all([
      pool.query(
        `select o.id as order_id, o.total_cod, coalesce(o.city, '') as city, coalesce(o.district, '') as district,
                d.occurred_at as delivered_at,
                coalesce(d.raw_payload->>'status_name', '') as delivered_status,
                coalesce(d.reason, '') as delivered_remarks
         from orders o
         left join lateral (
           select e.occurred_at, e.raw_payload, e.reason from delivery_events e
           where e.order_id = o.id and e.status = 'delivered'
           order by e.occurred_at desc limit 1
         ) d on true
         where o.order_status = 'delivered' and o.remitted_at is null`
      ),
      // Last six months only, so a courier tariff change works its way in.
      pool.query(
        `select coalesce(o.city, '') as city, coalesce(o.district, '') as district,
                l.delivery_charge, count(*)::int as count
         from courier_remittance_lines l
         join courier_remittances r on r.id = l.remittance_id
         join orders o on o.id = l.matched_order_id
         where r.paid_at > now() - interval '180 days'
           and l.status !~* '^returned' -- a return charge is not a delivery tariff
         group by 1, 2, 3`
      ),
      pool.query(
        `select collected_cod, commission, invoice_vat, delivery_charges, paid_at
         from courier_remittances order by paid_at desc limit 1`
      ),
    ]);
    const last = latest.rows[0] as (LatestInvoiceTotals & { paid_at: string | Date }) | undefined;
    const iso = (value: string | Date | null) => (value == null ? null : new Date(value).toISOString());
    return {
      parcels: parcels.rows.map((row) => ({
        order_id: String(row.order_id),
        total_cod: Number(row.total_cod),
        city: String(row.city),
        district: String(row.district),
        delivered_at: iso(row.delivered_at as string | Date | null),
        delivered_status: String(row.delivered_status),
        delivered_remarks: String(row.delivered_remarks),
      })),
      charge_history: history.rows.map((row) => ({
        city: String(row.city),
        district: String(row.district),
        delivery_charge: Number(row.delivery_charge),
        count: Number(row.count),
      })),
      latest_invoice: last
        ? {
            collected_cod: Number(last.collected_cod),
            commission: Number(last.commission),
            invoice_vat: Number(last.invoice_vat),
            delivery_charges: Number(last.delivery_charges),
          }
        : null,
      last_paid_at: last ? iso(last.paid_at) : null,
    };
  }

  const deliveredEvents = new Map<string, DeliveryEvent>();
  for (const event of memDeliveryEvents.values()) {
    if (event.status !== "delivered") continue;
    const seen = deliveredEvents.get(event.order_id);
    if (!seen || seen.occurred_at < event.occurred_at) deliveredEvents.set(event.order_id, event);
  }
  const latest = [...memRemittances.values()].sort((a, b) => b.paid_at.localeCompare(a.paid_at))[0];
  return {
    parcels: [...memOrders.values()]
      .filter((order) => order.order_status === "delivered" && !order.remitted_at)
      .map((order) => {
        const event = deliveredEvents.get(order.id);
        return {
          order_id: order.id,
          total_cod: Number(order.total_cod),
          city: order.city ?? "",
          district: order.district ?? "",
          delivered_at: event?.occurred_at ?? null,
          delivered_status: String(event?.raw_payload?.status_name ?? ""),
          delivered_remarks: event?.reason ?? "",
        };
      }),
    // The in-memory store keeps no per-line charges; the estimate falls back
    // to the settings charge.
    charge_history: [],
    latest_invoice: latest
      ? {
          collected_cod: latest.collected_cod,
          commission: latest.commission,
          invoice_vat: latest.invoice_vat,
          delivery_charges: latest.delivery_charges,
        }
      : null,
    last_paid_at: latest?.paid_at ?? null,
  };
}

export interface SellerPayoutAccount {
  sales_account: SalesAccount;
  line_count: number;
  amount_due: number;
  lines: SellerSettlementLine[];
}

export async function listSellerPayouts(): Promise<{
  outstanding: SellerPayoutAccount[];
  settlements: SellerSettlement[];
}> {
  if (pool) {
    await ensureRemittanceSchema(pool);
    const { rows: accounts } = await pool.query(
      "select * from sales_accounts where active = true and is_default = false order by created_at"
    );
    const outstanding: SellerPayoutAccount[] = [];
    for (const account of accounts as SalesAccount[]) {
      const { rows } = await pool.query(
        `select l.id as remittance_line_id, l.waybill_id, l.order_no,
                coalesce(o.customer_name, '') as customer_name, coalesce(l.settlement_amount, l.payable) as amount
         from courier_remittance_lines l
         left join orders o on o.id = l.matched_order_id
         where coalesce(l.sales_account_id, o.sales_account_id) = $1
           and l.matched_order_id is not null
           and not exists (select 1 from seller_settlement_lines sl where sl.remittance_line_id = l.id)
         order by l.order_date, l.waybill_id`,
        [account.id]
      );
      const lines = rows as SellerSettlementLine[];
      outstanding.push({
        sales_account: account,
        line_count: lines.length,
        amount_due: Math.round(lines.reduce((sum, line) => sum + Number(line.amount), 0) * 100) / 100,
        lines,
      });
    }
    const { rows: settlements } = await pool.query(
      `select s.*, a.name as sales_account_name, count(sl.id)::int as line_count
       from seller_settlements s join sales_accounts a on a.id = s.sales_account_id
       left join seller_settlement_lines sl on sl.settlement_id = s.id
       group by s.id, a.name order by s.paid_at desc limit 52`
    );
    return { outstanding, settlements: settlements as SellerSettlement[] };
  }
  seedMemSalesAccounts();
  const outstanding = [...memSalesAccounts.values()].filter((a) => !a.is_default && a.active).map((account) => {
    const lines = memRemittanceLines.filter((line) => line.sales_account_id === account.id && !line.settled);
    return {
      sales_account: account,
      line_count: lines.length,
      amount_due: Math.round(lines.reduce((sum, line) => sum + line.amount, 0) * 100) / 100,
      lines: lines.map((line) => ({
        remittance_line_id: line.remittance_line_id, waybill_id: line.waybill_id,
        order_no: line.order_no, customer_name: line.customer_name, amount: line.amount,
      })),
    };
  });
  return { outstanding, settlements: [...memSellerSettlements.values()].sort((a, b) => b.paid_at.localeCompare(a.paid_at)) };
}

export async function createSellerSettlement(input: {
  sales_account_id: string;
  paid_at: string;
  payment_reference: string;
  notes: string;
  cash_applied: boolean;
}): Promise<SellerSettlement> {
  if (pool) {
    await ensureRemittanceSchema(pool);
    return withTransaction(async (db) => {
      const accountResult = await db!.query(
        "select * from sales_accounts where id = $1 and active = true and is_default = false",
        [input.sales_account_id]
      );
      const account = accountResult.rows[0] as SalesAccount | undefined;
      if (!account) throw new Error("Seller account not found");
      const lineResult = await db!.query(
        `select l.id, coalesce(l.settlement_amount, l.payable) as payable
         from courier_remittance_lines l left join orders o on o.id = l.matched_order_id
         where coalesce(l.sales_account_id, o.sales_account_id) = $1
           and l.matched_order_id is not null
           and not exists (select 1 from seller_settlement_lines sl where sl.remittance_line_id = l.id)
         for update of l`,
        [input.sales_account_id]
      );
      if (!lineResult.rows.length) throw new Error("There are no unpaid remittance lines for this seller");
      const due = Math.round(lineResult.rows.reduce((sum, line) => sum + Number(line.payable), 0) * 100) / 100;
      const inserted = await db!.query(
        `insert into seller_settlements
          (sales_account_id,amount_due,amount_paid,cash_applied,payment_reference,paid_at,notes)
         values ($1,$2,$2,$3,$4,$5,$6) returning *`,
        [input.sales_account_id, due, input.cash_applied, input.payment_reference.slice(0, 255), input.paid_at, input.notes.slice(0, 2000)]
      );
      const settlement = inserted.rows[0];
      for (const line of lineResult.rows) {
        await db!.query(
          "insert into seller_settlement_lines (settlement_id,remittance_line_id,amount) values ($1,$2,$3)",
          [settlement.id, line.id, line.payable]
        );
      }
      if (input.cash_applied) {
        await db!.query("update business_settings set bank_cash = bank_cash - $1 where id = 1", [due]);
      }
      return {
        ...settlement,
        sales_account_name: account.name,
        line_count: lineResult.rows.length,
      } as SellerSettlement;
    });
  }
  seedMemSalesAccounts();
  const account = memSalesAccounts.get(input.sales_account_id);
  if (!account || account.is_default) throw new Error("Seller account not found");
  const lines = memRemittanceLines.filter((line) => line.sales_account_id === account.id && !line.settled);
  if (!lines.length) throw new Error("There are no unpaid remittance lines for this seller");
  const due = Math.round(lines.reduce((sum, line) => sum + line.amount, 0) * 100) / 100;
  const now = new Date().toISOString();
  const settlement: SellerSettlement = {
    id: randomUUID(), sales_account_id: account.id, sales_account_name: account.name,
    line_count: lines.length, amount_due: due, amount_paid: due, cash_applied: input.cash_applied,
    payment_reference: input.payment_reference, paid_at: input.paid_at, notes: input.notes, created_at: now,
  };
  lines.forEach((line) => { line.settled = true; });
  memSellerSettlements.set(settlement.id, settlement);
  memSellerSettlementLines.set(settlement.id, lines.map((line) => ({
    remittance_line_id: line.remittance_line_id, waybill_id: line.waybill_id,
    order_no: line.order_no, customer_name: line.customer_name, amount: line.amount,
  })));
  if (input.cash_applied) {
    const settings = g.__cyborgSettings ?? DEFAULT_SETTINGS;
    g.__cyborgSettings = { ...settings, bank_cash: settings.bank_cash - due };
  }
  return settlement;
}

export async function getCourierRemittanceFile(id: string): Promise<{ data: Buffer; filename: string; mime: string } | null> {
  if (pool) {
    await ensureRemittanceSchema(pool);
    const { rows } = await pool.query(
      "select source_file, source_filename, source_mime from courier_remittances where id = $1",
      [id]
    );
    return rows[0]
      ? { data: rows[0].source_file as Buffer, filename: rows[0].source_filename, mime: rows[0].source_mime }
      : null;
  }
  return memRemittanceFiles.get(id) ?? null;
}

// --- Ad spend (manual daily entry, feeds ROAS) --------------------------------

export async function listAdSpend(): Promise<AdSpend[]> {
  if (pool) {
    try {
      const { rows } = await pool.query(
        "select day, amount from ad_spend order by day desc limit 60"
      );
      return rows as AdSpend[];
    } catch (err) {
      if (isUndefinedTable(err)) return []; // migration not run yet — additive feature
      throw err;
    }
  }
  return [...memAdSpend.entries()]
    .map(([day, amount]) => ({ day, amount }))
    .sort((a, b) => b.day.localeCompare(a.day))
    .slice(0, 60);
}

// Every logged day counts towards profit, but the reports only look at single
// days back to the start of the month 14 days ago (`today` is a Colombo date).
// Older months arrive as one total each, dated the 1st, so this stays small.
export async function listAdSpendForMetrics(today: string): Promise<AdSpend[]> {
  if (pool) {
    try {
      const { rows } = await pool.query(
        `select case when day >= date_trunc('month', $1::date - 14)::date then day
                     else date_trunc('month', day)::date end as day,
                sum(amount) as amount
           from ad_spend group by 1 order by 1 desc`,
        [today]
      );
      return rows as AdSpend[];
    } catch (err) {
      if (isUndefinedTable(err)) return [];
      throw err;
    }
  }
  return [...memAdSpend.entries()]
    .map(([day, amount]) => ({ day, amount }))
    .sort((a, b) => b.day.localeCompare(a.day));
}

export async function upsertAdSpend(day: string, amount: number): Promise<void> {
  if (pool) {
    const write = () =>
      pool!.query(
        `insert into ad_spend (day, amount) values ($1, $2)
         on conflict (day) do update set amount = excluded.amount`,
        [day, amount]
      );
    try {
      await write();
    } catch (err) {
      if (!isUndefinedTable(err)) throw err;
      // Self-migrate on first use.
      await pool.query(
        "create table if not exists ad_spend (day date primary key, amount numeric not null default 0)"
      );
      await write();
    }
    return;
  }
  memAdSpend.set(day, amount);
}

// --- Chat states (Cyborg OS) -----------------------------------------------

export async function listChatStates(): Promise<ChatState[]> {
  if (pool) {
    const { rows } = await pool.query("select * from chat_states limit 1000");
    return rows as ChatState[];
  }
  return [...memChatStates.values()];
}

export async function listChatStatesForFollowUps(states: ChatStateValue[]): Promise<ChatState[]> {
  if (states.length === 0) return [];
  if (pool) {
    const { rows } = await pool.query(
      "select * from chat_states where state = any($1::varchar[]) order by updated_at desc limit 1000",
      [states]
    );
    return rows as ChatState[];
  }
  const allowed = new Set(states);
  return [...memChatStates.values()].filter((s) => allowed.has(s.state));
}

export async function listChatStatesByPhoneKeys(
  phoneKeys: string[]
): Promise<Map<string, ChatStateValue>> {
  const keys = [...new Set(phoneKeys.filter((k) => k.length === 9))];
  if (keys.length === 0) return new Map();
  if (pool) {
    const { rows } = await pool.query(
      `select distinct on (k) k, state
         from (
           select right(regexp_replace(coalesce(phone_number, ''), '\\D', '', 'g'), 9) as k,
                  state, updated_at
             from chat_states
         ) s
        where k = any($1::text[])
        order by k, updated_at desc`,
      [keys]
    );
    return new Map(rows.map((r) => [String(r.k), r.state as ChatStateValue]));
  }
  const wanted = new Set(keys);
  const out = new Map<string, ChatStateValue>();
  for (const s of memChatStates.values()) {
    const k = s.phone_number.replace(/\D/g, "").slice(-9);
    if (wanted.has(k) && !out.has(k)) out.set(k, s.state);
  }
  return out;
}

// One customer's chat state by phone key — the agent used to read every
// chat state to find this one row.
export async function getChatStateByPhoneKey(key: string): Promise<ChatState | null> {
  if (key.length < 9) return null;
  if (pool) {
    const { rows } = await pool.query(
      `select * from chat_states
        where right(regexp_replace(coalesce(phone_number, ''), '\\D', '', 'g'), 9) = $1
        order by updated_at desc limit 1`,
      [key]
    );
    return (rows[0] as ChatState) ?? null;
  }
  return (
    [...memChatStates.values()].find((s) => s.phone_number.replace(/\D/g, "").slice(-9) === key) ?? null
  );
}

export async function upsertChatState(
  phone_number: string,
  chat_id: string,
  state: ChatStateValue,
  display_name?: string | null
): Promise<ChatState> {
  if (pool) {
    // coalesce keeps an existing display name when this call doesn't carry one.
    const { rows } = await pool.query(
      `insert into chat_states (phone_number, chat_id, display_name, state, updated_at)
       values ($1,$2,$3,$4, now())
       on conflict (phone_number) do update set
         chat_id = excluded.chat_id,
         display_name = coalesce(excluded.display_name, chat_states.display_name),
         state = excluded.state,
         updated_at = now()
       returning *`,
      [phone_number, chat_id, display_name ?? null, state]
    );
    return rows[0] as ChatState;
  }
  const record: ChatState = {
    phone_number,
    chat_id,
    display_name: display_name ?? memChatStates.get(phone_number)?.display_name ?? null,
    state,
    updated_at: new Date().toISOString(),
  };
  memChatStates.set(phone_number, record);
  return record;
}

export async function deleteChatState(phoneNumber: string, chatId: string): Promise<number> {
  if (pool) {
    const result = await pool.query(
      "delete from chat_states where phone_number = $1 or chat_id = $2",
      [phoneNumber, chatId]
    );
    return result.rowCount ?? 0;
  }
  let deleted = 0;
  for (const [key, state] of memChatStates) {
    if (key !== phoneNumber && state.chat_id !== chatId) continue;
    memChatStates.delete(key);
    deleted += 1;
  }
  return deleted;
}

// --- Business settings (gamified net-worth counter) -------------------------

export async function getSettings(): Promise<BusinessSettings> {
  if (pool) {
    await ensureOrderNoSchema(pool); // order_prefix column may be newer than the DB
    const { rows } = await pool.query(
      `select bank_cash, stock_units, stock_unit_cost,
              business_name, business_address, business_phone_1, business_phone_2,
              order_prefix, templates,
              courier_cost_base, courier_return_cost, courier_cost_overrides,
              gemini_api_key
       from business_settings where id = 1`
    );
    return rows[0] ? { ...DEFAULT_SETTINGS, ...(rows[0] as Partial<BusinessSettings>) } : DEFAULT_SETTINGS;
  }
  return g.__cyborgSettings ?? DEFAULT_SETTINGS;
}

export async function updateSettings(settings: BusinessSettings): Promise<BusinessSettings> {
  if (pool) {
    await ensureOrderNoSchema(pool);
    await pool.query(
      `insert into business_settings
         (id, bank_cash, stock_units, stock_unit_cost,
          business_name, business_address, business_phone_1, business_phone_2, order_prefix, templates,
          courier_cost_base, courier_return_cost, courier_cost_overrides, gemini_api_key)
       values (1,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       on conflict (id) do update set
         bank_cash = excluded.bank_cash,
         stock_units = excluded.stock_units,
         stock_unit_cost = excluded.stock_unit_cost,
         business_name = excluded.business_name,
         business_address = excluded.business_address,
         business_phone_1 = excluded.business_phone_1,
         business_phone_2 = excluded.business_phone_2,
         order_prefix = excluded.order_prefix,
         templates = excluded.templates,
         courier_cost_base = excluded.courier_cost_base,
         courier_return_cost = excluded.courier_return_cost,
         courier_cost_overrides = excluded.courier_cost_overrides,
         gemini_api_key = excluded.gemini_api_key`,
      [
        settings.bank_cash,
        settings.stock_units,
        settings.stock_unit_cost,
        settings.business_name,
        settings.business_address,
        settings.business_phone_1,
        settings.business_phone_2,
        settings.order_prefix || "DC",
        JSON.stringify(settings.templates ?? {}),
        settings.courier_cost_base,
        settings.courier_return_cost,
        JSON.stringify(settings.courier_cost_overrides ?? {}),
        settings.gemini_api_key ?? "",
      ]
    );
    return settings;
  }
  g.__cyborgSettings = settings;
  return settings;
}
