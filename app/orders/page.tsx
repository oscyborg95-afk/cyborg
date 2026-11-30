"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import Link from "next/link";
import { DISTRICTS, shippingFeeFor } from "@/lib/districts";
import { makeTemplates } from "@/lib/templates";
import { itemsSubtotal } from "@/lib/items";
import {
  PAYMENT_METHODS,
  PAYMENT_METHOD_META,
  isPrepaid,
  owesRefund,
  orderValue,
  paymentMethodOf,
  type PaymentMethod,
} from "@/lib/payments";
import { phoneToChatId } from "@/lib/phone";
import {
  customerRisk,
  findDuplicates,
  duplicateOrderIds,
  recentOrdersForPhone,
} from "@/lib/risk";
import type {
  AlertKind,
  CustomerAlert,
  DeliveryAttempt,
  MessageTemplates,
  Order,
  OrderItem,
  OrderStatus,
  Product,
  SalesAccount,
  ShippingManifest,
  TrackingHealth,
  TrackingEvent,
  TrackingNotificationJob,
} from "@/lib/types";
import { Froggy } from "../components/froggy";
import { BranchChip } from "../components/branch-chip";
import { branchDisplayName, branchHue } from "@/lib/courier-branches";
import { Button, Card } from "../components/ui";
import { CityPicker } from "../components/city-picker";
import { ItemsEditor } from "../components/items-editor";
import { RemittancePanel } from "../components/remittance-panel";
import { CancelOrderDialog } from "../components/cancel-order-dialog";

// Manual fallback flow: paste → parse → verify → save → book → copy.
// The realtime workspace at / replaces this for day-to-day work, but this page
// still handles orders that arrive outside WhatsApp and status bookkeeping.

interface ReviewForm {
  sales_account_id: string;
  customer_name: string;
  phone_number: string;
  phone_2: string;
  parsed_address: string;
  city: string;
  city_id: number | null; // exact courier city id from the picker; null → resolve by name
  district: string;
  items: OrderItem[]; // multi-product cart — subtotal feeds the COD total
  shipping_fee: string;
  discount: string;
  payment_method: PaymentMethod;
  replaces_order_id: string; // only meaningful for a replacement
}

const STATUS_STYLE: Record<OrderStatus, string> = {
  pending: "bg-[#f2ede3] text-ink-soft",
  booked: "bg-sky-tint text-sky-dark",
  delivered: "bg-pond text-frog-dark",
  returned: "bg-flame-tint text-flame-dark",
  cancelled: "bg-[#ece8e1] text-ink-soft line-through",
};

// Customer tracking alerts — friendly label per kind, and which order status
// each one is naturally sent at (used to decide which send buttons to surface).
const ALERT_LABELS: Record<AlertKind, string> = {
  out_for_delivery: "🛵 Out for delivery",
  delivered: "💚 Delivered thank-you",
  returned: "↩️ Redeliver offer",
};
const ALERT_FOR_STATUS: Record<AlertKind, OrderStatus> = {
  out_for_delivery: "booked",
  delivered: "delivered",
  returned: "returned",
};

const inputCls =
  "mt-1 min-h-11 w-full rounded-xl border-2 border-cardline bg-cream/60 px-3 py-2 font-display text-base font-bold text-ink outline-none focus:border-frog sm:min-h-0 sm:text-sm";

function confirmationBlock(
  order: Order,
  manifest?: ShippingManifest,
  overrides: MessageTemplates = {},
  businessName = "Your Store"
): string {
  return makeTemplates(overrides, businessName).shippedConfirmation(
    order.total_cod,
    manifest?.tracking_id,
    isPrepaid(order)
  );
}

// Visual style for each timeline outcome.
const OUTCOME_STYLE: Record<string, { dot: string; label: string; emoji: string }> = {
  booked: { dot: "bg-sky", label: "Booked", emoji: "📦" },
  in_transit: { dot: "bg-gold", label: "In transit", emoji: "🚚" },
  delivered: { dot: "bg-frog", label: "Delivered", emoji: "✅" },
  returned: { dot: "bg-flame", label: "Returned", emoji: "↩️" },
  cancelled: { dot: "bg-ink-soft", label: "Cancelled by courier", emoji: "⛔" },
};

