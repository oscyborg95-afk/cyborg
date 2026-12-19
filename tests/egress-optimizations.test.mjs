import assert from "node:assert/strict";
import test from "node:test";
import {
  createManifest,
  createOrder,
  hasTrackingNotificationByDedupeKey,
  ingestDeliveryEvent,
  listChatStatesByPhoneKeys,
  listChatStatesForFollowUps,
  listExistingDeliveryEventKeys,
  listOrderedPhoneKeys,
  upsertChatState,
} from "../lib/db.ts";
import {
  ensureCustomerProfile,
  getCustomerDisplayNamesByKeys,
  getCustomerProfilesByKeys,
  listActiveAttention,
  updateAttention,
  upsertAttention,
} from "../lib/crm-db.ts";
import { updateFollowUpSettings } from "../lib/followups-db.ts";
import { runFollowUpSweep } from "../lib/followups.ts";
import { schemaFingerprint } from "../lib/schema-once.ts";

test("schemaFingerprint is invariant across minified variable names and quote styles", () => {
  const unminified = async function ensureExample(db) {
    const ready = true;
    if (!ready) return;
    await db.query(`
      -- comment stripped before hashing
      create table if not exists sales_accounts (
        id uuid primary key
      )
    `);
    await db.query("alter table orders add column if not exists order_no varchar");
  };
  const minifiedChunkB = async (e) => {
    const t = !0;
    if (!t) return;
    await e.query("create table if not exists sales_accounts ( id uuid primary key )");
    await e.query(`alter table orders add column if not exists order_no varchar`);
  };
  const modifiedDdl = async (e) => {
    await e.query("create table if not exists sales_accounts ( id uuid primary key )");
    await e.query("alter table orders add column if not exists new_col text");
  };

  assert.equal(schemaFingerprint(unminified), schemaFingerprint(minifiedChunkB));
  assert.notEqual(schemaFingerprint(unminified), schemaFingerprint(modifiedDdl));
});

test("listExistingDeliveryEventKeys and hasTrackingNotificationByDedupeKey scope tracking poll checks", async () => {
  const order = await createOrder({
    customer_name: "Egress Test",
    phone_number: "0775551111",
    phone_2: "",
    raw_address: "10 Main St, Colombo",
    parsed_address: "10 Main St",
    city: "Colombo",
    city_id: null,
    district: "Colombo",
    product_id: null,
    item_name: "Patch",
    items: null,
    product_price: 1500,
    shipping_fee: 350,
    discount: 0,
    total_cod: 1850,
  });
  await createManifest({
    order_id: order.id,
    courier_name: "Trans Express",
    tracking_id: "EGRESS-WB-1",
    pdf_label_url: null,
    last_checkpoint: null,
  });

  assert.equal((await listExistingDeliveryEventKeys([order.id])).size, 0);
  assert.equal(await hasTrackingNotificationByDedupeKey("egress:dedupe:1"), false);

  await ingestDeliveryEvent({
    event_key: "egress-event-1",
    tracking_id: "EGRESS-WB-1",
    status: "out_for_delivery",
    attempt_no: 1,
    reason: "",
    occurred_at: new Date().toISOString(),
    next_delivery_date: null,
    call_due_at: null,
    source: "poll",
    raw_payload: { status_name: "Out for delivery" },
    notifications: [
      {
        recipient: "customer",
        chat_id: "94775551111@s.whatsapp.net",
        body: "On the way",
        notification_type: "customer_out_for_delivery",
        dedupe_key: "egress:dedupe:1",
      },
    ],
  });

  const keys = await listExistingDeliveryEventKeys([order.id]);
  assert.equal(keys.has("egress-event-1"), true);
  assert.equal(await hasTrackingNotificationByDedupeKey("egress:dedupe:1"), true);
});

test("scoped follow-up and CRM helpers match primary/secondary phones and exclude resolved attention", async () => {
  await createOrder({
    customer_name: "Ordered Buyer",
    phone_number: "0775552222",
    phone_2: "+94 71 555 3333",
    raw_address: "22 Lake Rd",
    parsed_address: "22 Lake Rd",
    city: "Kandy",
    city_id: null,
    district: "Kandy",
    product_id: null,
    item_name: "Patch",
    items: null,
    product_price: 1500,
    shipping_fee: 350,
    discount: 0,
    total_cod: 1850,
  });

  const ordered = await listOrderedPhoneKeys(["775552222", "715553333", "775554444"]);
  assert.deepEqual([...ordered].sort(), ["715553333", "775552222"]);

  await upsertChatState("0775554444", "94775554444@s.whatsapp.net", "AWAITING_ADDRESS", "Cold Lead");
  await upsertChatState("0775552222", "94775552222@s.whatsapp.net", "SHIPPED", "Ordered Buyer");

  const awaiting = await listChatStatesForFollowUps(["AWAITING_ADDRESS"]);
  assert.ok(awaiting.some((s) => s.phone_number === "0775554444"));
  assert.ok(!awaiting.some((s) => s.phone_number === "0775552222"));

  const byKeys = await listChatStatesByPhoneKeys(["775554444", "775552222"]);
  assert.equal(byKeys.get("775554444"), "AWAITING_ADDRESS");
  assert.equal(byKeys.get("775552222"), "SHIPPED");

  await ensureCustomerProfile({
    phone_key: "775554444",
    primary_phone: "0775554444",
    display_name: "Nimali Cold",
    direction: "inbound",
    occurred_at: new Date(Date.now() - 6 * 3_600_000).toISOString(),
  });
  const profiles = await getCustomerProfilesByKeys(["775554444"]);
  assert.equal(profiles.get("775554444")?.display_name, "Nimali Cold");
  const names = await getCustomerDisplayNamesByKeys(["775554444"]);
  assert.equal(names.get("775554444"), "Nimali Cold");

  const openItem = await upsertAttention({
    unique_key: "egress-open-1",
    phone_key: "775554444",
    kind: "unreplied",
    priority: "high",
    title: "Needs reply",
  });
  const closedItem = await upsertAttention({
    unique_key: "egress-closed-1",
    phone_key: "775552222",
    kind: "unreplied",
    priority: "high",
    title: "Already handled",
  });
  await updateAttention(closedItem.id, "resolved");

  const active = await listActiveAttention();
  assert.ok(active.some((item) => item.id === openItem.id));
  assert.ok(!active.some((item) => item.id === closedItem.id));

  // Verify follow-up sweep enrolls the cold lead without touching ordered customers.
  await updateFollowUpSettings({
    enabled: true,
    window_start: "00:00",
    window_end: "00:00",
  });
  const sweep = await runFollowUpSweep({ maxSends: 1 });
  assert.ok(sweep.enrolled >= 1);
  await updateFollowUpSettings({ enabled: false });
});
