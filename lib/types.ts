// "cancelled": the customer called it off after booking but before the parcel
// left the shop. Stock is back on the shelf and it never counts as shipped.
export type OrderStatus = "pending" | "booked" | "delivered" | "returned" | "cancelled";

// How the customer settles an order. "cod" is the default; the other two are
// prepaid — the courier collects nothing. See lib/payments.ts for the money
// semantics each one implies.
export type PaymentMethod = "cod" | "bank_transfer" | "replacement";

// Did a bank transfer actually arrive? Set by the operator after checking the
// chat or the bank app; no value = nobody has checked yet.
export type BankPaymentStatus = "paid" | "unpaid";

// One line of a multi-product order. `product_id` links back to stock when the
// line came from a preset chip; free-typed lines carry null.
export interface OrderItem {
  product_id: string | null;
  name: string;
  qty: number;
  price: number; // per unit (Rs.)
}

export interface Order {
  id: string;
  // Financial owner of the sale inside this tenant. All existing orders are
  // backfilled to the default account during the additive schema migration.
  sales_account_id: string;
  // Short, human-friendly reference (e.g. "DC-1001") assigned on creation and
  // sent to the courier instead of the raw UUID. null on legacy orders.
  order_no?: string | null;
  customer_name: string;
  phone_number: string;
  phone_2: string; // second contact number, "" when the customer gave only one
  raw_address: string;
  parsed_address: string;
  city: string;
  city_id: number | null; // exact courier city id picked in the UI; null → resolve by name
  district: string;
  product_id: string | null;
  item_name: string;
  items: OrderItem[] | null; // line items; null/[] = legacy single-item order
  product_price: number;
  shipping_fee: number;
  discount: number;
  // What the courier is asked to collect: the order value for COD, Rs. 0 for a
  // bank transfer or a replacement (both already settled before shipping).
  total_cod: number;
  // How the customer pays. null/undefined on legacy rows = "cod".
  payment_method?: PaymentMethod | null;
  // Bank transfers only: null/undefined = not checked yet.
  bank_payment_status?: BankPaymentStatus | null;
  bank_checked_at?: string | null;
  // For a replacement parcel, the order whose packing mistake caused it. Lets
  // the cost of those mistakes be measured instead of vanishing into discounts.
  replaces_order_id?: string | null;
  order_status: OrderStatus;
  // When the courier's COD payout for this delivered order was received.
  // null/undefined = delivered cash still with the courier ("awaiting payout").
  remitted_at?: string | null;
  remittance_id?: string | null;
  // Stable key supplied by the dispatch UI so retries return the original
  // order instead of creating and booking a duplicate.
  idempotency_key?: string | null;
  // Archived orders disappear from operational lists but remain available to
  // financial reporting and audit history. No stock or cash is changed.
  archived_at?: string | null;
  // Set when the order is cancelled; the reason is what the operator typed.
  cancelled_at?: string | null;
  cancel_reason?: string | null;
  // When the operator confirmed the invoice was printed; null = not yet.
  invoice_printed_at?: string | null;
  // When the invoice last went to the print dialog. Set without a
  // printed stamp = the operator never confirmed that it came out.
  invoice_sent_at?: string | null;
  // When the packed parcel's label was scanned at the packing table
  // (app/scan). null = not scanned yet.
  shipped_at?: string | null;
  created_at: string;
}

export interface ShippingManifest {
  id: string;
  order_id: string;
  courier_name: string;
  tracking_id: string;
  pdf_label_url: string | null;
  last_checkpoint: string | null;
  /** Courier branch holding the parcel (Trans Express `branch_name`), once tracked. */
  courier_branch?: string | null;
  created_at: string;
}

// One courier status change, appended as tracking progresses. Builds the
// per-order timeline shown on the Orders page.
export interface TrackingEvent {
  id: string;
  order_id: string;
  checkpoint: string; // human-readable status line from the courier
  outcome: string; // booked | in_transit | delivered | returned
  created_at: string;
}

export type TrackingNotificationStatus = "pending" | "processing" | "sent" | "failed" | "skipped";