function fmtDateTime(iso: string): string {
  return new Date(iso).toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

// Orders per history page. Open orders always load on top of this.
const PAGE_SIZE = 100;

type DatePreset = "all" | "today" | "yesterday" | "7days" | "month" | "custom";
type StatusFilter = "all" | "pending" | "booked" | "delivered" | "returned" | "cancelled" | "unremitted";

function isSameDay(d1: Date, d2: Date): boolean {
  return (
    d1.getFullYear() === d2.getFullYear() &&
    d1.getMonth() === d2.getMonth() &&
    d1.getDate() === d2.getDate()
  );
}

function isDateInRange(createdAtIso: string, preset: DatePreset, customStart: string, customEnd: string): boolean {
  if (preset === "all") return true;
  const date = new Date(createdAtIso);
  const now = new Date();
  
  if (preset === "today") {
    return isSameDay(date, now);
  }
  
  if (preset === "yesterday") {
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    return isSameDay(date, yesterday);
  }
  
  if (preset === "7days") {
    const sevenDaysAgo = new Date(now);
    sevenDaysAgo.setDate(now.getDate() - 7);
    sevenDaysAgo.setHours(0, 0, 0, 0);
    return date >= sevenDaysAgo;
  }
  
  if (preset === "month") {
    return date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth();
  }
  
  if (preset === "custom") {
    let valid = true;
    if (customStart) {
      const start = new Date(customStart);
      start.setHours(0, 0, 0, 0);
      if (date < start) valid = false;
    }
    if (customEnd) {
      const end = new Date(customEnd);
      end.setHours(23, 59, 59, 999);
      if (date > end) valid = false;
    }
    return valid;
  }
  
  return true;
}

export default function OrdersPage() {
  const [rawText, setRawText] = useState("");
  const [parsing, setParsing] = useState(false);
  const [form, setForm] = useState<ReviewForm | null>(null);
  const [saving, setSaving] = useState(false);
  const [orders, setOrders] = useState<Order[]>([]);
  const [manifests, setManifests] = useState<ShippingManifest[]>([]);
  // Newest checkpoint per order; full timelines load when an order is opened.
  const [latestEvents, setLatestEvents] = useState<TrackingEvent[]>([]);
  const [alertedIds, setAlertedIds] = useState<Set<string>>(new Set());
  const [openTimelines, setOpenTimelines] = useState<Set<string>>(new Set());
  // Bumped on every refresh so any open timeline re-reads its history.
  const [timelineVersion, setTimelineVersion] = useState(0);
  // History is paged: the newest `pageLimit` orders plus every open order.
  const pageLimitRef = useRef(PAGE_SIZE);
  const [totalOrders, setTotalOrders] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [alertBusy, setAlertBusy] = useState<string | null>(null); // `${orderId}:${kind}`
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [showManual, setShowManual] = useState(false);
  const [usingSupabase, setUsingSupabase] = useState(true);
  const [bookingId, setBookingId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [products, setProducts] = useState<Product[]>([]);
  const [salesAccounts, setSalesAccounts] = useState<SalesAccount[]>([]);
  const [salesAccountFilter, setSalesAccountFilter] = useState("all");
  const [branchFilter, setBranchFilter] = useState("all");
  const [syncing, setSyncing] = useState(false);
  const [syncNote, setSyncNote] = useState<string | null>(null);
  const [msgTemplates, setMsgTemplates] = useState<MessageTemplates>({});
  const [businessName, setBusinessName] = useState("Your Store");
  const [search, setSearch] = useState("");
  const [datePreset, setDatePreset] = useState<DatePreset>("all");
  const [customStart, setCustomStart] = useState("");
  const [customEnd, setCustomEnd] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [redeliverSentId, setRedeliverSentId] = useState<string | null>(null);
  const [rebookingId, setRebookingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [cancelTarget, setCancelTarget] = useState<Order | null>(null);
  const [trackingHealth, setTrackingHealth] = useState<TrackingHealth | null>(null);
  const [deliveryAttempts, setDeliveryAttempts] = useState<DeliveryAttempt[]>([]);
  const [ordersLoading, setOrdersLoading] = useState(true);
  const [deliveryLoadError, setDeliveryLoadError] = useState<string | null>(null);
  const [sellerSavingId, setSellerSavingId] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [ordersRes, productsRes, settingsRes, healthRes, accountsRes] = await Promise.all([
        fetch(`/api/orders?limit=${pageLimitRef.current}`),
        fetch("/api/products"),
        fetch("/api/settings"),
        fetch("/api/tracking/health"),
        fetch("/api/sales-accounts"),
      ]);
      const data = await ordersRes.json();
      if (ordersRes.ok) {
        setOrders(data.orders);
        setManifests(data.manifests);
        setLatestEvents(data.latestEvents ?? []);
        setAlertedIds(new Set<string>(data.alertedOrderIds ?? []));
        setTotalOrders(data.total ?? data.orders.length);
        setTimelineVersion((v) => v + 1);
        setDeliveryAttempts(data.deliveryAttempts ?? []);
        setUsingSupabase(data.usingSupabase);
        setDeliveryLoadError(null);
      } else {
        setDeliveryLoadError(data.error || "Could not load delivery attempts");
      }
      const productsData = await productsRes.json();
      if (productsRes.ok) setProducts(productsData.products);
      const accountsData = await accountsRes.json();
      if (accountsRes.ok) setSalesAccounts(accountsData.accounts ?? []);
      const settingsData = await settingsRes.json();
      if (settingsRes.ok) {
        setMsgTemplates(settingsData.settings?.templates ?? {});
        setBusinessName(settingsData.settings?.business_name || "Your Store");
      }
      const healthData = await healthRes.json();
      if (healthRes.ok) setTrackingHealth(healthData.health);
    } catch (err) {
      setDeliveryLoadError(
        err instanceof Error ? err.message : "Could not connect to the delivery service"
      );
    } finally {
      setOrdersLoading(false);
    }
  }, []);

  const syncTracking = useCallback(async () => {
    setSyncing(true);
    try {
      const res = await fetch("/api/track/sync", { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setSyncNote(
        data.checked === 0
          ? "Nothing riding with the courier right now."
          : `✅ ${data.delivered} delivered · ↩️ ${data.returned} returned · ` +
              (data.cancelled ? `⛔ ${data.cancelled} cancelled by courier · ` : "") +
              `🚚 ${data.inTransit} still moving` +
              (data.failures.length ? ` · ⚠️ ${data.failures.length} failed` : "")
      );
      await refresh();
    } catch (err) {
      setSyncNote(`⚠️ Sync failed: ${err instanceof Error ? err.message : "unknown error"}`);
    } finally {
      setSyncing(false);
    }
  }, [refresh]);

  const loadOlderOrders = useCallback(async () => {
    setLoadingMore(true);
    pageLimitRef.current += PAGE_SIZE;
    try {
      await refresh();
    } finally {
      setLoadingMore(false);
    }
  }, [refresh]);

  const latestByOrder = useMemo(
    () => new Map(latestEvents.map((e) => [e.order_id, e])),
    [latestEvents]
  );

  const setTimelineOpen = (key: string, open: boolean) =>
    setOpenTimelines((prev) => {
      if (prev.has(key) === open) return prev;
      const next = new Set(prev);
      if (open) next.add(key);
      else next.delete(key);
      return next;
    });

  useEffect(() => {
    // Load, then pull the latest courier statuses once per visit.
    refresh().then(syncTracking);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function handleParse() {
    setParsing(true);
    setError(null);
    try {
      const res = await fetch("/api/parse", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ raw_text: rawText }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setForm({
        sales_account_id: salesAccounts.find((account) => account.is_default)?.id ?? "00000000-0000-4000-8000-000000000001",
        customer_name: data.name,
        phone_number: data.phone,
        phone_2: data.phone_2 || "",
        parsed_address: data.address,
        city: data.city ?? "",
        city_id: null, // parser returns a name only; operator picks the exact city
        district: data.district,
        items: [],
        shipping_fee: String(data.shipping_fee),
        discount: "",
        payment_method: "cod",
        replaces_order_id: "",
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Parsing failed");
    } finally {
      setParsing(false);
    }
  }

  async function handleSave() {
    if (!form) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch("/api/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...form,
          raw_address: rawText,
          shipping_fee: Number(form.shipping_fee || 0),
          discount: Number(form.discount || 0),
          payment_method: form.payment_method,
          replaces_order_id: form.replaces_order_id || null,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setForm(null);
      setRawText("");
      setShowManual(false);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Save failed");
    } finally {
      setSaving(false);
    }
  }

  async function handleSalesAccountChange(orderId: string, salesAccountId: string) {
    setSellerSavingId(orderId);
    setError(null);
    try {
      const res = await fetch(`/api/orders/${orderId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sales_account_id: salesAccountId }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setOrders((current) => current.map((order) => order.id === orderId ? data.order : order));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Seller update failed");
    } finally {
      setSellerSavingId(null);
    }
  }

  async function handleBook(orderId: string) {
    // Last line of defence against shipping the same parcel twice: if this
    // customer already has another recent, un-returned order, make the operator
    // confirm before a second courier booking goes out.
    const order = orders.find((o) => o.id === orderId);
    if (order) {
      const dups = findDuplicates(orders, order);
      if (dups.length > 0) {
        const lines = dups
          .slice(0, 4)
          .map((d) => {
            const ref = d.order.order_no || d.order.id.slice(0, 8);
            const when =
              d.hoursApart < 1 ? "just now" : `${Math.round(d.hoursApart)}h earlier`;
            const flags = [
              d.alreadyShipped ? `already ${d.order.order_status}` : d.order.order_status,
              d.sameItem ? "same item" : "different item",
            ].join(", ");
            return `• ${ref} — Rs. ${d.order.total_cod} (${flags}, ${when})`;
          })
          .join("\n");
        const shipped = dups.some((d) => d.alreadyShipped);
        const ok = confirm(
          `⚠️ Possible duplicate for ${order.customer_name} (${order.phone_number}).\n\n` +
            `This customer already has ${dups.length} recent order${dups.length > 1 ? "s" : ""}:\n${lines}\n\n` +
            (shipped
              ? "One of them has ALREADY shipped — booking this too means two parcels go out.\n\n"
              : "") +
            "Book and ship this one anyway?"
        );
        if (!ok) return;
      }
    }
    setBookingId(orderId);
    setError(null);
    try {
      const res = await fetch(`/api/orders/${orderId}/book`, { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      if (data.manifest?.pdf_label_url) {
        window.open(data.manifest.pdf_label_url, "_blank");
      }
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Booking failed");
    } finally {
      setBookingId(null);
    }
  }

  // Manually (re)send a tracking alert to the customer. Confirms first if it has
  // already been sent, so a resend is always deliberate.
  async function handleSendAlert(order: Order, kind: AlertKind, alreadySent: boolean) {
    const label = ALERT_LABELS[kind];
    if (
      alreadySent &&
      !confirm(
        `The "${label}" message was already sent to ${order.customer_name}.\n\nSend it again?`
      )
    )
      return;
    setAlertBusy(`${order.id}:${kind}`);
    setError(null);
    try {
      const res = await fetch(`/api/orders/${order.id}/alert`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : `Couldn't send the ${label} message`);
    } finally {
      setAlertBusy(null);
    }
  }

  async function handleStatusChange(orderId: string, status: OrderStatus) {
    await fetch(`/api/orders/${orderId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status }),
    });
    await refresh();
  }

  // Back out of a cancellation: a booked parcel (it has a waybill) returns to
  // booked, anything else to pending. Stock moves back out with it.
  async function handleUndoCancel(order: Order) {
    const hasWaybill = manifests.some((m) => m.order_id === order.id);
    const next: OrderStatus = hasWaybill ? "booked" : "pending";
    if (!confirm(`Restore ${order.order_no ?? order.customer_name} to ${next}?`)) return;
    await handleStatusChange(order.id, next);
  }

  async function handleCopy(order: Order) {
    const manifest = manifests.find((m) => m.order_id === order.id);
    await navigator.clipboard.writeText(confirmationBlock(order, manifest, msgTemplates, businessName));
    setCopiedId(order.id);
    setTimeout(() => setCopiedId(null), 1500);
  }

  // --- Return workflow: apology message + one-click second attempt ----------

  async function handleRedeliverOffer(order: Order) {
    setError(null);
    try {
      const res = await fetch("/api/whatsapp/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chatId: phoneToChatId(order.phone_number),
          text: makeTemplates(msgTemplates, businessName).returnedApology(),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setRedeliverSentId(order.id);
      setTimeout(() => setRedeliverSentId(null), 2500);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Send failed");
    }
  }

  async function handleRebook(order: Order) {
    if (!confirm(`Re-book for ${order.customer_name} (Rs. ${order.total_cod})? A fresh pending order is created — book it when the customer confirms.`))
      return;
    setRebookingId(order.id);
    setError(null);
    try {
      const res = await fetch(`/api/orders/${order.id}/rebook`, { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Re-book failed");
    } finally {
      setRebookingId(null);
    }
  }

  async function handleDelete(order: Order) {
    const ref = order.order_no ? `${order.order_no} — ` : "";
    if (
      !confirm(
        `Archive order ${ref}${order.customer_name} (Rs. ${order.total_cod})?\n\nIt will leave the operational list, but its tracking, stock, and financial history will be preserved.`
      )
    )
      return;
    setDeletingId(order.id);
    setError(null);
    try {
      const res = await fetch(`/api/orders/${order.id}`, { method: "DELETE" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      if (expandedId === order.id) setExpandedId(null);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Archive failed");
    } finally {
      setDeletingId(null);
    }
  }

  // Orders that share a customer + a 72h window with another live order — the
  // set the list badges as "possible duplicate".
  const dupIds = useMemo(() => duplicateOrderIds(orders), [orders]);
  const salesAccountById = useMemo(
    () => new Map(salesAccounts.map((account) => [account.id, account])),
    [salesAccounts]
  );

  // --- Cash reconciliation ---------------------------------------------------

  const unremitted = orders.filter((o) => o.order_status === "delivered" && !o.remitted_at);
  const unremittedTotal = unremitted.reduce((sum, o) => sum + Number(o.total_cod), 0);

  // --- Filters & Metrics Calculations ---------------------------------------

  const filteredOrders = useMemo(() => {
    return orders.filter((order) => {
      // 1. Status Filter
      if (statusFilter === "pending" && order.order_status !== "pending") return false;
      if (statusFilter === "booked" && order.order_status !== "booked") return false;
      if (statusFilter === "delivered" && order.order_status !== "delivered") return false;
      if (statusFilter === "returned" && order.order_status !== "returned") return false;
      if (statusFilter === "cancelled" && order.order_status !== "cancelled") return false;
      if (statusFilter === "unremitted" && !(order.order_status === "delivered" && !order.remitted_at)) return false;
      if (salesAccountFilter !== "all" && order.sales_account_id !== salesAccountFilter) return false;
      const manifest = manifests.find((m) => m.order_id === order.id);
      const branch = manifest?.courier_branch ? branchDisplayName(manifest.courier_branch) : "";
      if (branchFilter !== "all" && branch !== branchFilter) return false;

      // 2. Date Filter
      if (!isDateInRange(order.created_at, datePreset, customStart, customEnd)) return false;

      // 3. Search query
      const q = search.trim().toLowerCase();
      if (!q) return true;
      return [
        branch,
        order.customer_name,
        order.phone_number,
        order.phone_2,
        order.city,
        order.district,
        order.item_name,
        order.order_status,
        manifest?.tracking_id ?? "",
      ]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
  }, [orders, manifests, statusFilter, salesAccountFilter, branchFilter, datePreset, customStart, customEnd, search]);

  // Branches that currently hold at least one of the loaded orders, busiest first.
  const branchCounts = useMemo(() => {
    const liveOrderIds = new Set(orders.map((order) => order.id));
    const counts = new Map<string, number>();
    for (const manifest of manifests) {
      if (!manifest.courier_branch || !liveOrderIds.has(manifest.order_id)) continue;
      const name = branchDisplayName(manifest.courier_branch);
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [orders, manifests]);

  const filteredTotalCod = useMemo(() => {
    return filteredOrders.reduce((sum, o) => sum + Number(o.total_cod || 0), 0);
  }, [filteredOrders]);

  const todayOrders = useMemo(() => {
    const now = new Date();
    return orders.filter((o) => isSameDay(new Date(o.created_at), now));
  }, [orders]);

  const todayCodTotal = useMemo(() => {
    return todayOrders.reduce((sum, o) => sum + Number(o.total_cod || 0), 0);
  }, [todayOrders]);

  const pendingCount = useMemo(() => {
    return orders.filter((o) => o.order_status === "pending").length;
  }, [orders]);

  const bookedCount = useMemo(() => {
    return orders.filter((o) => o.order_status === "booked").length;
  }, [orders]);

  const deliveredCount = useMemo(() => {
    return orders.filter((o) => o.order_status === "delivered").length;
  }, [orders]);

  const returnedCount = useMemo(() => {
    return orders.filter((o) => o.order_status === "returned").length;
  }, [orders]);

  const cancelledCount = useMemo(() => {
    return orders.filter((o) => o.order_status === "cancelled").length;
  }, [orders]);

  const isFiltered = statusFilter !== "all" || salesAccountFilter !== "all" || branchFilter !== "all" || datePreset !== "all" || Boolean(search.trim()) || Boolean(customStart) || Boolean(customEnd);

  const resetFilters = () => {
    setStatusFilter("all");
    setSalesAccountFilter("all");
    setBranchFilter("all");
    setDatePreset("all");
    setCustomStart("");
    setCustomEnd("");
    setSearch("");
  };

  const setField = (
    field: Exclude<keyof ReviewForm, "items" | "city_id" | "payment_method">,
    value: string
  ) => {
    setForm((f) => {
      if (!f) return f;
      const next = { ...f, [field]: value };
      if (field === "district") next.shipping_fee = String(shippingFeeFor(value));
      return next;
    });
  };

  // Order value vs. what the courier collects — identical for COD, and Rs. 0 to
  // collect on a bank transfer or a replacement.
  const orderTotal = form
    ? Math.max(
        0,
        itemsSubtotal(form.items) + Number(form.shipping_fee || 0) - Number(form.discount || 0)
      )
    : 0;
  const formPrepaid = form ? form.payment_method !== "cod" : false;
  const totalCod = formPrepaid ? 0 : orderTotal;

  return (
    <main className="mx-auto min-w-0 max-w-5xl space-y-5 p-4 sm:p-6">
      <header className="flex items-center gap-3">
        <Froggy mood={orders.length > 0 ? "happy" : "idle"} size={56} />
        <div className="min-w-0 flex-1">
          <h1 className="font-display text-2xl font-extrabold text-ink">Orders &amp; tracking</h1>
          <p className="font-display text-sm font-bold leading-snug text-ink-soft">
            Every order, its courier status, and the full delivery timeline
          </p>
        </div>
        <details className="group relative ml-auto lg:hidden">
          <summary className="btn3d flex min-h-11 min-w-11 cursor-pointer list-none items-center justify-center border-cardline bg-surface px-3 font-display text-xl font-extrabold text-ink" aria-label="Open order actions">
            •••
          </summary>
          <div className="absolute right-0 z-30 mt-2 grid w-[min(18rem,calc(100vw-2rem))] gap-2 rounded-2xl border-2 border-cardline bg-surface p-3 shadow-xl">
            <Button tone={showManual ? "ghost" : "gold"} onClick={() => { setShowManual((v) => !v); if (showManual) { setForm(null); setRawText(""); } }} className="w-full">
              {showManual ? "✕ Close manual order" : "＋ Add manual order"}
            </Button>
            <Button tone="grape" onClick={syncTracking} disabled={syncing} className="w-full">
              {syncing ? "📡 Checking courier…" : "📡 Sync tracking"}
            </Button>
            <Link href="/reports" className="btn3d flex min-h-11 items-center justify-center border-cardline bg-surface px-3 font-display text-sm font-extrabold text-ink">📊 Reports &amp; exports</Link>
            <Link href="/invoices" className="block"><Button tone="sky" className="w-full">🖨️ Print invoices</Button></Link>
          </div>
        </details>
        <div className="hidden gap-2 lg:ml-auto lg:flex">
          <Button
            tone={showManual ? "ghost" : "gold"}
            onClick={() => {
              setShowManual((v) => !v);
              if (showManual) {
                setForm(null);
                setRawText("");
              }
            }}
          >
            {showManual ? "✕ Close" : "＋ Add manual order"}
          </Button>
          <Button tone="grape" onClick={syncTracking} disabled={syncing}>
            {syncing ? "📡 Checking courier…" : "📡 Sync tracking"}
          </Button>
          <Link href="/reports" className="btn3d inline-flex items-center border-cardline bg-surface px-4 py-2 font-display text-sm font-extrabold text-ink">📊 Reports &amp; exports</Link>
          <Link href="/invoices">
            <Button tone="sky">🖨️ Print invoices</Button>
          </Link>
        </div>
      </header>

      <RemittancePanel
        outstandingCount={unremitted.length}
        outstandingGross={unremittedTotal}
        onRecorded={async (message) => {
          setSyncNote(message);
          await refresh();
        }}
      />

      {trackingHealth && <TrackingHealthPanel health={trackingHealth} />}

      <DeliveryRescuePanel
        attempts={deliveryAttempts}
        orders={orders}
        loading={ordersLoading}
        loadError={deliveryLoadError}
        onUpdated={refresh}
      />

      {syncNote && (
        <Card className="animate-pop p-3">
          <p className="font-display text-sm font-bold text-ink">{syncNote}</p>
        </Card>
      )}

      {!usingSupabase && (
        <Card className="!border-gold bg-gold/10 p-3">
          <p className="font-display text-xs font-bold text-ink">
            ⚠️ Running on the in-memory store — orders are lost on restart. Set DATABASE_URL in
            .env.local to persist.
          </p>
        </Card>
      )}

      {error && (
        <p className="rounded-xl border-2 border-[#f3c1c1] bg-[#fdecec] p-3 font-display text-sm font-bold text-[#c04545]">
          {error}
        </p>
      )}

      {showManual && (
        <>
      <Card className="p-5">
        <h2 className="mb-2 font-display text-lg font-extrabold text-ink">
          Paste raw text
        </h2>
        <p className="mb-2 font-display text-xs font-bold text-ink-soft">
          For orders that didn&apos;t arrive on WhatsApp (a phone call, Instagram, a walk-in).
          WhatsApp chats parse automatically in the workspace — you don&apos;t need this for those.
        </p>
        <textarea
          className="h-32 w-full rounded-xl border-2 border-cardline bg-cream/60 p-3 text-base font-semibold text-ink outline-none focus:border-frog sm:text-sm"
          placeholder="Paste the customer's address message here…"
          value={rawText}
          onChange={(e) => setRawText(e.target.value)}
        />
        <Button
          tone="grape"
          onClick={handleParse}
          disabled={parsing || !rawText.trim()}
          className="mt-3"
        >
          {parsing ? "🤔 Parsing…" : "🪄 Parse with AI"}
        </Button>
      </Card>

      {form && (
        <Card className="animate-pop p-4 sm:p-5">
          <h2 className="mb-3 font-display text-lg font-extrabold text-ink">2 · Verify &amp; save</h2>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="font-display text-xs font-bold text-ink-soft sm:col-span-2">
              Selling for
              <select
                className={inputCls}
                value={form.sales_account_id}
                onChange={(e) => setField("sales_account_id", e.target.value)}
              >
                {salesAccounts.map((account) => (
                  <option key={account.id} value={account.id}>{account.name}</option>
                ))}
              </select>
            </label>
            <label className="font-display text-xs font-bold text-ink-soft">
              Name
              <input
                className={inputCls}
                value={form.customer_name}
                onChange={(e) => setField("customer_name", e.target.value)}
              />
            </label>
            <label className="font-display text-xs font-bold text-ink-soft">
              Phone
              <input
                className={inputCls}
                value={form.phone_number}
                onChange={(e) => setField("phone_number", e.target.value)}
              />
              {form.phone_number.replace(/\D/g, "").length >= 9 &&
                (() => {
                  const risk = customerRisk(orders, form.phone_number);
                  return (
                    <span
                      className={
                        "mt-1 inline-block rounded-full px-2 py-0.5 font-display text-[10px] font-extrabold " +
                        (risk.tier === "risky"
                          ? "bg-flame-tint text-flame-dark"
                          : risk.tier === "watch"
                            ? "bg-gold/25 text-gold-dark"
                            : risk.tier === "good"
                              ? "bg-pond text-frog-dark"
                              : "bg-[#f2ede3] text-ink-soft")
                      }
                    >
                      {risk.emoji} {risk.label}
                    </span>
                  );
                })()}
              {form.phone_number.replace(/\D/g, "").length >= 9 &&
                (() => {
                  const recent = recentOrdersForPhone(orders, form.phone_number);
                  if (recent.length === 0) return null;
                  const r = recent[0];
                  const ref = r.order_no || r.id.slice(0, 8);
                  return (
                    <div className="mt-1.5 rounded-lg border-2 border-flame/40 bg-flame-tint px-2.5 py-1.5 font-display text-[11px] font-bold text-flame-dark">
                      ⚠️ This number already has {recent.length} recent order
                      {recent.length > 1 ? "s" : ""} ({ref}
                      {recent.length > 1 ? " +more" : ""}, {r.order_status}). Make sure this isn&rsquo;t
                      the same order before saving.
                    </div>
                  );
                })()}
            </label>
            <label className="font-display text-xs font-bold text-ink-soft">
              Phone 2 (optional)
              <input
                className={inputCls}
                value={form.phone_2}
                onChange={(e) => setField("phone_2", e.target.value)}
              />
            </label>
            <label className="font-display text-xs font-bold text-ink-soft sm:col-span-2">
              Address
              <input
                className={inputCls}
                value={form.parsed_address}
                onChange={(e) => setField("parsed_address", e.target.value)}
              />
            </label>
            <label className="font-display text-xs font-bold text-ink-soft">
              City / Town
              <CityPicker
                className={inputCls}
                value={form.city}
                onChange={(city, cityId) =>
                  setForm((f) => (f ? { ...f, city, city_id: cityId } : f))
                }
              />
            </label>
            <label className="font-display text-xs font-bold text-ink-soft">
              District
              <select
                className={inputCls}
                value={form.district}
                onChange={(e) => setField("district", e.target.value)}
              >
                {DISTRICTS.map((d) => (
                  <option key={d}>{d}</option>
                ))}
              </select>
            </label>
            <div className="sm:col-span-2">
              <ItemsEditor
                products={products}
                items={form.items}
                onChange={(items) => setForm((f) => (f ? { ...f, items } : f))}
              />
            </div>
            <label className="font-display text-xs font-bold text-ink-soft">
              Shipping (Rs.)
              <input
                type="number"
                className={inputCls}
                value={form.shipping_fee}
                onChange={(e) => setField("shipping_fee", e.target.value)}
              />
            </label>
            <label className="font-display text-xs font-bold text-ink-soft">
              Discount (Rs.)
              <input
                type="number"
                className={inputCls}
                value={form.discount}
                onChange={(e) => setField("discount", e.target.value)}
              />
            </label>
            <div className="flex flex-col justify-end rounded-xl bg-gold/15 px-3 py-2 font-display text-sm font-extrabold text-ink">
              <span>Courier collects: Rs. {totalCod}</span>
              {formPrepaid && (
                <span className="text-[11px] font-bold text-ink-soft">
                  Order value Rs. {orderTotal}{" "}
                  {form.payment_method === "bank_transfer" ? "(already paid)" : "(our cost)"}
                </span>
              )}
            </div>
          </div>
          {/* How the customer settles — replaces the old habit of zeroing the
              parcel with a full-amount discount. */}
          <div className="mt-3">
            <p className="font-display text-xs font-bold text-ink-soft">Payment method</p>
            <div className="mt-1 flex flex-wrap gap-2">
              {PAYMENT_METHODS.map((m) => {
                const meta = PAYMENT_METHOD_META[m];
                const on = form.payment_method === m;
                return (
                  <button
                    key={m}
                    type="button"
                    onClick={() =>
                      setForm((f) =>
                        f
                          ? {
                              ...f,
                              payment_method: m,
                              replaces_order_id:
                                m === "replacement" ? f.replaces_order_id : "",
                            }
                          : f
                      )
                    }
                    className={`rounded-xl border-2 px-3 py-1.5 font-display text-xs font-extrabold transition ${
                      on
                        ? "border-frog bg-frog/15 text-ink"
                        : "border-cardline bg-cream/60 text-ink-soft hover:border-frog/50"
                    }`}
                  >
                    {meta.emoji} {meta.label}
                  </button>
                );
              })}
            </div>
            <p className="mt-1 text-[11px] font-semibold text-ink-soft">
              {PAYMENT_METHOD_META[form.payment_method].hint}
            </p>
          </div>
          <Button tone="frog" onClick={handleSave} disabled={saving} className="mt-4">
            {saving ? "Saving…" : "💾 Save order"}
          </Button>
        </Card>
      )}
        </>
      )}

      {/* Summary Metrics Bar */}
      <section className="grid grid-cols-2 gap-3 sm:grid-cols-4" aria-label="Orders summary metrics">
        <Card className="p-3 sm:p-4">
          <div className="flex items-center justify-between text-xs font-bold text-ink-soft">
            <span>📦 Total Orders</span>
            <span className="rounded-full bg-surface-soft px-2 py-0.5 font-mono text-[10px] text-ink">{orders.length}</span>
          </div>
          <div className="mt-1 font-display text-lg font-extrabold text-ink sm:text-xl">
            Rs. {orders.reduce((sum, o) => sum + Number(o.total_cod || 0), 0).toLocaleString("en-LK")}
          </div>
          <p className="mt-0.5 text-[11px] font-semibold text-ink-soft">Lifetime COD volume</p>
        </Card>

        <Card className="p-3 sm:p-4 !border-frog/40 bg-pond/40">
          <div className="flex items-center justify-between text-xs font-bold text-frog-dark">
            <span>☀️ Today&apos;s Orders</span>
            <span className="rounded-full bg-frog/20 px-2 py-0.5 font-mono text-[10px] font-extrabold text-frog-dark">{todayOrders.length}</span>
          </div>
          <div className="mt-1 font-display text-lg font-extrabold text-frog-dark sm:text-xl">
            Rs. {todayCodTotal.toLocaleString("en-LK")}
          </div>
          <p className="mt-0.5 text-[11px] font-semibold text-frog-dark/80">Placed today</p>
        </Card>

        <Card className="p-3 sm:p-4 !border-gold/40 bg-gold/10">
          <div className="flex items-center justify-between text-xs font-bold text-gold-dark">
            <span>⏳ Ready to Book</span>
            <span className="rounded-full bg-gold/20 px-2 py-0.5 font-mono text-[10px] font-extrabold text-gold-dark">{pendingCount}</span>
          </div>
          <div className="mt-1 font-display text-lg font-extrabold text-gold-dark sm:text-xl">
            {pendingCount} parcel{pendingCount === 1 ? "" : "s"}
          </div>
          <p className="mt-0.5 text-[11px] font-semibold text-gold-dark/80">Awaiting courier dispatch</p>
        </Card>

        <Card className="p-3 sm:p-4 !border-grape/40 bg-grape-tint/40">
          <div className="flex items-center justify-between text-xs font-bold text-grape-dark">
            <span>💰 Unremitted COD</span>
            <span className="rounded-full bg-grape/20 px-2 py-0.5 font-mono text-[10px] font-extrabold text-grape-dark">{unremitted.length}</span>
          </div>
          <div className="mt-1 font-display text-lg font-extrabold text-grape-dark sm:text-xl">
            Rs. {unremittedTotal.toLocaleString("en-LK")}
          </div>
          <p className="mt-0.5 text-[11px] font-semibold text-grape-dark/80">Collected by courier</p>
        </Card>
      </section>

      <Card className="space-y-4 p-4 sm:p-5">
        {/* Header & Search */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b-2 border-cardline/60 pb-3">
          <div>
            <h2 className="font-display text-lg font-extrabold text-ink">
              Orders List ({filteredOrders.length}{isFiltered ? ` of ${orders.length}` : ""})
            </h2>
            {isFiltered && (
              <p className="text-xs font-bold text-frog-dark">
                Filtered Total COD: <span className="font-extrabold">Rs. {filteredTotalCod.toLocaleString("en-LK")}</span>
              </p>
            )}
          </div>

          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
            <input
              type="search"
              className="min-h-11 w-full rounded-xl border-2 border-cardline bg-cream/60 px-3 py-2 text-base font-semibold text-ink outline-none focus:border-frog sm:w-64 sm:min-h-0 sm:py-1.5 sm:text-sm"
              placeholder="🔎 Search name, phone, city, tracking…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {isFiltered && (
              <Button tone="ghost" onClick={resetFilters} className="min-h-11 text-xs sm:min-h-0 sm:py-1">
                ✕ Clear filters
              </Button>
            )}
          </div>
        </div>

        {/* Date Filter Toolbar */}
        <div className="space-y-2">
          <span className="block shrink-0 font-display text-xs font-extrabold uppercase tracking-wide text-ink-soft">
            📅 Date:
          </span>
          <div className="-mx-1 flex snap-x items-center gap-2 overflow-x-auto px-1 pb-1" role="group" aria-label="Filter orders by date">
            {(
              [
                ["all", "All Time"],
                ["today", "Today"],
                ["yesterday", "Yesterday"],
                ["7days", "Last 7 Days"],
                ["month", "This Month"],
                ["custom", "Custom Range"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                onClick={() => setDatePreset(key)}
                className={`min-h-11 shrink-0 snap-start rounded-xl border-2 px-3 py-2 font-display text-xs font-extrabold transition sm:min-h-0 sm:py-1 ${
                  datePreset === key
                    ? "border-frog bg-pond text-frog-dark shadow-xs"
                    : "border-cardline bg-surface text-ink-soft hover:border-frog/50"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {/* Custom Date Inputs */}
          {datePreset === "custom" && (
            <div className="grid grid-cols-1 gap-2 rounded-xl border-2 border-cardline bg-cream/40 p-2 sm:ml-2 sm:mt-0 sm:flex sm:items-center">
              <label className="grid gap-1 text-xs font-bold text-ink-soft sm:flex sm:items-center">
                From:
                <input
                  type="date"
                  value={customStart}
                  onChange={(e) => setCustomStart(e.target.value)}
                  className="min-h-11 rounded-lg border border-cardline bg-surface px-2 py-2 font-display text-base text-ink outline-none focus:border-frog sm:min-h-0 sm:py-0.5 sm:text-xs"
                />
              </label>
              <label className="grid gap-1 text-xs font-bold text-ink-soft sm:flex sm:items-center">
                To:
                <input
                  type="date"
                  value={customEnd}
                  onChange={(e) => setCustomEnd(e.target.value)}
                  className="min-h-11 rounded-lg border border-cardline bg-surface px-2 py-2 font-display text-base text-ink outline-none focus:border-frog sm:min-h-0 sm:py-0.5 sm:text-xs"
                />
              </label>
            </div>
          )}
        </div>

        {/* Status Filter Toolbar */}
        <div className="space-y-2">
          <span className="block shrink-0 font-display text-xs font-extrabold uppercase tracking-wide text-ink-soft">
            🏷️ Status:
          </span>
          <div className="-mx-1 flex snap-x items-center gap-2 overflow-x-auto px-1 pb-1" role="group" aria-label="Filter orders by status">
            {(
              [
                ["all", `All (${orders.length})`],
                ["pending", `Pending (${pendingCount})`],
                ["booked", `Booked (${bookedCount})`],
                ["delivered", `Delivered (${deliveredCount})`],
                ["returned", `Returned (${returnedCount})`],
                ["cancelled", `Cancelled (${cancelledCount})`],
                ["unremitted", `Unremitted (${unremitted.length})`],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                onClick={() => setStatusFilter(key)}
                className={`min-h-11 shrink-0 snap-start rounded-xl border-2 px-3 py-2 font-display text-xs font-extrabold transition sm:min-h-0 sm:py-1 ${
                  statusFilter === key
                    ? "border-grape bg-grape-tint text-grape-dark shadow-xs"
                    : "border-cardline bg-surface text-ink-soft hover:border-grape/50"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          {(statusFilter === "booked" || statusFilter === "pending") && (
            <Link
              href={`/announcements?audience=${statusFilter}`}
              className="inline-flex min-h-11 items-center gap-2 rounded-xl border-2 border-grape bg-grape-tint px-3 py-2 font-display text-xs font-extrabold text-grape-dark transition hover:bg-grape/20"
            >
              📢 Notify these customers
              <span className="font-bold text-grape-dark/70">
                holiday, delay or courier strike
              </span>
            </Link>
          )}
        </div>

        {/* Financial owner filter */}
        <div className="space-y-2">
          <span className="block font-display text-xs font-extrabold uppercase tracking-wide text-ink-soft">
            👤 Selling for:
          </span>
          <div className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1" role="group" aria-label="Filter orders by sales account">
            <button
              onClick={() => setSalesAccountFilter("all")}
              className={`min-h-11 shrink-0 rounded-xl border-2 px-3 py-2 font-display text-xs font-extrabold ${salesAccountFilter === "all" ? "border-frog bg-pond text-frog-dark" : "border-cardline bg-surface text-ink-soft"}`}
            >
              All sellers
            </button>
            {salesAccounts.map((account) => (
              <button
                key={account.id}
                onClick={() => setSalesAccountFilter(account.id)}
                className={`min-h-11 shrink-0 rounded-xl border-2 px-3 py-2 font-display text-xs font-extrabold ${salesAccountFilter === account.id ? "border-grape bg-grape-tint text-grape-dark" : "border-cardline bg-surface text-ink-soft"}`}
              >
                {account.name} ({orders.filter((order) => order.sales_account_id === account.id).length})
              </button>
            ))}
          </div>
        </div>

        {/* Courier branch filter */}
        {branchCounts.length > 0 && (
          <div className="space-y-2">
            <span className="block font-display text-xs font-extrabold uppercase tracking-wide text-ink-soft">
              📍 Courier branch:
            </span>
            <div className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1" role="group" aria-label="Filter orders by courier branch">
              <button
                onClick={() => setBranchFilter("all")}
                className={`min-h-11 shrink-0 rounded-xl border-2 px-3 py-2 font-display text-xs font-extrabold ${branchFilter === "all" ? "border-frog bg-pond text-frog-dark" : "border-cardline bg-surface text-ink-soft"}`}
              >
                All branches
              </button>
              {branchCounts.map(([name, count]) => (
                <button
                  key={name}
                  onClick={() => setBranchFilter(branchFilter === name ? "all" : name)}
                  aria-pressed={branchFilter === name}
                  style={{ "--branch-hue": branchHue(name) } as CSSProperties}
                  className={`branch-chip inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-xl border-2 px-3 py-2 font-display text-xs font-extrabold ${branchFilter === name ? "ring-2 ring-ink ring-offset-1" : "opacity-80 hover:opacity-100"}`}
                >
                  <span aria-hidden className="branch-chip-dot h-2 w-2 rounded-full" />
                  {name} ({count})
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Orders Table or Empty State */}
        {orders.length === 0 ? (
          <div className="flex flex-col items-center gap-2 p-8 text-center">
            <Froggy mood="sleepy" size={72} />
            <p className="font-display text-sm font-bold text-ink-soft">No orders recorded yet.</p>
          </div>
        ) : filteredOrders.length === 0 ? (
          <div className="flex flex-col items-center gap-2 p-8 text-center rounded-2xl border-2 border-dashed border-cardline bg-surface-soft">
            <Froggy mood="thinking" size={64} />
            <h3 className="font-display text-base font-extrabold text-ink">No matching orders</h3>
            <p className="font-display text-xs font-bold text-ink-soft max-w-sm">
              No orders matched your active date range, status, or search query.
            </p>
            <Button tone="ghost" onClick={resetFilters} className="mt-2 text-xs">
              Clear all filters
            </Button>
          </div>
        ) : (
          <>
          <section className="space-y-3 md:hidden" aria-label="Orders">
            {filteredOrders.map((order) => {
              const manifest = manifests.find((m) => m.order_id === order.id);
              const latest = latestByOrder.get(order.id);
              const latestStyle = latest ? OUTCOME_STYLE[latest.outcome] : null;
              const trackable = Boolean(manifest || latest || alertedIds.has(order.id));
              const timelineProps = { order, manifest, version: timelineVersion, busyKey: alertBusy, onSend: handleSendAlert };
              const archiveDisabled =
                deletingId === order.id ||
                order.order_status === "booked" ||
                (order.order_status === "delivered" && !order.remitted_at);
              return (
                <article key={order.id} className="rounded-2xl border-2 border-cardline bg-surface p-4 shadow-[0_3px_0_var(--color-cardline)]">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h3 className="truncate font-display text-lg font-extrabold text-ink">{order.customer_name}</h3>
                      {salesAccountById.get(order.sales_account_id) && (
                        <span className="mt-1 inline-flex rounded-full bg-grape-tint px-2 py-0.5 font-display text-[10px] font-extrabold text-grape-dark">
                          {salesAccountById.get(order.sales_account_id)?.name}
                        </span>
                      )}
                      {!order.remitted_at && salesAccounts.length > 1 && (
                        <select
                          aria-label={`Seller for ${order.customer_name}`}
                          className="mt-1 block max-w-full rounded-lg border border-cardline bg-white px-2 py-1 font-display text-xs font-bold text-ink"
                          value={order.sales_account_id}
                          disabled={sellerSavingId === order.id}
                          onChange={(event) => void handleSalesAccountChange(order.id, event.target.value)}
                        >
                          {salesAccounts.map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}
                        </select>
                      )}
                      <p className="mt-0.5 truncate text-sm font-bold text-ink-soft">
                        {order.order_no ?? order.phone_number} · {order.district || order.city || "Location not set"}
                      </p>
                    </div>
                    <div className="shrink-0 text-right">
                      <p className="font-display text-lg font-extrabold text-ink">
                        Rs.{" "}
                        {Number(
                          isPrepaid(order) ? orderValue(order) : order.total_cod
                        ).toLocaleString("en-LK")}
                      </p>
                      {isPrepaid(order) && (
                        <p className="text-[11px] font-extrabold text-ink-soft">
                          {PAYMENT_METHOD_META[paymentMethodOf(order)].emoji}{" "}
                          {PAYMENT_METHOD_META[paymentMethodOf(order)].short}
                        </p>
                      )}
                      <p className="text-xs font-bold text-ink-soft">
                        {new Date(order.created_at).toLocaleDateString("en-LK", { day: "numeric", month: "short" })}
                      </p>
                    </div>
                  </div>

                  {owesRefund(order) && (
                    <p className="mt-3 rounded-xl bg-flame-tint px-3 py-2 font-display text-xs font-extrabold text-flame-dark">
                      💸 Refund owed — paid by bank transfer, parcel returned. Rs.{" "}
                      {orderValue(order).toLocaleString("en-LK")} is still yours to send back.
                    </p>
                  )}

                  <div className="mt-3 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 rounded-xl bg-cream/55 p-3">
                    <div className="min-w-0">
                      <p className="text-xs font-extrabold uppercase tracking-wide text-ink-soft">Courier</p>
                      {manifest ? (
                        <>
                          <p className="truncate font-mono text-sm font-bold text-ink">{manifest.tracking_id}</p>
                          <p className="truncate text-sm font-bold text-ink-soft">
                            {latestStyle ? `${latestStyle.emoji} ${latest?.checkpoint}` : "Booked with courier"}
                          </p>
                          {manifest.courier_branch && <BranchChip branch={manifest.courier_branch} />}
                        </>
                      ) : (
                        <p className="text-sm font-bold text-ink-soft">Not booked yet</p>
                      )}
                    </div>
                    <label className="grid gap-1 text-xs font-extrabold uppercase tracking-wide text-ink-soft">
                      Status
                      <select
                        aria-label={`Status for ${order.customer_name}`}
                        className={`min-h-11 max-w-[8.5rem] rounded-xl border-0 px-3 py-2 font-display text-sm font-extrabold outline-none focus:ring-2 focus:ring-frog ${STATUS_STYLE[order.order_status]}`}
                        value={order.order_status}
                        onChange={(event) => handleStatusChange(order.id, event.target.value as OrderStatus)}
                      >
                        <option value="pending">Pending</option>
                        <option value="booked">Booked</option>
                        <option value="delivered">Delivered</option>
                        <option value="returned">Returned</option>
                        {order.order_status === "cancelled" && <option value="cancelled" disabled>Cancelled</option>}
                      </select>
                    </label>
                  </div>

                  {dupIds.has(order.id) && (
                    <p className="mt-3 rounded-xl bg-flame-tint px-3 py-2 text-sm font-bold text-flame-dark">⚠️ Possible duplicate order</p>
                  )}
                  {order.order_status === "cancelled" && (
                    <p className="mt-3 rounded-xl bg-[#ece8e1] px-3 py-2 text-sm font-bold text-ink-soft">
                      🚫 Cancelled{order.cancelled_at ? ` ${fmtDateTime(order.cancelled_at)}` : ""}
                      {order.cancel_reason ? ` — ${order.cancel_reason}` : ""}
                    </p>
                  )}
                  {order.order_status === "delivered" && (
                    <p className="mt-2 text-sm font-bold text-ink-soft">{order.remitted_at ? "💵 Courier payout recorded" : "⏳ Awaiting courier payout"}</p>
                  )}

                  <div className="mt-3">
                    {order.order_status === "pending" ? (
                      <Button tone="frog" onClick={() => handleBook(order.id)} disabled={bookingId === order.id} className="min-h-11 w-full">
                        {bookingId === order.id ? "Booking…" : "🚀 Book with courier"}
                      </Button>
                    ) : order.order_status === "returned" ? (
                      <Button tone="gold" onClick={() => handleRedeliverOffer(order)} className="min-h-11 w-full">
                        {redeliverSentId === order.id ? "Offer sent ✓" : "💬 Send redelivery offer"}
                      </Button>
                    ) : trackable ? (
                      <details className="group" onToggle={(e) => setTimelineOpen(`${order.id}:main`, e.currentTarget.open)}>
                        <summary className="btn3d flex min-h-11 cursor-pointer list-none items-center justify-center border-sky-dark bg-sky px-4 py-2 font-display text-sm font-extrabold text-white">
                          🧭 View delivery timeline <span className="ml-2 group-open:rotate-180" aria-hidden="true">▾</span>
                        </summary>
                        <div className="mt-3 rounded-xl border-2 border-cardline bg-cream/35 p-3">
                          {openTimelines.has(`${order.id}:main`) && <LazyTimeline {...timelineProps} />}
                        </div>
                      </details>
                    ) : (
                      <Button tone="ghost" onClick={() => handleCopy(order)} className="min-h-11 w-full">
                        {copiedId === order.id ? "Copied ✓" : "Copy confirmation"}
                      </Button>
                    )}
                  </div>

                  <details className="group mt-3 border-t-2 border-cardline/60 pt-2">
                    <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between font-display text-sm font-extrabold text-ink">
                      More order actions <span className="text-ink-soft group-open:rotate-180" aria-hidden="true">▾</span>
                    </summary>
                    <div className="grid gap-2 pt-2">
                      {order.order_status === "returned" && (
                        <Button tone="sky" onClick={() => handleRebook(order)} disabled={rebookingId === order.id} className="min-h-11 w-full">
                          {rebookingId === order.id ? "Cloning…" : "🔁 Re-book order"}
                        </Button>
                      )}
                      {trackable && (
                        <details className="group/timeline rounded-xl border-2 border-cardline bg-cream/35" onToggle={(e) => setTimelineOpen(`${order.id}:more`, e.currentTarget.open)}>
                          <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between px-3 font-display text-sm font-extrabold text-ink">
                            Tracking &amp; customer alerts <span className="group-open/timeline:rotate-180" aria-hidden="true">▾</span>
                          </summary>
                          <div className="border-t border-cardline p-3">
                            {openTimelines.has(`${order.id}:more`) && <LazyTimeline {...timelineProps} />}
                          </div>
                        </details>
                      )}
                      {manifest?.pdf_label_url && (
                        <a href={manifest.pdf_label_url} target="_blank" rel="noreferrer" className="flex min-h-11 items-center justify-center rounded-xl border-2 border-cardline bg-surface px-3 font-display text-sm font-extrabold text-sky-dark">
                          Download courier label
                        </a>
                      )}
                      {(order.order_status === "pending" || order.order_status === "booked") && (
                        <Button tone="ghost" onClick={() => setCancelTarget(order)} className="min-h-11 w-full !text-flame-dark">
                          🚫 Cancel order
                        </Button>
                      )}
                      {order.order_status === "cancelled" && (
                        <Button tone="ghost" onClick={() => void handleUndoCancel(order)} className="min-h-11 w-full">
                          ↩ Undo cancel
                        </Button>
                      )}
                      <Button tone="ghost" onClick={() => handleCopy(order)} className="min-h-11 w-full">
                        {copiedId === order.id ? "Copied ✓" : "Copy confirmation"}
                      </Button>
                      <button
                        onClick={() => handleDelete(order)}
                        disabled={archiveDisabled}
                        className="min-h-11 rounded-xl px-3 font-display text-sm font-bold text-flame-dark transition hover:bg-flame-tint disabled:text-ink-soft disabled:opacity-60"
                      >
                        {deletingId === order.id ? "Archiving…" : archiveDisabled ? "Archive unavailable for this status" : "🗄 Archive order"}
                      </button>
                    </div>
                  </details>
                </article>
              );
            })}
          </section>
          <div className="hidden overflow-x-auto rounded-xl border border-cardline/60 md:block" role="region" aria-label="Orders table" tabIndex={0}>
            <table className="w-full min-w-[760px] text-left text-sm">
              <thead>
                <tr className="border-b-2 border-cardline font-display text-xs font-extrabold uppercase tracking-wide text-ink-soft">
                  <th className="py-2 pr-3">Customer</th>
                  <th className="py-2 pr-3">District</th>
                  <th className="py-2 pr-3">COD</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2 pr-3">Tracking</th>
                  <th className="py-2">Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredOrders.map((order) => {
                  const manifest = manifests.find((m) => m.order_id === order.id);
                  const latest = latestByOrder.get(order.id);
                  const latestStyle = latest ? OUTCOME_STYLE[latest.outcome] : null;
                  const expanded = expandedId === order.id;
                  // Expandable when there's a timeline OR any customer alert to
                  // review/resend, so alert history is never stranded.
                  const trackable = Boolean(manifest || latest || alertedIds.has(order.id));
                  return (
                    <Fragment key={order.id}>
                      <tr className="border-b border-cardline/60 align-top">
                        <td className="py-2.5 pr-3">
                          <div className="font-display font-bold text-ink">
                            {order.customer_name}
                          </div>
                          <div className="text-xs font-semibold text-ink-soft">
                            {[order.phone_number, order.phone_2].filter(Boolean).join(" / ")}
                          </div>
                          {order.order_no && (
                            <div className="mt-0.5 font-mono text-[11px] font-bold text-ink-soft">
                              {order.order_no}
                            </div>
                          )}
                          {salesAccountById.get(order.sales_account_id) && (
                            <div className="mt-1 inline-block rounded-full bg-grape-tint px-2 py-0.5 font-display text-[10px] font-extrabold text-grape-dark">
                              {salesAccountById.get(order.sales_account_id)?.name}
                            </div>
                          )}
                          {!order.remitted_at && salesAccounts.length > 1 && (
                            <select
                              aria-label={`Seller for ${order.customer_name}`}
                              className="mt-1 block rounded-lg border border-cardline bg-white px-2 py-1 font-display text-[10px] font-bold text-ink"
                              value={order.sales_account_id}
                              disabled={sellerSavingId === order.id}
                              onChange={(event) => void handleSalesAccountChange(order.id, event.target.value)}
                            >
                              {salesAccounts.map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}
                            </select>
                          )}
                          {dupIds.has(order.id) && (
                            <div
                              className="mt-1 inline-block rounded-full bg-flame-tint px-2 py-0.5 font-display text-[10px] font-extrabold text-flame-dark"
                              title="Another live order from this customer was raised within 72h — check it isn't the same parcel."
                            >
                              ⚠️ Possible duplicate
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 pr-3 font-semibold text-ink">{order.district}</td>
                        <td className="py-2.5 pr-3 font-display font-bold text-ink">
                          Rs. {isPrepaid(order) ? orderValue(order) : order.total_cod}
                          {isPrepaid(order) && (
                            <div className="mt-0.5 font-display text-[10px] font-extrabold text-ink-soft">
                              {PAYMENT_METHOD_META[paymentMethodOf(order)].emoji}{" "}
                              {paymentMethodOf(order) === "bank_transfer"
                                ? "paid by transfer"
                                : "replacement — no revenue"}
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 pr-3">
                          <select
                            className={
                              "rounded-full border-0 px-2 py-1 font-display text-xs font-extrabold outline-none " +
                              STATUS_STYLE[order.order_status]
                            }
                            value={order.order_status}
                            onChange={(e) =>
                              handleStatusChange(order.id, e.target.value as OrderStatus)
                            }
                          >
                            <option value="pending">pending</option>
                            <option value="booked">booked</option>
                            <option value="delivered">delivered</option>
                            <option value="returned">returned</option>
                            {order.order_status === "cancelled" && (
                              <option value="cancelled" disabled>cancelled</option>
                            )}
                          </select>
                          {order.order_status === "cancelled" && (
                            <div
                              className="mt-0.5 max-w-[10rem] font-display text-[10px] font-extrabold text-ink-soft"
                              title={order.cancelled_at ? `Cancelled ${fmtDateTime(order.cancelled_at)}` : undefined}
                            >
                              🚫 {order.cancel_reason || "cancelled"}
                            </div>
                          )}
                          {order.order_status === "delivered" && (
                            <div className="mt-0.5 font-display text-[10px] font-extrabold text-ink-soft">
                              {order.remitted_at ? "💵 paid out" : "⏳ awaiting payout"}
                            </div>
                          )}
                          {owesRefund(order) && (
                            <div
                              className="mt-1 inline-block rounded-full bg-flame-tint px-2 py-0.5 font-display text-[10px] font-extrabold text-flame-dark"
                              title="This customer paid by bank transfer and the parcel came back — you are holding their money."
                            >
                              💸 Refund owed
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 pr-3">
                          {manifest ? (
                            <>
                              <div className="font-mono text-xs font-bold text-ink">
                                {manifest.tracking_id}
                              </div>
                              {latestStyle && (
                                <div className="mt-0.5 font-display text-xs font-bold text-ink-soft">
                                  {latestStyle.emoji} {latest?.checkpoint}
                                </div>
                              )}
                              {manifest.courier_branch && (
                                <BranchChip branch={manifest.courier_branch} compact />
                              )}
                              {manifest.pdf_label_url && (
                                <a
                                  href={manifest.pdf_label_url}
                                  target="_blank"
                                  className="text-xs font-bold text-sky-dark underline"
                                >
                                  Label PDF
                                </a>
                              )}
                            </>
                          ) : (
                            <span className="text-ink-soft">—</span>
                          )}
                        </td>
                        <td className="py-2.5">
                          <div className="flex flex-wrap gap-2">
                            {order.order_status === "pending" && (
                              <Button
                                tone="frog"
                                onClick={() => handleBook(order.id)}
                                disabled={bookingId === order.id}
                                className="!px-3 !py-1.5 !text-xs"
                              >
                                {bookingId === order.id ? "Booking…" : "🚀 Book"}
                              </Button>
                            )}
                            {order.order_status === "returned" && (
                              <>
                                <Button
                                  tone="gold"
                                  onClick={() => handleRedeliverOffer(order)}
                                  className="!px-3 !py-1.5 !text-xs"
                                >
                                  {redeliverSentId === order.id ? "Sent ✓" : "💬 Redeliver offer"}
                                </Button>
                                <Button
                                  tone="sky"
                                  onClick={() => handleRebook(order)}
                                  disabled={rebookingId === order.id}
                                  className="!px-3 !py-1.5 !text-xs"
                                >
                                  {rebookingId === order.id ? "Cloning…" : "🔁 Re-book"}
                                </Button>
                              </>
                            )}
                            {trackable && (
                              <Button
                                tone="ghost"
                                onClick={() => setExpandedId(expanded ? null : order.id)}
                                className="!px-3 !py-1.5 !text-xs"
                              >
                                {expanded ? "Hide timeline ▲" : "🧭 Timeline ▾"}
                              </Button>
                            )}
                            <Button
                              tone="ghost"
                              onClick={() => handleCopy(order)}
                              className="!px-3 !py-1.5 !text-xs"
                            >
                              {copiedId === order.id ? "Copied ✓" : "Copy confirm"}
                            </Button>
                            {(order.order_status === "pending" || order.order_status === "booked") && (
                              <button
                                onClick={() => setCancelTarget(order)}
                                title="Customer called it off before the parcel left — puts stock back"
                                className="rounded-xl px-3 py-1.5 font-display text-xs font-bold text-flame-dark transition hover:bg-flame-tint"
                              >
                                🚫 Cancel
                              </button>
                            )}
                            {order.order_status === "cancelled" && (
                              <button
                                onClick={() => void handleUndoCancel(order)}
                                className="rounded-xl px-3 py-1.5 font-display text-xs font-bold text-ink-soft transition hover:bg-pond"
                              >
                                ↩ Undo cancel
                              </button>
                            )}
                            <button
                              onClick={() => handleDelete(order)}
                              disabled={
                                deletingId === order.id ||
                                order.order_status === "booked" ||
                                (order.order_status === "delivered" && !order.remitted_at)
                              }
                              title={
                                order.order_status === "booked"
                                  ? "Wait until the courier delivers or returns this order"
                                  : order.order_status === "delivered" && !order.remitted_at
                                    ? "Record the COD payout before archiving"
                                    : "Archive order"
                              }
                              className="rounded-xl px-3 py-1.5 font-display text-xs font-bold text-ink-soft transition hover:bg-flame-tint hover:text-[#c04545] disabled:opacity-50"
                            >
                              {deletingId === order.id ? "Archiving…" : "🗄 Archive"}
                            </button>
                          </div>
                        </td>
                      </tr>
                      {expanded && (
                        <tr className="border-b border-cardline/60 bg-cream/40">
                          <td colSpan={6} className="px-4 py-4">
                            <LazyTimeline
                              order={order}
                              manifest={manifest}
                              version={timelineVersion}
                              busyKey={alertBusy}
                              onSend={handleSendAlert}
                            />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
          {totalOrders > orders.length && (
            <div className="mt-4 flex flex-col items-center gap-2 text-center">
              <p className="text-sm font-bold text-ink-soft">
                Showing the newest {orders.length} of {totalOrders} orders. Every pending, in-flight and
                unpaid order is always loaded.
              </p>
              <Button tone="ghost" onClick={() => void loadOlderOrders()} disabled={loadingMore}>
                {loadingMore ? "Loading…" : `Load ${Math.min(PAGE_SIZE, totalOrders - orders.length)} older orders`}
              </Button>
            </div>
          )}
          </>
        )}
      </Card>
      {cancelTarget && (
        <CancelOrderDialog
          order={cancelTarget}
          trackingId={manifests.find((m) => m.order_id === cancelTarget.id)?.tracking_id}
          courierName={manifests.find((m) => m.order_id === cancelTarget.id)?.courier_name}
          defaultReason={dupIds.has(cancelTarget.id) ? "Duplicate order" : undefined}
          onClose={() => setCancelTarget(null)}
          onCancelled={() => {
            setCancelTarget(null);
            void refresh();
          }}
        />
      )}
    </main>
  );
}

type DeliveryAction = "confirmed" | "no_answer" | "date_change" | "reopen" | "resolve";

const DELIVERY_STATUS_LABEL: Record<DeliveryAttempt["status"], string> = {
  out_for_delivery: "Out for delivery",
  rescheduled: "Rescheduled",
  branch_rescheduled: "Rescheduled · at branch",
  failed_to_deliver: "Failed delivery",
  branch_failed: "Failed · at branch",
  delivered: "Delivered",
  returned_to_ho: "Returned to HO",
  cancelled: "Cancelled by courier",
};

const CALL_STATUS_LABEL: Record<DeliveryAttempt["call_status"], string> = {
  pending: "Call still open",
  called_confirmed: "Customer confirmed",
  called_no_answer: "No answer",
  date_change_requested: "Needs new date",
  resolved: "Resolved",
};

function colomboToday(): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Colombo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? "";
  return `${value("year")}-${value("month")}-${value("day")}`;
}

function deliveryDateState(date: string | null): {
  label: string;
  className: string;
} {
  if (!date) {
    return {
      label: "Date needed",
      className: "border-flame/40 bg-flame-tint text-flame-dark",
    };
  }
  const today = colomboToday();
  if (date < today) {
    return {
      label: `${date} · overdue`,
      className: "border-flame bg-flame text-white",
    };
  }
  if (date === today) {
    return {
      label: `${date} · today`,
      className: "border-gold-dark bg-gold text-ink",
    };
  }
  return {
    label: date,
    className: "border-frog/40 bg-pond text-frog-dark",
  };
}

function whatsappHref(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  return `https://wa.me/${digits.startsWith("0") ? `94${digits.slice(1)}` : digits}`;
}

function notificationBadge(
  recipient: "Customer" | "Owner",
  status: DeliveryAttempt["customer_notification_status"]
) {
  const appearance =
    status === "sent"
      ? "bg-pond text-frog-dark"
      : status === "failed"
        ? "bg-flame-tint text-flame-dark"
        : status === "processing"
          ? "bg-sky-tint text-sky-dark"
          : "bg-gold/20 text-gold-dark";
  const word =
    status === "sent"
      ? "sent"
      : status === "failed"
        ? "failed"
        : status === "processing"
          ? "sending"
          : status === "skipped"
            ? "skipped"
            : status === "pending"
              ? "queued"
              : "not queued";
  return (
    <span
      className={`rounded-lg px-2 py-1 font-display text-[10px] font-extrabold ${appearance}`}
      title={`${recipient} WhatsApp notification status`}
    >
      {recipient === "Customer" ? "💬" : "🔔"} {recipient} {word}
    </span>
  );
}

const NOTIFICATION_TYPE_LABEL: Record<string, string> = {
  customer_out_for_delivery: "Customer · out for delivery",
  customer_rescheduled: "Customer · reschedule notice",
  customer_delivered: "Customer · delivered thanks",
  customer_returned: "Customer · return apology",
  owner_reschedule_alert: "You · reschedule alert",
  owner_delivery_failed: "You · failed delivery",
  owner_call_reminder: "You · call reminder (retired, now in the digest)",
  owner_morning_reminder: "You · delivery-day reminder (retired, now in the digest)",
  owner_morning_digest: "You · morning digest",
  owner_evening_digest: "You · evening digest",
  owner_terminal_return: "You · parcel returned",
  owner_courier_cancelled: "You · courier cancelled booking",
  tracking: "Tracking update",
};

// Every WhatsApp this order caused. Two identical bubbles in a customer's chat
// look the same whether they came from one bug or two events — this names the
// job behind each one, so a duplicate is diagnosable instead of just annoying.
function MessageAudit({ orderId }: { orderId: string }) {
  const [jobs, setJobs] = useState<TrackingNotificationJob[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch(`/api/orders/${orderId}/notifications`);
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not load the message history");
      setJobs(data.notifications ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load the message history");
    } finally {
      setLoading(false);
    }
  }, [orderId]);

  const duplicates = useMemo(() => {
    if (!jobs) return 0;
    const seen = new Map<string, number>();
    for (const job of jobs) {
      if (job.recipient !== "customer" || job.status !== "sent") continue;
      const key = job.notification_type ?? "tracking";
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
    return [...seen.values()].reduce((total, count) => total + Math.max(count - 1, 0), 0);
  }, [jobs]);

  return (
    <details
      className="group mt-3 rounded-xl border-2 border-cardline/60 bg-cream/30"
      onToggle={(event) => {
        if ((event.currentTarget as HTMLDetailsElement).open && !jobs && !loading) load();
      }}
    >
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 font-display text-sm font-extrabold text-ink outline-none hover:bg-cream/60 focus-visible:bg-cream/60 sm:min-h-0 sm:text-[11px]">
        <span>
          💬 Messages sent for this order
          {duplicates > 0 && (
            <span className="ml-2 rounded-lg bg-flame-tint px-2 py-0.5 text-[10px] text-flame-dark">
              {duplicates} repeat{duplicates === 1 ? "" : "s"} to customer
            </span>
          )}
        </span>
        <span className="text-ink-soft group-open:rotate-180" aria-hidden="true">▾</span>
      </summary>
      <div className="border-t border-cardline/60 px-3 py-2">
        {loading && (
          <p className="font-display text-[11px] font-bold text-ink-soft">Loading…</p>
        )}
        {error && (
          <p role="alert" className="font-display text-[11px] font-extrabold text-flame-dark">
            ⚠ {error}
          </p>
        )}
        {jobs?.length === 0 && !loading && (
          <p className="font-display text-[11px] font-bold text-ink-soft">
            No WhatsApp messages have been queued for this order.
          </p>
        )}
        <ul className="space-y-1.5">
          {jobs?.map((job) => (
            <li key={job.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span className="font-display text-[11px] font-extrabold text-ink">
                {NOTIFICATION_TYPE_LABEL[job.notification_type ?? "tracking"] ??
                  job.notification_type}
              </span>
              <span
                className={`rounded px-1.5 py-0.5 font-display text-[10px] font-extrabold ${
                  job.status === "sent"
                    ? "bg-pond text-frog-dark"
                    : job.status === "failed"
                      ? "bg-flame-tint text-flame-dark"
                      : job.status === "skipped"
                        ? "bg-surface-soft text-ink-soft"
                        : "bg-gold/20 text-gold-dark"
                }`}
              >
                {job.status}
              </span>
              <span className="font-mono text-[10px] font-bold text-ink-soft">
                {fmtDateTime(job.sent_at ?? job.created_at)}
              </span>
              {job.last_error && (
                <span className="w-full font-display text-[10px] font-semibold text-flame-dark">
                  {job.last_error}
                </span>
              )}
              <span className="w-full truncate font-mono text-[9px] text-ink-soft/70">
                {job.dedupe_key}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </details>
  );
}

function AttemptRiskRail({ attempt }: { attempt: number }) {
  const current = Math.min(Math.max(attempt, 1), 3);
  const tone =
    current >= 3
      ? "text-flame-dark"
      : current === 2
        ? "text-gold-dark"
        : "text-frog-dark";
  return (
    <div className="min-w-[112px]" aria-label={`Delivery attempt ${attempt}`}>
      <div className={`mb-1 font-display text-[10px] font-extrabold uppercase tracking-wider ${tone}`}>
        {attempt >= 3 ? `Attempt ${attempt} · final risk` : `Attempt ${attempt}`}
      </div>
      <div className="flex items-center gap-1">
        {[1, 2, 3].map((step) => {
          const reached = step <= current;
          const colour =
            step === 3
              ? "border-flame-dark bg-flame"
              : step === 2
                ? "border-gold-dark bg-gold"
                : "border-frog-dark bg-frog";
          return (
            <Fragment key={step}>
              {step > 1 && (
                <span
                  className={`h-1 flex-1 rounded-full ${
                    reached ? (step === 3 ? "bg-flame" : "bg-gold") : "bg-cardline"
                  }`}
                />
              )}
              <span
                className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border-2 font-mono text-[10px] font-black ${
                  reached ? `${colour} text-white` : "border-cardline bg-surface text-ink-soft"
                }`}
              >
                {step === 3 ? "3+" : step}
              </span>
            </Fragment>
          );
        })}
      </div>
    </div>
  );
}

function DeliveryRescuePanel({
  attempts,
  orders,
  loading,
  loadError,
  onUpdated,
}: {
  attempts: DeliveryAttempt[];
  orders: Order[];
  loading: boolean;
  loadError: string | null;
  onUpdated: () => Promise<void>;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Record<string, { tone: "ok" | "error"; text: string }>>(
    {}
  );
  const [dateDrafts, setDateDrafts] = useState<Record<string, string>>({});
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const [showCalls, setShowCalls] = useState(false);
  const [visibleCalls, setVisibleCalls] = useState(5);

  const orderById = useMemo(() => new Map(orders.map((order) => [order.id, order])), [orders]);
  const sorted = useMemo(
    () => [...attempts].sort((a, b) => b.last_event_at.localeCompare(a.last_event_at)),
    [attempts]
  );
  const latestAttemptByOrder = new Map<string, number>();
  for (const attempt of sorted) {
    latestAttemptByOrder.set(
      attempt.order_id,
      Math.max(latestAttemptByOrder.get(attempt.order_id) ?? 0, attempt.attempt_no)
    );
  }
  const active = sorted.filter(
    (attempt) => {
      const order = orderById.get(attempt.order_id);
      if (!order) return false;
      return (
        order.order_status !== "delivered" &&
        order.order_status !== "returned" &&
        order.order_status !== "cancelled" &&
        attempt.attempt_no === latestAttemptByOrder.get(attempt.order_id) &&
        attempt.call_status !== "resolved" &&
        attempt.call_status !== "called_confirmed" &&
        attempt.status !== "delivered" &&
        attempt.status !== "returned_to_ho" &&
        attempt.status !== "cancelled" &&
        !(attempt.status === "out_for_delivery" && attempt.attempt_no === 1)
      );
    }
  );
  const activeIds = new Set(active.map((attempt) => attempt.id));
  const history = sorted.filter((attempt) => !activeIds.has(attempt.id)).slice(0, 20);

  async function patchAttempt(
    attempt: DeliveryAttempt,
    payload: {
      action?: DeliveryAction;
      next_delivery_date?: string | null;
      notes?: string;
    },
    success: string
  ) {
    setBusyId(attempt.id);
    setFeedback((current) => {
      const next = { ...current };
      delete next[attempt.id];
      return next;
    });
    try {
      const response = await fetch(`/api/orders/${attempt.order_id}/delivery`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ attempt_id: attempt.id, ...payload }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Update failed");
      setFeedback((current) => ({
        ...current,
        [attempt.id]: { tone: "ok", text: success },
      }));
      await onUpdated();
    } catch (err) {
      setFeedback((current) => ({
        ...current,
        [attempt.id]: {
          tone: "error",
          text: err instanceof Error ? err.message : "Could not save this update",
        },
      }));
    } finally {
      setBusyId(null);
    }
  }

  if (loading) {
    return (
      <Card className="overflow-hidden p-0">
        <div className="border-b-2 border-cardline bg-pond/40 px-5 py-4">
          <div className="h-5 w-44 animate-pulse rounded-lg bg-frog/20" />
          <div className="mt-2 h-3 w-72 max-w-full animate-pulse rounded bg-frog/10" />
        </div>
        <div className="space-y-3 p-4" aria-label="Loading delivery rescue">
          {[0, 1].map((item) => (
            <div key={item} className="h-28 animate-pulse rounded-2xl bg-cream/80" />
          ))}
        </div>
      </Card>
    );
  }

  if (loadError) {
    return (
      <Card className="!border-flame bg-flame-tint/30 p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-base font-extrabold text-flame-dark">
              ⚠ Delivery rescue could not load
            </h2>
            <p role="alert" className="mt-1 font-display text-xs font-bold text-ink-soft">
              {loadError}
            </p>
          </div>
          <Button tone="ghost" onClick={onUpdated} className="!px-3 !py-1.5 !text-xs">
            Try again
          </Button>
        </div>
      </Card>
    );
  }

  return (
    <section aria-labelledby="delivery-rescue-title">
      <Card className={`overflow-hidden p-0 ${active.length ? "!border-flame/50" : ""}`}>
        <header
          className={`flex flex-wrap items-start justify-between gap-3 border-b-2 border-cardline px-4 py-4 sm:px-5 ${
            active.length ? "bg-gold/15" : "bg-pond/35"
          }`}
        >
          <div>
            <div className="flex items-center gap-2">
              <span
                className={`flex h-9 w-9 items-center justify-center rounded-xl border-2 font-display text-lg ${
                  active.length
                    ? "border-flame-dark bg-flame text-white"
                    : "border-frog-dark bg-frog text-white"
                }`}
                aria-hidden="true"
              >
                {active.length ? "☎" : "✓"}
              </span>
              <div>
                <h2
                  id="delivery-rescue-title"
                  className="font-display text-lg font-extrabold text-ink"
                >
                  Delivery rescue
                </h2>
                <p className="font-display text-xs font-bold text-ink-soft">
                  Call, confirm and protect parcels before the next attempt
                </p>
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <span
              className={`rounded-xl border-2 px-3 py-1 font-display text-xs font-extrabold ${
                active.length
                  ? "border-flame/40 bg-flame-tint text-flame-dark"
                  : "border-frog/40 bg-pond text-frog-dark"
              }`}
            >
              {active.length ? `${active.length} call${active.length === 1 ? "" : "s"} open` : "All caught up"}
            </span>
            {active.length > 0 && (
              <Button
                tone="ghost"
                onClick={() => setShowCalls((current) => !current)}
                aria-expanded={showCalls}
                className="min-h-11 !px-3 !text-xs sm:min-h-0 sm:!py-1.5"
              >
                {showCalls ? "Hide calls" : "Show calls"}
              </Button>
            )}
          </div>
        </header>

        {active.length === 0 ? (
          <div className="flex items-center gap-3 px-4 py-5 sm:px-5">
            <Froggy mood="happy" size={48} />
            <div>
              <p className="font-display text-sm font-extrabold text-ink">
                No parcels need rescuing right now.
              </p>
              <p className="font-display text-xs font-bold text-ink-soft">
                New reschedules and failed attempts will appear here automatically.
              </p>
            </div>
          </div>
        ) : showCalls ? (
          <div id="delivery-rescue-calls" className="space-y-3 p-3 sm:p-4">
            {active.slice(0, visibleCalls).map((attempt) => {
              const order = orderById.get(attempt.order_id);
              if (!order) return null;
              const date = dateDrafts[attempt.id] ?? attempt.next_delivery_date ?? "";
              const notes = noteDrafts[attempt.id] ?? attempt.call_notes ?? "";
              const dateState = deliveryDateState(attempt.next_delivery_date);
              const isBusy = busyId === attempt.id;
              const riskClass =
                attempt.attempt_no >= 3
                  ? "!border-flame bg-flame-tint/35"
                  : attempt.attempt_no === 2
                    ? "!border-gold-dark bg-gold/10"
                    : "bg-surface";
              return (
                <article
                  key={attempt.id}
                  className={`relative overflow-hidden rounded-2xl border-2 p-3 shadow-[0_3px_0_rgba(71,55,34,0.10)] sm:p-4 ${riskClass}`}
                >
                  <div
                    className={`absolute inset-y-0 left-0 w-1.5 ${
                      attempt.attempt_no >= 3
                        ? "bg-flame"
                        : attempt.attempt_no === 2
                          ? "bg-gold"
                          : "bg-frog"
                    }`}
                  />
                  <div className="pl-1.5">
                    <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-start">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="font-display text-base font-extrabold text-ink">
                            {order.order_no ?? attempt.tracking_id} · {order.customer_name}
                          </h3>
                          <span className="rounded-lg bg-surface-soft px-2 py-1 font-display text-[10px] font-extrabold text-ink">
                            {DELIVERY_STATUS_LABEL[attempt.status]}
                          </span>
                        </div>
                        <p className="mt-1 font-display text-xs font-bold text-ink-soft">
                          {attempt.reason || "Courier did not provide a reason"}
                        </p>
                        <p className="mt-0.5 font-mono text-[10px] font-bold text-ink-soft">
                          {attempt.tracking_id} · updated {fmtDateTime(attempt.last_event_at)}
                        </p>
                      </div>
                      <AttemptRiskRail attempt={attempt.attempt_no} />
                    </div>

                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      <span
                        className={`rounded-lg border-2 px-2 py-1 font-display text-[10px] font-extrabold ${dateState.className}`}
                      >
                        📅 {dateState.label}
                      </span>
                      {notificationBadge("Customer", attempt.customer_notification_status)}
                      {notificationBadge("Owner", attempt.owner_notification_status)}
                      <span className="rounded-lg bg-cream px-2 py-1 font-display text-[10px] font-extrabold text-ink-soft">
                        {CALL_STATUS_LABEL[attempt.call_status]}
                      </span>
                    </div>

                    {attempt.customer_replied_at && (
                      <p className="mt-2 rounded-xl border-2 border-sky/40 bg-sky-tint px-3 py-2 font-display text-[11px] font-bold text-ink">
                        💬 Customer replied {fmtDateTime(attempt.customer_replied_at)}:{" "}
                        <span className="font-semibold">
                          &ldquo;{attempt.customer_reply}&rdquo;
                        </span>
                      </p>
                    )}

                    <div className="mt-3 grid gap-3 border-t-2 border-cardline/60 pt-3 lg:grid-cols-[auto_1fr]">
                      <div className="grid grid-cols-2 gap-2 sm:flex">
                        <a
                          href={`tel:${order.phone_number}`}
                          className="btn3d flex min-h-11 items-center justify-center border-frog-dark bg-frog px-4 py-2 font-display text-sm font-extrabold text-white focus:outline-none focus:ring-2 focus:ring-frog focus:ring-offset-2 sm:min-w-32"
                        >
                          ☎ Call now
                        </a>
                        <a
                          href={whatsappHref(order.phone_number)}
                          target="_blank"
                          rel="noreferrer"
                          className="btn3d flex min-h-11 items-center justify-center border-sky-dark bg-sky px-3 py-2 font-display text-xs font-extrabold text-white focus:outline-none focus:ring-2 focus:ring-sky focus:ring-offset-2"
                        >
                          💬 WhatsApp
                        </a>
                      </div>
                      <div className="grid gap-2 sm:grid-cols-[minmax(140px,0.55fr)_1fr]">
                        <label className="font-display text-[10px] font-extrabold uppercase tracking-wide text-ink-soft">
                          Next delivery
                          <input
                            type="date"
                            value={date}
                            onChange={(event) =>
                              setDateDrafts((current) => ({
                                ...current,
                                [attempt.id]: event.target.value,
                              }))
                            }
                            className="mt-1 min-h-11 w-full rounded-xl border-2 border-cardline bg-cream/50 px-3 py-2 font-display text-base font-bold text-ink outline-none focus:border-frog sm:min-h-10 sm:text-xs"
                          />
                        </label>
                        <label className="font-display text-[10px] font-extrabold uppercase tracking-wide text-ink-soft">
                          Call note
                          <input
                            value={notes}
                            maxLength={1000}
                            placeholder="e.g. Will answer after 10 AM"
                            onChange={(event) =>
                              setNoteDrafts((current) => ({
                                ...current,
                                [attempt.id]: event.target.value,
                              }))
                            }
                            className="mt-1 min-h-11 w-full rounded-xl border-2 border-cardline bg-cream/50 px-3 py-2 font-display text-base font-bold text-ink outline-none placeholder:text-ink-soft/60 focus:border-frog sm:min-h-10 sm:text-xs"
                          />
                        </label>
                      </div>
                    </div>

                    <div className="mt-3 flex flex-wrap gap-2">
                      <Button
                        tone="frog"
                        disabled={isBusy}
                        onClick={() =>
                          patchAttempt(
                            attempt,
                            { action: "confirmed", next_delivery_date: date || null, notes },
                            "Customer confirmed ✓"
                          )
                        }
                        className="min-h-11 flex-1 !px-3 !text-xs sm:min-h-0 sm:flex-none sm:!py-1.5"
                      >
                        ✓ Confirmed
                      </Button>
                      <Button
                        tone="gold"
                        disabled={isBusy}
                        onClick={() =>
                          patchAttempt(
                            attempt,
                            { action: "no_answer", next_delivery_date: date || null, notes },
                            "No answer recorded"
                          )
                        }
                        className="min-h-11 flex-1 !px-3 !text-xs sm:min-h-0 sm:flex-none sm:!py-1.5"
                      >
                        ☎ No answer
                      </Button>
                      <Button
                        tone="flame"
                        disabled={isBusy}
                        onClick={() =>
                          patchAttempt(
                            attempt,
                            { action: "date_change", notes },
                            "Marked as needing a new date"
                          )
                        }
                        className="min-h-11 flex-1 !px-3 !text-xs sm:min-h-0 sm:flex-none sm:!py-1.5"
                      >
                        📅 Needs new date
                      </Button>
                      <Button
                        tone="ghost"
                        disabled={isBusy}
                        onClick={() =>
                          patchAttempt(
                            attempt,
                            { next_delivery_date: date || null, notes },
                            "Delivery date and reminder saved"
                          )
                        }
                        className="min-h-11 flex-1 !px-3 !text-xs sm:min-h-0 sm:flex-none sm:!py-1.5"
                      >
                        {isBusy ? "Saving…" : "Save date & note"}
                      </Button>
                      <Button
                        tone="ghost"
                        disabled={isBusy}
                        onClick={() =>
                          patchAttempt(attempt, { action: "resolve", notes }, "Moved to history")
                        }
                        className="min-h-11 flex-1 !px-3 !text-xs sm:min-h-0 sm:flex-none sm:!py-1.5"
                      >
                        Close task
                      </Button>
                    </div>
                    {feedback[attempt.id] && (
                      <p
                        role={feedback[attempt.id].tone === "error" ? "alert" : "status"}
                        className={`mt-2 rounded-lg px-2.5 py-1.5 font-display text-xs font-extrabold ${
                          feedback[attempt.id].tone === "error"
                            ? "bg-flame-tint text-flame-dark"
                            : "bg-pond text-frog-dark"
                        }`}
                      >
                        {feedback[attempt.id].tone === "error" ? "⚠ " : ""}
                        {feedback[attempt.id].text}
                      </p>
                    )}
                    <MessageAudit orderId={attempt.order_id} />
                  </div>
                </article>
              );
            })}
            {active.length > visibleCalls && (
              <Button
                tone="ghost"
                onClick={() => setVisibleCalls((count) => count + 5)}
                className="w-full !text-xs"
              >
                Show {Math.min(5, active.length - visibleCalls)} more · {active.length - visibleCalls} remaining
              </Button>
            )}
          </div>
        ) : null}

        {history.length > 0 && (
          <details className="group border-t-2 border-cardline">
            <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 font-display text-sm font-extrabold text-ink outline-none hover:bg-cream/50 focus-visible:bg-cream/50 sm:px-5 sm:text-xs">
              <span>🧭 Recent delivery history · {history.length} attempt{history.length === 1 ? "" : "s"}</span>
              <span className="text-ink-soft group-open:rotate-180" aria-hidden="true">▾</span>
            </summary>
            <div className="divide-y divide-cardline/60 border-t border-cardline/60 bg-cream/25">
              {history.map((attempt) => {
                const order = orderById.get(attempt.order_id);
                if (!order) return null;
                return (
                  <div
                    key={attempt.id}
                    className="grid gap-2 px-4 py-3 sm:grid-cols-[minmax(0,1.2fr)_auto_auto] sm:items-center sm:px-5"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-display text-sm font-extrabold text-ink">
                        {order.order_no ?? attempt.tracking_id} · {order.customer_name}
                      </p>
                      <p className="truncate font-display text-[11px] font-bold text-ink-soft">
                        Attempt {attempt.attempt_no} · {DELIVERY_STATUS_LABEL[attempt.status]} ·{" "}
                        {attempt.reason || "No courier reason"} · {fmtDateTime(attempt.last_event_at)}
                      </p>
                      {attempt.call_notes && (
                        <p className="mt-0.5 truncate font-display text-[11px] font-semibold text-ink-soft">
                          Note: {attempt.call_notes}
                        </p>
                      )}
                    </div>
                    <span className="w-fit rounded-lg bg-surface-soft px-2 py-1 font-display text-[10px] font-extrabold text-ink-soft">
                      {CALL_STATUS_LABEL[attempt.call_status]}
                    </span>
                    <Button
                      tone="ghost"
                      disabled={busyId === attempt.id}
                      onClick={() =>
                        patchAttempt(attempt, { action: "reopen" }, "Restored to active calls")
                      }
                      className="min-h-11 w-full !px-3 !text-xs sm:min-h-0 sm:w-fit sm:!py-1 sm:!text-[10px]"
                    >
                      Reopen
                    </Button>
                  </div>
                );
              })}
            </div>
          </details>
        )}
      </Card>
    </section>
  );
}

function TrackingHealthPanel({ health }: { health: TrackingHealth }) {
  const phoneLink = (phone: string) => {
    const digits = phone.replace(/\D/g, "");
    return `https://wa.me/${digits.startsWith("0") ? `94${digits.slice(1)}` : digits}`;
  };
  const healthy = health.queue_failed === 0 && health.stale_in_flight === 0;
  return (
    <Card className={healthy ? "p-5" : "!border-gold bg-gold/5 p-5"}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-display text-lg font-extrabold text-ink">📡 Tracking health</h2>
          <p className="font-display text-xs font-bold text-ink-soft">
            Webhooks, WhatsApp delivery queue, and parcels needing intervention
          </p>
        </div>
        <span className={`rounded-full px-3 py-1 font-display text-xs font-extrabold ${healthy ? "bg-pond text-frog-dark" : "bg-gold/25 text-gold-dark"}`}>
          {healthy ? "● Healthy" : "● Attention needed"}
        </span>
      </div>
      <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-5">
        <HealthStat label="Last webhook" value={health.last_webhook_at ? timeAgo(health.last_webhook_at) : "Never"} />
        <HealthStat label="Last WhatsApp" value={health.last_notification_at ? timeAgo(health.last_notification_at) : "Never"} />
        <HealthStat label="Queued" value={String(health.queue_pending)} />
        <HealthStat label="Failed" value={String(health.queue_failed)} warn={health.queue_failed > 0} />
        <HealthStat label="Stale 24h+" value={String(health.stale_in_flight)} warn={health.stale_in_flight > 0} />
      </div>
      {health.problems.length > 0 && (
        <div className="mt-4 border-t-2 border-cardline/60 pt-3">
          <h3 className="mb-2 font-display text-xs font-extrabold uppercase tracking-wide text-flame-dark">
            ⚠️ Active delivery problems
          </h3>
          <div className="space-y-2">
            {health.problems.map((problem) => (
              <div key={problem.order_id} className="flex flex-wrap items-center gap-3 rounded-xl bg-white p-3">
                <div className="min-w-0 flex-1">
                  <div className="font-display text-sm font-extrabold text-ink">
                    {problem.order_no ?? problem.tracking_id} · {problem.customer_name}
                  </div>
                  <div className="font-display text-xs font-bold text-ink-soft">
                    {problem.status.replaceAll("_", " ")}
                    {problem.attempt ? ` · attempt ${problem.attempt}` : ""}
                    {` · ${timeAgo(problem.occurred_at)}`}
                  </div>
                  <div className="truncate font-display text-[11px] font-semibold text-ink-soft">{problem.checkpoint}</div>
                </div>
                <span className={`rounded-full px-2 py-1 font-display text-[10px] font-extrabold ${problem.notification_status === "sent" ? "bg-pond text-frog-dark" : problem.notification_status === "failed" ? "bg-flame-tint text-flame-dark" : "bg-gold/20 text-gold-dark"}`}>
                  WhatsApp {problem.notification_status ?? "not queued"}
                </span>
                <a href={phoneLink(problem.phone_number)} target="_blank" rel="noreferrer" className="flex min-h-11 w-full items-center justify-center rounded-xl bg-frog px-3 py-2 font-display text-sm font-extrabold text-white sm:w-auto sm:text-xs">
                  Contact customer
                </a>
              </div>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}

function HealthStat({ label, value, warn = false }: { label: string; value: string; warn?: boolean }) {
  return (
    <div className={`rounded-xl p-3 ${warn ? "bg-flame-tint" : "bg-cream/70"}`}>
      <div className="font-display text-[10px] font-extrabold uppercase tracking-wide text-ink-soft">{label}</div>
      <div className={`mt-1 font-display text-sm font-extrabold ${warn ? "text-flame-dark" : "text-ink"}`}>{value}</div>
    </div>
  );
}

// One order's timeline + alert history, fetched when it is opened (and again
// whenever the page refreshes while it is open).
function LazyTimeline({
  order,
  manifest,
  version,
  busyKey,
  onSend,
}: {
  order: Order;
  manifest?: ShippingManifest;
  version: number;
  busyKey: string | null;
  onSend: (order: Order, kind: AlertKind, alreadySent: boolean) => void;
}) {
  const [data, setData] = useState<{ events: TrackingEvent[]; alerts: CustomerAlert[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    fetch(`/api/orders/${order.id}/timeline`, { signal: ctrl.signal })
      .then(async (res) => {
        const body = await res.json();
        if (!res.ok) throw new Error(body.error || "Timeline could not be loaded");
        setData(body);
        setError(null);
      })
      .catch((err) => {
        if (!ctrl.signal.aborted) setError(err instanceof Error ? err.message : "Timeline could not be loaded");
      });
    return () => ctrl.abort();
  }, [order.id, version]);
  if (error && !data) {
    return <p role="alert" className="text-sm font-bold text-flame-dark">⚠️ {error}</p>;
  }
  if (!data) {
    return <p className="text-sm font-bold text-ink-soft" aria-busy="true">Loading timeline…</p>;
  }
  return (
    <>
      <Timeline events={data.events} manifest={manifest} />
      <AlertsPanel order={order} alerts={data.alerts} busyKey={busyKey} onSend={onSend} />
    </>
  );
}

function Timeline({
  events,
  manifest,
}: {
  events: TrackingEvent[];
  manifest?: ShippingManifest;
}) {
  // Orders booked before this feature have no events — fall back to the
  // manifest's single last checkpoint so there's always something to show.
  const items: TrackingEvent[] =
    events.length > 0
      ? events
      : manifest
        ? [
            {
              id: manifest.id,
              order_id: manifest.order_id,
              checkpoint: manifest.last_checkpoint || "Booked with courier",
              outcome: "booked",
              created_at: manifest.created_at,
            },
          ]
        : [];

  if (items.length === 0) {
    return (
      <p className="font-display text-sm font-bold text-ink-soft">No tracking updates yet.</p>
    );
  }

  return (
    <ol className="relative ml-2 border-l-2 border-cardline">
      {items.map((ev, i) => {
        const style = OUTCOME_STYLE[ev.outcome] ?? OUTCOME_STYLE.in_transit;
        const isLast = i === items.length - 1;
        return (
          <li key={ev.id} className="relative mb-4 pl-5 last:mb-0">
            <span
              className={`absolute -left-[7px] top-1 h-3 w-3 rounded-full ${style.dot} ring-2 ring-white`}
            />
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-display text-sm font-extrabold text-ink">
                {style.emoji} {style.label}
              </span>
              {isLast && (
                <span className="rounded-full bg-pond px-2 py-0.5 font-display text-[10px] font-extrabold text-frog-dark">
                  LATEST
                </span>
              )}
            </div>
            <p className="font-display text-xs font-semibold text-ink-soft">{ev.checkpoint}</p>
            <p className="font-display text-[11px] font-bold text-ink-soft">
              {fmtDateTime(ev.created_at)}
            </p>
          </li>
        );
      })}
    </ol>
  );
}

function timeAgo(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

// Per-order panel showing whether each tracking alert reached the customer, with
// a manual (re)send button. A kind is shown when it fits the current status or
// has any send history, so the operator never sees "send delivered" pre-delivery.
function AlertsPanel({
  order,
  alerts,
  busyKey,
  onSend,
}: {
  order: Order;
  alerts: CustomerAlert[];
  busyKey: string | null;
  onSend: (order: Order, kind: AlertKind, alreadySent: boolean) => void;
}) {
  const kinds = (Object.keys(ALERT_LABELS) as AlertKind[]).filter(
    (k) => ALERT_FOR_STATUS[k] === order.order_status || alerts.some((a) => a.kind === k)
  );
  if (kinds.length === 0) return null;
  return (
    <div className="mt-4 border-t-2 border-cardline/60 pt-3">
      <h4 className="mb-2 font-display text-xs font-extrabold uppercase tracking-wide text-ink-soft">
        Customer alerts
      </h4>
      <div className="space-y-2">
        {kinds.map((kind) => {
          const forKind = alerts
            .filter((a) => a.kind === kind)
            .sort((a, b) => b.created_at.localeCompare(a.created_at));
          const sent = forKind.find((a) => a.status === "sent");
          const latest = forKind[0];
          const busy = busyKey === `${order.id}:${kind}`;
          return (
            <div key={kind} className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="font-display text-sm font-bold text-ink">{ALERT_LABELS[kind]}</div>
                <div className="font-display text-[11px] font-bold">
                  {sent ? (
                    <span className="text-frog-dark">✅ Sent {timeAgo(sent.created_at)}</span>
                  ) : latest?.status === "failed" ? (
                    <span className="text-flame-dark">⚠️ Send failed {timeAgo(latest.created_at)}</span>
                  ) : (
                    <span className="text-ink-soft">⚪ Not sent yet</span>
                  )}
                </div>
              </div>
              <Button
                tone={sent ? "ghost" : "frog"}
                onClick={() => onSend(order, kind, Boolean(sent))}
                disabled={busy}
                className="min-h-11 !px-3 !text-xs sm:min-h-0 sm:!py-1.5"
              >
                {busy
                  ? "Sending…"
                  : sent
                    ? "Resend"
                    : latest?.status === "failed"
                      ? "Retry"
                      : "Send now"}
              </Button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
