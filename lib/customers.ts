import {
  listChatStates,
  listCustomerAlerts,
  listCustomerOrders,
  listManifests,
  listAllOrdersForCustomers,
  listTrackingEventsForOrders,
  getChatStateByPhoneKey,
} from "./db";
import {
  ensureCustomerProfile,
  getCustomerProfile,
  listCustomerEvents,
  listCustomerProfiles,
} from "./crm-db";
import {
  groupOrdersByCustomerIdentity,
  orderIdentityKeys,
} from "./customer-identity";
import { orderRevenue } from "./payments";
import { chatIdToPhone, phoneToChatId } from "./phone";
import { phoneKey } from "./risk";
import { workerFetch } from "./wa";
import type {
  CustomerProfile,
  CustomerSummary,
  Order,
  WaChat,
  WaMessage,
} from "./types";

function blankProfile(key: string, phone: string, name = ""): CustomerProfile {
  const now = new Date(0).toISOString();
  return {
    phone_key: key,
    primary_phone: phone,
    display_name: name,
    preferred_language: "auto",
    language_locked: false,
    tags: [],
    notes: "",
    ai_enabled: true,
    ai_paused_until: null,
    last_inbound_at: null,
    last_outbound_at: null,
    created_at: now,
    updated_at: now,
  };
}

function summarize(
  profile: CustomerProfile,
  customerOrders: Order[],
  state: Awaited<ReturnType<typeof listChatStates>>[number] | undefined,
  chat: WaChat | undefined
): CustomerSummary {
  const sorted = [...customerOrders].sort((a, b) => b.created_at.localeCompare(a.created_at));
  const delivered = sorted.filter((order) => order.order_status === "delivered");
  const returned = sorted.filter((order) => order.order_status === "returned");
  const active = sorted.filter((order) => order.order_status === "pending" || order.order_status === "booked");
  return {
    ...profile,
    display_name: profile.display_name || chat?.name || sorted[0]?.customer_name || profile.primary_phone,
    chat_id: chat?.id ?? state?.chat_id ?? null,
    chat_state: state?.state ?? null,
    delivered_orders: delivered.length,
    returned_orders: returned.length,
    active_orders: active.length,
    total_orders: sorted.length,
    active_cod_total: active.reduce((sum, order) => sum + Number(order.total_cod || 0), 0),
    // Revenue, not collected cash — a customer who pays by bank transfer is
    // still one of your best customers, not a Rs. 0 one.
    lifetime_revenue: delivered.reduce((sum, order) => sum + orderRevenue(order), 0),
    last_order_at: sorted[0]?.created_at ?? null,
    latest_message: chat?.lastMessage ?? "",
    latest_message_at: chat?.timestamp ?? null,
    unread_count: chat?.unreadCount ?? 0,
  };
}

export async function listCustomerSummaries(): Promise<CustomerSummary[]> {
  const [profiles, orders, states, chats] = await Promise.all([
    listCustomerProfiles(),
    listAllOrdersForCustomers(),
    listChatStates(),
    workerFetch<WaChat[]>("/chats").catch(() => []),
  ]);
  const orderGroups = groupOrdersByCustomerIdentity(orders);
  const aliases = new Map<string, string>();
  for (const [canonical, rows] of orderGroups) {
    for (const order of rows) for (const key of orderIdentityKeys(order)) aliases.set(key, canonical);
  }
  const canonical = (key: string) => aliases.get(key) ?? key;
  // Index every source by canonical key once. The old per-customer .find()
  // scans re-ran a regex over every profile, chat state and chat for each of
  // ~5k customers, which made the directory and profile pages crawl.
  const firstByKey = <T,>(rows: T[], keyOf: (row: T) => string) => {
    const map = new Map<string, T>();
    for (const row of rows) {
      const key = canonical(keyOf(row));
      if (!map.has(key)) map.set(key, row);
    }
    return map;
  };
  const profileByKey = firstByKey(profiles, (profile) => profile.phone_key);
  const stateByKey = firstByKey(states, (state) => phoneKey(state.phone_number));
  const chatByKey = firstByKey(chats, (chat) => phoneKey(chatIdToPhone(chat.id)));

  const allKeys = new Set<string>([
    ...profileByKey.keys(),
    ...orderGroups.keys(),
    ...stateByKey.keys(),
    ...chatByKey.keys(),
  ]);

  return [...allKeys]
    .filter((key) => key.length >= 9)
    .map((key) => {
      const customerOrders = orderGroups.get(key) ?? [];
      const state = stateByKey.get(key);
      const profile =
        profileByKey.get(key) ??
        blankProfile(
          key,
          customerOrders[0]?.phone_number || state?.phone_number || key,
          customerOrders[0]?.customer_name || ""
        );
      return summarize({ ...profile, phone_key: key }, customerOrders, state, chatByKey.get(key));
    })
    .sort((a, b) => {
      const aTime = a.latest_message_at ?? Date.parse(a.last_order_at ?? a.updated_at);
      const bTime = b.latest_message_at ?? Date.parse(b.last_order_at ?? b.updated_at);
      return bTime - aTime;
    });
}

/** Every order under this number, plus orders reached through a second number those orders carry. */
export async function ordersForCustomer(key: string): Promise<Order[]> {
  const byId = new Map<string, Order>();
  const seen = new Set<string>();
  let frontier = [key];
  // Two hops is plenty: number A → order with A + B → orders under B.
  for (let hop = 0; hop < 2 && frontier.length; hop++) {
    const batches = await Promise.all(frontier.map((k) => listCustomerOrders(k)));
    frontier.forEach((k) => seen.add(k));
    const next = new Set<string>();
    for (const order of batches.flat()) {
      byId.set(order.id, order);
      for (const k of orderIdentityKeys(order)) if (!seen.has(k)) next.add(k);
    }
    frontier = [...next].slice(0, 5);
  }
  return [...byId.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export async function getCustomerDetail(phoneKeyValue: string) {
  const key = phoneKey(phoneKeyValue);
  // Reads only this customer's rows. It used to build the whole customer
  // directory (every order, profile, chat state and WhatsApp chat) to show one.
  const orders = await ordersForCustomer(key);
  const ids = orders.map((order) => order.id);
  const [profile, state, manifests, trackingEvents, alerts, events] = await Promise.all([
    getCustomerProfile(key),
    getChatStateByPhoneKey(key),
    listManifests(ids),
    listTrackingEventsForOrders(ids),
    listCustomerAlerts(ids),
    listCustomerEvents(key),
  ]);
  const base =
    profile ??
    (await ensureCustomerProfile({
      phone_key: key,
      primary_phone: orders[0]?.phone_number || phoneKeyValue,
      display_name: orders[0]?.customer_name || "",
    }));
  const customer = summarize({ ...base, phone_key: key }, orders, state ?? undefined, undefined);
  // No chat state yet: the customer's WhatsApp chat is still reachable by number.
  if (!customer.chat_id && customer.primary_phone.replace(/\D/g, "").length >= 9) {
    customer.chat_id = phoneToChatId(customer.primary_phone);
  }
  const orderIds = new Set(ids);
  const messages = customer.chat_id
    ? await workerFetch<WaMessage[]>(`/messages/${encodeURIComponent(customer.chat_id)}?peek=1`).catch(() => [])
    : [];
  return {
    customer,
    orders,
    manifests: manifests.filter((manifest) => orderIds.has(manifest.order_id)),
    tracking_events: trackingEvents, // already scoped to this customer's orders
    alerts: alerts.filter((alert) => orderIds.has(alert.order_id)),
    events,
    messages: messages.slice(-50),
  };
}