export type DeliveryEventStatus =
  | "out_for_delivery"
  | "rescheduled"
  | "branch_rescheduled"
  | "failed_to_deliver"
  | "branch_failed"
  | "delivered"
  | "returned_to_ho"
  // The courier voided the waybill. Trans Express does this on its own to any
  // booking it never collected within 14 days ("Processing" → "Cancelled").
  | "cancelled";

export type DeliveryCallStatus =
  | "pending"
  | "called_confirmed"
  | "called_no_answer"
  | "date_change_requested"
  | "resolved";

export interface DeliveryAttempt {
  id: string;
  order_id: string;
  tracking_id: string;
  attempt_no: number;
  status: DeliveryEventStatus;
  reason: string;
  first_out_for_delivery_at: string | null;
  last_event_at: string;
  next_delivery_date: string | null;
  date_source: "courier" | "manual" | "unknown";
  call_due_at: string | null;
  call_status: DeliveryCallStatus;
  called_at: string | null;
  call_notes: string;
  // Set when the customer answers our WhatsApp about this delivery, so the
  // rescue queue can show a written reply instead of demanding a phone call.
  customer_replied_at?: string | null;
  customer_reply?: string;
  customer_notification_status: TrackingNotificationStatus | null;
  owner_notification_status: TrackingNotificationStatus | null;
  created_at: string;
  updated_at: string;
}

export interface DeliveryEvent {
  id: string;
  event_key: string;
  order_id: string;
  tracking_id: string;
  status: DeliveryEventStatus;
  attempt_no: number;
  reason: string;
  occurred_at: string;
  next_delivery_date: string | null;
  source: "webhook" | "poll";
  raw_payload: Record<string, unknown>;
  created_at: string;
}

export interface TrackingNotificationJob {
  id: string;
  webhook_event_id: string | null;
  order_id: string;
  recipient: "customer" | "owner";
  alert_kind: AlertKind | null;
  notification_type?: string;
  dedupe_key?: string | null;
  delivery_attempt_id?: string | null;
  chat_id: string;
  body: string;
  status: TrackingNotificationStatus;
  attempts: number;
  next_attempt_at: string;
  last_error: string;
  created_at: string;
  sent_at: string | null;
}

export interface CourierWebhookEvent {
  id: string;
  fingerprint: string;
  tracking_id: string;
  order_id: string;
  status: string;
  checkpoint: string;
  payload: Record<string, unknown>;
  received_at: string;
  processed_at: string | null;
  processing_error: string;
}

export interface TrackingProblem {
  order_id: string;
  order_no: string | null;
  customer_name: string;
  phone_number: string;
  tracking_id: string;
  checkpoint: string;
  status: string;
  attempt: number | null;
  occurred_at: string;
  notification_status: TrackingNotificationStatus | null;
}

export interface TrackingHealth {
  last_webhook_at: string | null;
  last_notification_at: string | null;
  queue_pending: number;
  queue_failed: number;
  stale_in_flight: number;
  problems: TrackingProblem[];
}

// Automated tracking-driven customer WhatsApp alerts. One row per (order, kind)
// that was actually sent, so the same alert is never sent twice and failures
// stay visible. See lib/db.ts customer_alerts.
export type AlertKind = "out_for_delivery" | "delivered" | "returned";
export const ALERT_KINDS: AlertKind[] = ["out_for_delivery", "delivered", "returned"];

export interface CustomerAlert {
  id: string;
  order_id: string;
  kind: AlertKind;
  body: string; // the exact message text sent
  status: "sent" | "failed";
  created_at: string;
}

export interface CourierRemittance {
  id: string;
  invoice_no: string;
  paid_at: string;
  source_filename: string;
  line_count: number;
  matched_count: number;
  gross_cod: number;
  collected_cod: number;
  delivery_charges: number;
  commission: number;
  invoice_vat: number;
  additional_tax: number;
  other_deductions: number;
  invoice_payable: number;
  expected_net: number;
  amount_received: number;
  variance: number;
  cash_applied: boolean;
  notes: string;
  created_at: string;
}

export interface ParsedAddress {
  name: string;
  phone: string;
  phone_2: string; // "" when only one number was given
  address: string;
  city: string;
  district: string;
}

export type NewOrder = Omit<
  Order,
  | "id"
  | "created_at"
  | "order_status"
  | "remitted_at"
  | "remittance_id"
  | "order_no"
  | "idempotency_key"
  | "archived_at"
  | "sales_account_id"
