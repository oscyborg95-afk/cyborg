-- Cyborg-V1 core tables. Run this in the Supabase SQL editor.

create extension if not exists "pgcrypto";

-- Short, human-friendly order numbers (DC-1001, DC-1002, …). The prefix lives in
-- business_settings.order_prefix; this sequence supplies the running number.
create sequence if not exists order_number_seq start 1001;

-- Several sellers/brands can share one tenant's WhatsApp and courier account
-- while keeping order ownership and weekly payouts separate.
create table if not exists sales_accounts (
  id uuid primary key default gen_random_uuid(),
  name varchar(120) not null,
  code varchar(20) not null unique,
  color varchar(20) not null default '#6b7280',
  is_default boolean not null default false,
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create unique index if not exists uq_sales_accounts_default on sales_accounts(is_default) where is_default;
insert into sales_accounts (id, name, code, color, is_default)
values
  ('00000000-0000-4000-8000-000000000001', 'My business', 'OWN', '#2f855a', true),
  ('00000000-0000-4000-8000-000000000002', 'Sister', 'SISTER', '#7c3aed', false)
on conflict (id) do nothing;

create table if not exists orders (
  id             uuid primary key default gen_random_uuid(),
  sales_account_id uuid not null default '00000000-0000-4000-8000-000000000001' references sales_accounts(id),
  order_no       varchar, -- short reference sent to the courier, e.g. "DC-1001"
  customer_name  varchar not null,
  phone_number   varchar not null,
  phone_2        varchar not null default '',
  raw_address    text not null,
  parsed_address text not null,
  city           varchar not null default '',
  city_id        int,
  district       varchar not null,
  item_name      varchar not null default '',
  items          jsonb, -- [{product_id,name,qty,price}] for multi-product orders
  product_price  numeric not null default 0,
  shipping_fee   numeric not null default 0,
  discount       numeric not null default 0, -- genuine price reductions only
  total_cod      numeric not null default 0, -- what the courier collects: 0 when prepaid
  -- cod | bank_transfer | replacement. Prepaid methods ship at total_cod 0 but
  -- a bank transfer still earned full revenue; a replacement earned nothing.
  payment_method varchar not null default 'cod',
  -- Bank transfers: did the money arrive? paid | unpaid | null = not checked yet.
  bank_payment_status varchar,
  bank_checked_at timestamptz,
  -- The order whose packing mistake this replacement parcel is fixing.
  replaces_order_id uuid references orders(id) on delete set null,
  order_status   varchar not null default 'pending', -- pending → booked → delivered | returned; booked/pending → cancelled
  idempotency_key varchar,
  booking_claimed_at timestamptz,
  archived_at    timestamptz,
  created_at     timestamptz not null default now()
);

-- Product presets with physical stock. Stock moves with order status:
-- booked/delivered = out of the shed, pending/returned = in the shed.
create table if not exists products (
  id          uuid primary key default gen_random_uuid(),
  name        varchar not null,
  price       numeric not null default 0,
  unit_cost   numeric not null default 0,
  stock_units int not null default 0,
  created_at  timestamptz not null default now()
);

-- Replenishment control: supplier rules, closures, and a durable purchase audit.
create sequence if not exists purchase_order_number_seq start 1001;
create table if not exists suppliers (
  id uuid primary key default gen_random_uuid(),
  name varchar not null,
  whatsapp_phone varchar not null,
  lead_time_working_days int not null default 1 check (lead_time_working_days between 1 and 30),
  working_weekdays jsonb not null default '[1,2,3,4,5,6]'::jsonb,
  active boolean not null default true,
  automatic_send boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table if not exists product_supplier_configs (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references products(id) on delete cascade,
  supplier_id uuid not null references suppliers(id) on delete cascade,
  moq int not null default 1 check (moq > 0),
  pack_size int not null default 1 check (pack_size > 0),
  supplier_sku varchar not null default '',
  unit_cost numeric,
  preferred boolean not null default false,
  target_cover_days int not null default 14 check (target_cover_days between 1 and 90),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(product_id, supplier_id)
);
create unique index if not exists uq_product_preferred_supplier on product_supplier_configs(product_id) where preferred;
create table if not exists courier_closures (
  id uuid primary key default gen_random_uuid(),
  date date not null,
  name varchar not null,
  supplier_id uuid references suppliers(id) on delete cascade,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(date, supplier_id)
);
create index if not exists idx_courier_closures_date on courier_closures(date);
create table if not exists purchase_orders (
  id uuid primary key default gen_random_uuid(),
  reference varchar not null unique,
  supplier_id uuid not null references suppliers(id),
  status varchar not null default 'draft' check (status in ('draft','sent','confirmed','received','cancelled','failed')),
  recommendation_snapshot jsonb not null default '{}'::jsonb,
  message_body text not null default '',
  expected_delivery_date date not null,
  dedupe_key varchar not null unique,
  automatic boolean not null default false,
  sent_at timestamptz,
  received_at timestamptz,
  error text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists idx_purchase_orders_status on purchase_orders(status, created_at desc);
create table if not exists purchase_order_lines (
  id uuid primary key default gen_random_uuid(),
  purchase_order_id uuid not null references purchase_orders(id) on delete cascade,
  product_id uuid not null references products(id),
  recommended_quantity int not null,
  ordered_quantity int not null,
  received_quantity int not null default 0,
  unit_cost numeric,
  unique(purchase_order_id, product_id)
);
create index if not exists idx_purchase_order_lines_product on purchase_order_lines(product_id);
create table if not exists purchase_order_receipts (
  id uuid primary key default gen_random_uuid(),
  purchase_order_line_id uuid not null references purchase_order_lines(id) on delete cascade,
  idempotency_key varchar not null,
  quantity int not null,
  unit_cost numeric not null,
  created_at timestamptz not null default now(),
  unique(purchase_order_line_id, idempotency_key)
);

create table if not exists shipping_manifests (
  id              uuid primary key default gen_random_uuid(),
  order_id        uuid not null references orders(id) on delete cascade,
  courier_name    varchar not null,
  tracking_id     varchar not null,
  pdf_label_url   text,
  last_checkpoint varchar,
  courier_branch  varchar, -- Trans Express branch holding the parcel (tracking API branch_name)
  created_at      timestamptz not null default now()
);
create unique index if not exists uq_shipping_manifests_order on shipping_manifests(order_id);

-- Per-order courier tracking timeline: one row per status change observed.
create table if not exists tracking_events (
  id         uuid primary key default gen_random_uuid(),
  order_id   uuid not null references orders(id) on delete cascade,
  checkpoint varchar not null,
  outcome    varchar not null default 'in_transit', -- booked | in_transit | delivered | returned
  created_at timestamptz not null default now()
);
create index if not exists idx_tracking_events_order on tracking_events(order_id, created_at);
create index if not exists idx_tracking_events_outcome on tracking_events(outcome, created_at);

-- Record of the automated tracking-driven customer WhatsApp alerts actually
-- sent (out for delivery / delivered / returned), so the same alert is never
-- sent twice and failed sends stay visible for a manual retry.
create table if not exists customer_alerts (
  id         uuid primary key default gen_random_uuid(),
  order_id   uuid not null references orders(id) on delete cascade,
  kind       varchar not null, -- out_for_delivery | delivered | returned
  body       text not null,    -- the exact message text sent
  status     varchar not null default 'sent', -- sent | failed
  created_at timestamptz not null default now()
);
-- At most one SUCCESSFUL send per (order, kind) — makes double-sending the same
-- alert structurally impossible; failed attempts are unconstrained (a log).
create unique index if not exists uq_customer_alerts_sent
  on customer_alerts(order_id, kind) where status = 'sent';
create index if not exists idx_customer_alerts_order on customer_alerts(order_id, created_at);

-- Cyborg OS: per-customer chat state machine (drives the dynamic action bar).
create table if not exists chat_states (
  phone_number varchar primary key,
  chat_id      varchar not null,
  display_name varchar,
  state        varchar not null default 'NEW', -- NEW → AWAITING_ADDRESS → AWAITING_CONFIRMATION → CONFIRMED → SHIPPED
  updated_at   timestamptz not null default now()
);

-- Customer intelligence. phone_key is the stable last nine digits used across
-- local and international WhatsApp number formats.
create table if not exists customer_profiles (
  phone_key           varchar(9) primary key,
  primary_phone       varchar not null,
  display_name        varchar not null default '',
  preferred_language  varchar not null default 'auto',
  language_locked     boolean not null default false,
  tags                jsonb not null default '[]'::jsonb,
  notes               text not null default '',
  ai_enabled          boolean not null default true,
  ai_paused_until     timestamptz,
  last_inbound_at     timestamptz,
  last_outbound_at    timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
alter table customer_profiles
  add column if not exists language_locked boolean not null default false;

create table if not exists customer_events (
  id          uuid primary key default gen_random_uuid(),
  phone_key   varchar(9) not null,
  chat_id     varchar,
  kind        varchar not null,
  source      varchar not null,
  payload     jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now()
);
create index if not exists idx_customer_events_phone
  on customer_events(phone_key, created_at desc);

-- Durable exception queue. unique_key lets repeated syncs refresh an open item
-- instead of flooding the operator with duplicates.
create table if not exists attention_items (
  id              uuid primary key default gen_random_uuid(),
  unique_key      varchar not null unique,
  phone_key       varchar(9) not null,
  chat_id         varchar,
  kind            varchar not null,
  priority        varchar not null default 'medium',
  title           varchar not null,
  summary         text not null default '',
  status          varchar not null default 'open',
  due_at          timestamptz,
  snoozed_until   timestamptz,
  payload         jsonb not null default '{}'::jsonb,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  resolved_at     timestamptz
);
create index if not exists idx_attention_open
  on attention_items(status, priority, updated_at desc);

create table if not exists ai_agent_config (
  id                  int primary key default 1,
  mode                varchar not null default 'draft',
  min_confidence      numeric not null default 0.78,
  reply_delay_seconds int not null default 6,
  business_context    text not null default '',
  personality         text not null default
    'You sell for a small Sri Lankan online shop and you know the products well. Friendly, direct, a little informal — the way a good shop assistant talks to a regular. You help people decide rather than pushing them, and you say so plainly when you are not sure.',
  quiet_hours_start   varchar not null default '22:00',
  quiet_hours_end     varchar not null default '07:00',
  updated_at          timestamptz not null default now()
);
insert into ai_agent_config (id) values (1) on conflict do nothing;

create table if not exists ai_agent_runs (
  id                 uuid primary key default gen_random_uuid(),
  trigger_message_id varchar not null unique,
  phone_key          varchar(9) not null,
  chat_id            varchar not null,
  intent             varchar,
  language           varchar,
  confidence         numeric not null default 0,
  decision           jsonb,
  reply              text not null default '',
  status             varchar not null default 'processing',
  error              text not null default '',
  created_at         timestamptz not null default now(),
  completed_at       timestamptz
);
alter table ai_agent_runs
  add column if not exists feedback_status varchar not null default 'none',
  add column if not exists feedback_reason text not null default '',
  add column if not exists final_reply text not null default '',
  add column if not exists reviewed_at timestamptz;
create index if not exists idx_ai_agent_runs_phone
  on ai_agent_runs(phone_key, created_at desc);

create table if not exists ai_lead_memory (
  phone_key             varchar(9) primary key,
  detected_language     varchar,
  language_style        varchar,
  language_confidence   numeric not null default 0,
  language_observations int not null default 0,
  interested_product    varchar not null default '',
  quantity              int,
  customer_need         text not null default '',
  objection             text not null default '',
  buying_intent         varchar not null default 'low',
  collected_fields      jsonb not null default '[]'::jsonb,
  last_question         text not null default '',
  next_action           text not null default '',
  updated_at            timestamptz not null default now()
);

-- Approved, privacy-scrubbed examples from successful delivered-order chats.
-- Only customer/reply pairs are retained; raw histories and direct contact data are not copied.
create table if not exists ai_learning_conversations (
  id             uuid primary key default gen_random_uuid(),
  phone_key      varchar(9) not null unique,
  chat_id        varchar not null,
  customer_name  varchar not null default '',
  order_nos      jsonb not null default '[]'::jsonb,
  products       jsonb not null default '[]'::jsonb,
  language_style varchar not null default 'en',
  message_count  int not null default 0,
  pairs          jsonb not null default '[]'::jsonb,
  search_text    text not null default '',
  approved_at    timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
create index if not exists idx_ai_learning_search
  on ai_learning_conversations using gin (to_tsvector('simple', search_text));

create table if not exists ai_sales_style_profile (
  id            int primary key default 1,
  instructions  text not null default '',
  traits        jsonb not null default '{}'::jsonb,
  sample_count  int not null default 0,
  example_count int not null default 0,
  updated_at    timestamptz not null default now()
);

-- Cyborg OS: single-row settings for the gamified net-worth counter.
create table if not exists business_settings (
  id               int primary key default 1,
  bank_cash        numeric not null default 0,
  stock_units      int not null default 0,
  stock_unit_cost  numeric not null default 155.83,
  business_name    varchar not null default '',
  business_address varchar not null default '',
  business_phone_1 varchar not null default '',
  business_phone_2 varchar not null default '',
  order_prefix     varchar not null default 'DC', -- prefix for short order numbers
  templates        jsonb not null default '{}'::jsonb, -- WhatsApp template overrides
  -- What the COURIER charges you (drives the real profit numbers, separate from
  -- the shipping_fee the customer pays). Base delivered fee + per-district
  -- overrides (mirrors DEFAULT_SHIPPING_FEE / SHIPPING_OVERRIDES), plus the flat
  -- fee eaten on a returned parcel (the round-trip loss).
  courier_cost_base      numeric not null default 350,
  courier_return_cost    numeric not null default 200,
  courier_cost_overrides jsonb   not null default '{}'::jsonb, -- { "Jaffna": 450, ... } delivered-cost overrides
  -- Operator's own Gemini API key(s) for AI address parsing. One key per line;
  -- the parser rotates to the next key when one hits its free-tier rate limit.
  -- Overrides the GEMINI_API_KEY env var when set.
  gemini_api_key   varchar not null default ''
);
insert into business_settings (id) values (1) on conflict do nothing;

-- Daily Meta/Facebook ad spend, entered manually — feeds the ROAS card.
create table if not exists ad_spend (
  day    date primary key,
  amount numeric not null default 0
);

-- Actual courier settlement batches. Gross COD remains useful operationally,
-- but bank cash increases only by amount_received (the net deposit).
create table if not exists courier_remittances (
  id                uuid primary key default gen_random_uuid(),
  invoice_no        varchar not null unique,
  paid_at           timestamptz not null,
  source_filename   varchar not null,
  source_mime       varchar not null default 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  source_file       bytea not null,
  line_count        int not null,
  matched_count     int not null default 0,
  gross_cod         numeric not null,
  collected_cod     numeric not null,
  delivery_charges  numeric not null,
  commission        numeric not null,
  invoice_vat       numeric not null,
  additional_tax    numeric not null default 0,
  other_deductions  numeric not null default 0,
  invoice_payable   numeric not null,
  expected_net      numeric not null,
  amount_received   numeric not null,
  variance          numeric not null,
  cash_applied      boolean not null default true,
  notes             text not null default '',
  created_at        timestamptz not null default now()
);

create table if not exists courier_remittance_lines (
  id                 uuid primary key default gen_random_uuid(),
  remittance_id      uuid not null references courier_remittances(id) on delete cascade,
  matched_order_id   uuid references orders(id) on delete set null,
  sales_account_id   uuid references sales_accounts(id), -- immutable owner snapshot at import time
  order_date         varchar not null default '',
  waybill_id         varchar not null,
  order_no           varchar not null default '',
  cod                numeric not null,
  collected_cod      numeric not null,
  vat                numeric not null,
  commission         numeric not null,
  delivery_charge    numeric not null,
  payable            numeric not null,
  settlement_amount  numeric, -- proportional share of the actual bank receipt
  status             varchar not null default ''
);

create table if not exists seller_settlements (
  id uuid primary key default gen_random_uuid(),
  sales_account_id uuid not null references sales_accounts(id),
  amount_due numeric not null,
  amount_paid numeric not null,
  cash_applied boolean not null default true,
  payment_reference varchar not null default '',
  paid_at timestamptz not null,
  notes text not null default '',
  created_at timestamptz not null default now()
);
create table if not exists seller_settlement_lines (
  id uuid primary key default gen_random_uuid(),
  settlement_id uuid not null references seller_settlements(id) on delete cascade,
  remittance_line_id uuid not null references courier_remittance_lines(id),
  amount numeric not null,
  unique(remittance_line_id)
);

-- For existing databases created before these columns were added:
alter table orders add column if not exists city varchar not null default '';
alter table orders add column if not exists item_name varchar not null default '';
alter table orders add column if not exists discount numeric not null default 0;
alter table orders add column if not exists payment_method varchar not null default 'cod';
alter table orders add column if not exists bank_payment_status varchar; -- paid | unpaid | null = not checked
alter table orders add column if not exists bank_checked_at timestamptz;
create index if not exists idx_orders_bank_transfer on orders(created_at desc) where payment_method = 'bank_transfer';
alter table orders add column if not exists replaces_order_id uuid references orders(id) on delete set null;
create index if not exists idx_orders_replaces on orders(replaces_order_id) where replaces_order_id is not null;
alter table orders add column if not exists product_id uuid references products(id) on delete set null;
alter table orders add column if not exists phone_2 varchar not null default '';
alter table orders add column if not exists city_id int;
alter table orders add column if not exists items jsonb;
alter table orders add column if not exists remitted_at timestamptz; -- COD payout received (cash reconciliation)
alter table orders add column if not exists order_no varchar; -- short courier reference (DC-1001)
alter table orders add column if not exists idempotency_key varchar;
alter table orders add column if not exists archived_at timestamptz;
alter table orders add column if not exists cancelled_at timestamptz; -- cancelled after booking, before pickup
alter table orders add column if not exists cancel_reason varchar not null default '';
alter table orders add column if not exists invoice_printed_at timestamptz; -- invoice confirmed printed
alter table orders add column if not exists invoice_sent_at timestamptz; -- invoice last sent to the print dialog
alter table orders add column if not exists booking_claimed_at timestamptz; -- in-flight courier booking claim
create index if not exists idx_orders_unprinted on orders(created_at) where invoice_printed_at is null and order_status = 'booked';
create index if not exists idx_orders_printed on orders(invoice_printed_at desc) where invoice_printed_at is not null;
alter table orders add column if not exists sales_account_id uuid references sales_accounts(id);
update orders set sales_account_id = '00000000-0000-4000-8000-000000000001' where sales_account_id is null;
alter table orders alter column sales_account_id set default '00000000-0000-4000-8000-000000000001';
alter table orders alter column sales_account_id set not null;
alter table courier_remittance_lines add column if not exists sales_account_id uuid references sales_accounts(id);
alter table courier_remittance_lines add column if not exists settlement_amount numeric;
alter table orders add column if not exists remittance_id uuid references courier_remittances(id) on delete set null;
create unique index if not exists uq_orders_idempotency_key
  on orders(idempotency_key) where idempotency_key is not null;
alter table business_settings add column if not exists order_prefix varchar not null default 'DC';
alter table business_settings add column if not exists templates jsonb not null default '{}'::jsonb;
alter table business_settings add column if not exists business_name varchar not null default '';
alter table business_settings add column if not exists business_address varchar not null default '';
alter table business_settings add column if not exists business_phone_1 varchar not null default '';
alter table business_settings add column if not exists business_phone_2 varchar not null default '';
alter table business_settings add column if not exists courier_cost_base numeric not null default 350;
alter table business_settings add column if not exists courier_return_cost numeric not null default 200;
alter table business_settings add column if not exists courier_cost_overrides jsonb not null default '{}'::jsonb;

create index if not exists idx_orders_status on orders(order_status);
create index if not exists idx_orders_created on orders(created_at desc);
create index if not exists idx_manifests_order on shipping_manifests(order_id);
create unique index if not exists uq_manifests_tracking on shipping_manifests(tracking_id);
alter table shipping_manifests add column if not exists courier_branch varchar;

-- Durable courier webhook inbox. fingerprint makes provider retries idempotent.
create table if not exists courier_webhook_events (
  id               uuid primary key default gen_random_uuid(),
  fingerprint      varchar not null unique,
  tracking_id      varchar not null,
  order_id         uuid not null references orders(id) on delete cascade,
  status           varchar not null,
  checkpoint       text not null,
  attempt          int,
  payload          jsonb not null default '{}'::jsonb,
  received_at      timestamptz not null default now(),
  processed_at     timestamptz,
  processing_error text not null default ''
);
create index if not exists idx_webhook_events_order
  on courier_webhook_events(order_id, received_at desc);
create index if not exists idx_webhook_events_received
  on courier_webhook_events(received_at desc);

-- Canonical courier history. Both webhook and polling feed this append-only
-- ledger; event_key deduplicates the same courier event across both sources.
create table if not exists delivery_events (
  id                 uuid primary key default gen_random_uuid(),
  event_key          varchar not null unique,
  order_id           uuid not null references orders(id) on delete cascade,
  tracking_id        varchar not null,
  status             varchar not null,
  attempt_no         int not null,
  reason             text not null default '',
  occurred_at        timestamptz not null,
  next_delivery_date date,
  source             varchar not null,
  raw_payload        jsonb not null default '{}'::jsonb,
  created_at         timestamptz not null default now()
);
create index if not exists idx_delivery_events_order
  on delivery_events(order_id, occurred_at);

-- One operational record per physical delivery attempt. Orders stay "booked"
-- through reschedules; this projection owns call tasks and next-attempt dates.
create table if not exists delivery_attempts (
  id                        uuid primary key default gen_random_uuid(),
  order_id                  uuid not null references orders(id) on delete cascade,
  tracking_id               varchar not null,
  attempt_no                int not null,
  status                    varchar not null,
  reason                    text not null default '',
  first_out_for_delivery_at timestamptz,
  last_event_at             timestamptz not null,
  next_delivery_date        date,
  date_source               varchar not null default 'unknown',
  call_due_at               timestamptz,
  call_status               varchar not null default 'pending',
  called_at                 timestamptz,
  call_notes                text not null default '',
  -- The customer's own answer to the notice we sent about this attempt, so the
  -- rescue queue can show a written reply instead of demanding a phone call.
  customer_replied_at       timestamptz,
  customer_reply            text not null default '',
  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now(),
  unique(order_id, attempt_no)
);
create index if not exists idx_delivery_attempts_due
  on delivery_attempts(call_status, call_due_at);
alter table delivery_attempts add column if not exists customer_replied_at timestamptz;
alter table delivery_attempts add column if not exists customer_reply text not null default '';

-- Durable WhatsApp outbox. Failed jobs are retried with exponential backoff.
create table if not exists tracking_notification_jobs (
  id               uuid primary key default gen_random_uuid(),
  webhook_event_id uuid references courier_webhook_events(id) on delete cascade,
  order_id         uuid not null references orders(id) on delete cascade,
  recipient        varchar not null,
  alert_kind       varchar,
  chat_id          varchar not null,
  body             text not null,
  status           varchar not null default 'pending',
  attempts         int not null default 0,
  next_attempt_at  timestamptz not null default now(),
  last_error       text not null default '',
  created_at       timestamptz not null default now(),
  sent_at          timestamptz,
  notification_type varchar not null default 'tracking',
  dedupe_key        varchar,
  delivery_attempt_id uuid references delivery_attempts(id) on delete cascade,
  claimed_at        timestamptz
);
create unique index if not exists uq_tracking_notification_event_recipient
  on tracking_notification_jobs(webhook_event_id, recipient)
  where webhook_event_id is not null;
create index if not exists idx_tracking_notification_due
  on tracking_notification_jobs(status, next_attempt_at);
create index if not exists idx_tracking_notification_claimable
  on tracking_notification_jobs(next_attempt_at asc)
  where status in ('pending', 'failed', 'processing') and attempts < 6;
create unique index if not exists uq_tracking_notification_dedupe
  on tracking_notification_jobs(dedupe_key)
  where dedupe_key is not null;
-- Serves both the per-order message audit and the customer cooldown lookup that
-- stops a revised courier date turning into one WhatsApp per revision.
create index if not exists idx_tracking_notification_order
  on tracking_notification_jobs(order_id, notification_type, created_at desc);
-- Latest job per delivery attempt and recipient, read on every orders load.
create index if not exists idx_tracking_notification_attempt
  on tracking_notification_jobs(delivery_attempt_id, recipient, created_at desc);

-- Automatic follow-ups for cold leads. One settings row holds the operator's
-- own message text (per trigger state, several variants per step) plus the
-- pacing limits that keep an unofficial WhatsApp connection out of trouble.
create table if not exists follow_up_settings (
  id              int primary key default 1,
  enabled         boolean not null default false,
  -- Leads quiet for longer than this are never enrolled. Without it, switching
  -- the engine on would chase every stale chat in the table at once.
  max_age_days    int not null default 7,
  daily_cap       int not null default 40,
  min_gap_minutes int not null default 2,
  window_start    varchar not null default '09:00',
  window_end      varchar not null default '20:00',
  sequences       jsonb not null default '[]'::jsonb,
  updated_at      timestamptz not null default now()
);
alter table follow_up_settings add column if not exists max_age_days int not null default 7;
insert into follow_up_settings (id) values (1) on conflict do nothing;

-- One live sequence per cold lead. baseline_inbound_at is the "they went quiet
-- at" mark: any inbound message newer than it means they replied, which ends
-- the sequence.
create table if not exists follow_up_enrollments (
  id                  uuid primary key default gen_random_uuid(),
  phone_key           varchar(9) not null,
  chat_id             varchar not null,
  trigger_state       varchar not null, -- NEW | AWAITING_ADDRESS | AWAITING_CONFIRMATION
  step_index          int not null default 0,
  status              varchar not null default 'active', -- active | done | stopped
  stop_reason         text not null default '',
  baseline_inbound_at timestamptz,
  enrolled_at         timestamptz not null default now(),
  last_sent_at        timestamptz,
  next_run_at         timestamptz not null default now(),
  attempts            int not null default 0,
  last_error          text not null default '',
  updated_at          timestamptz not null default now()
);
-- Two sweeps racing must not double-enroll the same person.
create unique index if not exists uq_follow_up_active
  on follow_up_enrollments(phone_key) where status = 'active';
create index if not exists idx_follow_up_due
  on follow_up_enrollments(status, next_run_at);

-- Every follow-up actually sent: the audit trail, and the source of the
-- rolling-24h count that enforces the daily cap.
create table if not exists follow_up_sends (
  id            uuid primary key default gen_random_uuid(),
  enrollment_id uuid not null references follow_up_enrollments(id) on delete cascade,
  phone_key     varchar(9) not null,
  chat_id       varchar not null,
  step_index    int not null,
  body          text not null,
  sent_at       timestamptz not null default now(),
  unique(enrollment_id, step_index)
);
create index if not exists idx_follow_up_sends_at on follow_up_sends(sent_at desc);

-- Missed-order finder: what the last scan made of each chat without an order.
-- Also created by lib/missed-orders.ts on first use. since_ts/read_ts/cleared_ts
-- are WhatsApp-style epoch milliseconds.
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
  checked_ts bigint not null default 0,
  updated_at timestamptz not null default now()
);
create table if not exists missed_order_scans (
  id int primary key default 1,
  finished_at timestamptz not null default now()
);

-- Packing-table barcode scan: when the parcel was scanned as packed & shipped,
-- plus a log of every scan (lib/parcel-scan.ts).
alter table orders add column if not exists shipped_at timestamptz;
create index if not exists idx_orders_shipped on orders(shipped_at desc) where shipped_at is not null;
create table if not exists parcel_scans (
  id         uuid primary key default gen_random_uuid(),
  code       varchar(80) not null,
  order_id   uuid references orders(id) on delete set null,
  verdict    varchar(20) not null, -- shipped | already_scanned | do_not_ship | unknown | undone
  created_at timestamptz not null default now()
);
create index if not exists idx_parcel_scans_created on parcel_scans(created_at desc);

-- Notes on an order with an optional reminder day (lib/order-notes.ts).
create table if not exists order_notes (
  id         uuid primary key default gen_random_uuid(),
  order_id   uuid not null references orders(id) on delete cascade,
  body       text not null,
  remind_on  date,
  done_at    timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists idx_order_notes_order on order_notes(order_id);
create index if not exists idx_order_notes_open_remind on order_notes(remind_on) where done_at is null and remind_on is not null;

-- Courier branches the owner promised a customer to call (lib/branch-calls.ts).
create table if not exists branch_calls (
  id            uuid primary key default gen_random_uuid(),
  order_id      uuid references orders(id) on delete cascade,
  chat_id       varchar(80) not null default '',
  phone_number  varchar not null default '',
  customer_name varchar not null default '',
  call_on       date not null,
  promise       text not null default '',
  source        varchar(10) not null, -- button | message
  promised_at   timestamptz not null default now(),
  attempts      int not null default 0,
  retry_at      timestamptz,
  outcome       varchar(20), -- coming_today | another_day | called | removed
  delivery_on   date,
  done_at       timestamptz
);
create unique index if not exists uq_branch_calls_open on branch_calls((coalesce(order_id::text, chat_id))) where done_at is null;
create index if not exists idx_branch_calls_done on branch_calls(done_at desc) where done_at is not null;
create table if not exists branch_call_reads (
  message_id text primary key,
  read_at    timestamptz not null default now()
);
create table if not exists branch_call_alerts (
  key     varchar(120) primary key,
  sent_at timestamptz not null default now()
);

-- Phones with alerts turned on, and the keys that sign them (lib/push.ts).
create table if not exists push_keys (
  id          int primary key default 1 check (id = 1),
  public_key  text not null,
  private_key text not null
);
create table if not exists push_devices (
  endpoint   text primary key,
  p256dh     text not null,
  auth       text not null,
  created_at timestamptz not null default now()
);

-- The last computed stats, shared by every server (lib/metrics-snapshot.ts).
create table if not exists metrics_snapshot (
  id       int primary key default 1 check (id = 1),
  key      varchar(64) not null,
  version  text not null,
  built_at timestamptz not null,
  metrics  jsonb not null
);
alter table metrics_snapshot enable row level security;