> & { sales_account_id?: string | null };

export interface SalesAccount {
  id: string;
  name: string;
  code: string;
  color: string;
  is_default: boolean;
  active: boolean;
  created_at: string;
}

export interface SellerSettlementLine {
  remittance_line_id: string;
  waybill_id: string;
  order_no: string;
  customer_name: string;
  amount: number;
}

export interface SellerSettlement {
  id: string;
  sales_account_id: string;
  sales_account_name: string;
  line_count: number;
  amount_due: number;
  amount_paid: number;
  cash_applied: boolean;
  payment_reference: string;
  paid_at: string;
  notes: string;
  created_at: string;
}

// One day's Meta/Facebook ad spend, entered manually on the Quest page.
// day is YYYY-MM-DD (Asia/Colombo civil date).
export interface AdSpend {
  day: string;
  amount: number;
}

// A sellable product preset. stock_units tracks physical units in the shed:
// booking an order takes one out, a courier return puts one back.
export interface Product {
  id: string;
  name: string;
  price: number; // default selling price (Rs.)
  unit_cost: number; // what one unit cost you (Rs.) — feeds net-worth stock value
  stock_units: number;
  created_at: string;
}

export type NewProduct = Omit<Product, "id" | "created_at">;

export const CHAT_STATES = [
  "NEW",
  "AWAITING_ADDRESS",
  "AWAITING_CONFIRMATION",
  "CONFIRMED",
  "SHIPPED",
] as const;

export type ChatStateValue = (typeof CHAT_STATES)[number];

export interface ChatState {
  phone_number: string;
  chat_id: string;
  display_name: string | null;
  state: ChatStateValue;
  updated_at: string;
}

// Editable WhatsApp message templates. Keys match lib/templates.ts defaults;
// a missing key means "use the built-in default".
export type TemplateKey =
  | "askAddress"
  | "codConfirm"
  | "shippedConfirmation"
  | "shippedConfirmationPrepaid"
  | "trackingAlert"
  | "delayBonus"
  | "followUpAddress"
  | "followUpConfirm"
  | "outForDelivery"
  | "rescheduledDelivery"
  | "deliveredThanks"
  | "returnedApology"
  | "welcomeGreeting"
  | "welcome1"
  | "welcome2"
  | "welcome3"
  | "welcomeNudge"
  | "welcomeAskAddress";

export type MessageTemplates = Partial<Record<TemplateKey, string>>;

// What the courier charges YOU per delivered parcel, by district. A district
// with no entry falls back to courier_cost_base. Mirrors the shipping-fee
// override pattern in lib/districts.ts.
export type CourierCostOverrides = Partial<Record<string, number>>;

export interface BusinessSettings {
  bank_cash: number;
  stock_units: number;
  stock_unit_cost: number;
  // Printed on invoices.
  business_name: string;
  business_address: string;
  business_phone_1: string;
  business_phone_2: string;
  // Prefix for the short order reference (e.g. "DC" → DC-1001) sent to the courier.
  order_prefix: string;
  // Operator-customized WhatsApp templates ({{placeholders}} substituted at send).
  templates: MessageTemplates;
  // Courier's fee to you (feeds the real profit numbers, not the customer's
  // shipping_fee). Base delivered fee + per-district overrides, plus the flat
  // fee lost on a returned parcel (the round-trip cost).
  courier_cost_base: number;
  courier_return_cost: number;
  courier_cost_overrides: CourierCostOverrides;
  // Operator's own Gemini API key(s) for AI address parsing, one per line.
  // When set, overrides the GEMINI_API_KEY env var; the parser rotates to the
  // next key on a rate-limit (429). Empty string = fall back to the env key.
  gemini_api_key: string;
}

export interface WaChat {
  id: string;
  name: string;
  lastMessage: string;
  timestamp: number;
  unreadCount: number;
}

export interface WaMessage {
  id: string;
  chatId: string;
  body: string;
  fromMe: boolean;
  timestamp: number;
  senderName: string;
  // Delivery state for fromMe messages (WhatsApp ack levels):
  // 0 error · 1 pending · 2 sent ✓ · 3 delivered ✓✓ · 4 read · 5 played
  status?: number;
  // Media kind when the message carries bytes the worker captured
  // ("image" | "audio" | "sticker"), "" / undefined for plain text.
  media?: string;
}

// --- Customer intelligence ------------------------------------------------

export type CustomerLanguage = "auto" | "si" | "ta" | "en";
export type CustomerLanguageStyle =
  | "si_native"
  | "si_latin"
  | "ta_native"
  | "ta_latin"
  | "en"
  | "mixed";

export interface CustomerProfile {
  phone_key: string;
  primary_phone: string;
  display_name: string;
  preferred_language: CustomerLanguage;
  language_locked: boolean;
  tags: string[];
  notes: string;
  ai_enabled: boolean;
  ai_paused_until: string | null;
  last_inbound_at: string | null;
  last_outbound_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface CustomerSummary extends CustomerProfile {
  chat_id: string | null;
  chat_state: ChatStateValue | null;
  delivered_orders: number;
  returned_orders: number;
  active_orders: number;
  total_orders: number;
  active_cod_total: number;
  lifetime_revenue: number;
  last_order_at: string | null;
  latest_message: string;
  latest_message_at: number | null;
  unread_count: number;
}

export type CustomerEventKind =
  | "message_in"
  | "message_out"
  | "ai_reply"
  | "ai_handoff"
  | "ai_feedback"
  | "state_changed"
  | "order_ready"
  | "profile_updated"
  | "attention_created"
  | "attention_resolved";

export interface CustomerEvent {
  id: string;
  phone_key: string;
  chat_id: string | null;
  kind: CustomerEventKind;
  source: "customer" | "operator" | "agent" | "system";
  payload: Record<string, unknown>;
  created_at: string;
}

export type AttentionKind =
  | "unreplied"
  | "stale_address"
  | "stale_confirmation"
  | "order_ready"
  | "ai_handoff"
  | "failed_message"
  | "delivery_problem";
export type AttentionPriority = "low" | "medium" | "high" | "urgent";
export type AttentionStatus = "open" | "snoozed" | "resolved";

export interface AttentionItem {
  id: string;
  unique_key: string;
  phone_key: string;
  chat_id: string | null;
  kind: AttentionKind;
  priority: AttentionPriority;
  title: string;
  summary: string;
  status: AttentionStatus;
  due_at: string | null;
  snoozed_until: string | null;
  payload: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
  customer?: CustomerSummary | null;
}

export interface LanguageAssessment {
  language: Exclude<CustomerLanguage, "auto">;
  style: CustomerLanguageStyle;
  confidence: number;
  explicit: boolean;
  evidence: string;
}

// --- Automatic follow-ups ---------------------------------------------------
// A sequence chases one kind of cold lead (no address yet, no COD confirmation
// yet, never answered at all). Each step is a wait plus the message variants
// the operator wrote for it; the engine picks one variant per lead so no two
// customers receive byte-identical text.

export interface FollowUpStep {
  // Hours to wait before this step. Step 0 counts from the lead's last inbound
  // message, later steps count from the previous follow-up we sent.
  delay_hours: number;
  label: string;
  variants: string[];
}

export interface FollowUpSequence {
  trigger_state: ChatStateValue;
  enabled: boolean;
  steps: FollowUpStep[];
}

export interface FollowUpSettings {
  enabled: boolean;
  // Leads whose last message is older than this are never enrolled — the guard
  // against chasing a months-old chat. 0 means no upper bound.
  max_age_days: number;
  daily_cap: number;
  min_gap_minutes: number;
  window_start: string;
  window_end: string;
  sequences: FollowUpSequence[];
  updated_at: string;
}

export type FollowUpEnrollmentStatus = "active" | "done" | "stopped";

export interface FollowUpEnrollment {
  id: string;
  phone_key: string;
  chat_id: string;
  trigger_state: ChatStateValue;
  step_index: number;
  status: FollowUpEnrollmentStatus;
  stop_reason: string;
  baseline_inbound_at: string | null;
  enrolled_at: string;
  last_sent_at: string | null;
  next_run_at: string;
  attempts: number;
  last_error: string;
  updated_at: string;
}

export interface FollowUpSend {
  id: string;
  enrollment_id: string;
  phone_key: string;
  chat_id: string;
  step_index: number;
  body: string;
  sent_at: string;
}
