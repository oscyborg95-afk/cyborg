"use client";

import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { branchDisplayName } from "@/lib/courier-branches";
import {
  PICKED_INVOICES_KEY,
  matchesOrderSearch,
  pendingUnconfirmed,
  planBulkBooking,
  planPrint,
  pruneSelection,
  readUnconfirmed,
  type BookingRunResult,
  type BulkBookingPlan,
} from "@/lib/order-list";
import { isPrepaid } from "@/lib/payments";
import { isSelfDelivery } from "@/lib/self-delivery";
import { phoneToChatId } from "@/lib/phone";
import { duplicateOrderIds, findDuplicates } from "@/lib/risk";
import { makeTemplates } from "@/lib/templates";
import type {
  AlertKind,
  DeliveryAttempt,
  MessageTemplates,
  Order,
  OrderStatus,
  Product,
  SalesAccount,
  ShippingManifest,
  TrackingEvent,
} from "@/lib/types";
import { ActionMenu, type ActionItem } from "../components/action-menu";
import { CancelOrderDialog } from "../components/cancel-order-dialog";
import { useConfirm } from "../components/confirm-dialog";
import { openDeliveryCalls } from "../components/delivery-desk";
import { Froggy } from "../components/froggy";
import { openGlobalSearch } from "../components/global-search";
import { ManualOrderForm } from "../components/manual-order-form";
import { Button } from "../components/ui";
import { useIsDesktop } from "../components/use-is-desktop";
import {
  BookingWarning,
  BulkBookDialog,
  requestBooking,
  requestSelfDelivery,
  type BookingAnswer,
  type BookingMode,
} from "./booking";
import { ChoiceDialog } from "./choice-dialog";
import {
  FiltersPanel,
  NO_FILTERS,
  StatusTabs,
  activeFilters,
  isDateInRange,
  type ListFilters,
  type StatusFilter,
} from "./filters";
import { ALERT_LABELS, STATUS_LABEL, amountInWords, codParts, orderRef, rs, sumCod, type OrderRow } from "./order-format";
import { OrderCards, OrderTable, SelectAll, type OrderActions } from "./order-list";
import { SelectionBar } from "./selection-bar";
import { settlePrompt, settleSelfDelivery, type SelfOutcome } from "./self-delivery";
import { TimelineDialog } from "./timeline";

// Every order at a glance, and the work on it: book, print, deal with returns.
// The realtime workspace at / creates most orders; "Add order" here covers the
// ones that arrive outside WhatsApp.

// Orders per history page. Open orders always load on top of this.
const PAGE_SIZE = 100;

const errorText = (err: unknown, fallback: string) => (err instanceof Error && err.message ? err.message : fallback);

async function sendJson(url: string, method: string, body?: unknown) {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `The request failed (${res.status}).`);
  return data;
}

type OpenDialog = { kind: "timeline" | "status" | "seller" | "cancel"; orderId: string };

export default function OrdersPage() {
  const router = useRouter();
  const isDesktop = useIsDesktop();
  const { confirm, confirmDialog } = useConfirm();

  const [orders, setOrders] = useState<Order[]>([]);
  const [manifests, setManifests] = useState<ShippingManifest[]>([]);
  // Newest checkpoint per order; full timelines load when an order is opened.
  const [latestEvents, setLatestEvents] = useState<TrackingEvent[]>([]);
  const [alertedIds, setAlertedIds] = useState<Set<string>>(new Set());
  // Bumped on every refresh so an open timeline re-reads its history.
  const [timelineVersion, setTimelineVersion] = useState(0);
  // History is paged: the newest `pageLimit` orders plus every open order.
  const pageLimitRef = useRef(PAGE_SIZE);
  const [totalOrders, setTotalOrders] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [usingSupabase, setUsingSupabase] = useState(true);
  const [products, setProducts] = useState<Product[]>([]);
  const [salesAccounts, setSalesAccounts] = useState<SalesAccount[]>([]);
  const [deliveryAttempts, setDeliveryAttempts] = useState<DeliveryAttempt[]>([]);
  const [msgTemplates, setMsgTemplates] = useState<MessageTemplates>({});
  const [businessName, setBusinessName] = useState("Your Store");

  const [search, setSearch] = useState("");
  const query = useDeferredValue(search);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [filters, setFilters] = useState<ListFilters>(NO_FILTERS);
  const [filtersOpen, setFiltersOpen] = useState(false);

  const [showManual, setShowManual] = useState(false);
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [lastSync, setLastSync] = useState<string | null>(null);
  const [alertBusy, setAlertBusy] = useState<string | null>(null); // `${orderId}:${kind}`
  const [busy, setBusy] = useState<ReadonlyMap<string, string>>(new Map());

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bookingPlan, setBookingPlan] = useState<{ mode: BookingMode; plan: BulkBookingPlan } | null>(null);
  // One booking request at a time across the page. The ref blocks a second tap
  // before React has re-rendered the buttons as disabled.
  const headingRef = useRef<HTMLHeadingElement>(null);
  const bookingRef = useRef(false);
  const [bookingLocked, setBookingLocked] = useState(false);
  // Bookings sent but never confirmed, remembered across reloads: the courier
  // may already have them.
  const [failedBookings, setFailedBookings] = useState<ReadonlySet<string>>(new Set());

  const refresh = useCallback(async () => {
    try {
      const [ordersRes, productsRes, settingsRes, accountsRes] = await Promise.all([
        fetch(`/api/orders?limit=${pageLimitRef.current}`),
        fetch("/api/products"),
        fetch("/api/settings"),
        fetch("/api/sales-accounts"),
      ]);
      const data = await ordersRes.json();
      if (ordersRes.ok) {
        setOrders(data.orders);
        setManifests(data.manifests);
        setFailedBookings((prev) => pendingUnconfirmed([...prev, ...readUnconfirmed(localStorage)], data.orders));
        setLatestEvents(data.latestEvents ?? []);
        setAlertedIds(new Set<string>(data.alertedOrderIds ?? []));
        setTotalOrders(data.total ?? data.orders.length);
        setTimelineVersion((v) => v + 1);
        setDeliveryAttempts(data.deliveryAttempts ?? []);
        setUsingSupabase(data.usingSupabase);
        setLoadFailed(false);
      } else {
        setLoadFailed(true);
        setError(data.error || "Could not load orders");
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
    } catch (err) {
      setLoadFailed(true);
      setError(errorText(err, "Could not load orders"));
    } finally {
      setLoaded(true);
    }
  }, []);

  // `quiet` is the automatic check on opening the page: it only speaks up when
  // something moved or went wrong.
  const syncTracking = useCallback(
    async (quiet: boolean) => {
      setSyncing(true);
      try {
        const data = await sendJson("/api/track/sync", "POST");
        const summary =
          data.checked === 0
            ? "Nothing riding with the courier right now."
            : `✅ ${data.delivered} delivered · ↩️ ${data.returned} returned · ` +
              (data.cancelled ? `⛔ ${data.cancelled} cancelled by courier · ` : "") +
              `🚚 ${data.inTransit} still moving` +
              (data.failures.length ? ` · ⚠️ ${data.failures.length} failed` : "");
        setLastSync(summary);
        if (!quiet || data.delivered || data.returned || data.cancelled || data.failures.length) setNotice(summary);
        await refresh();
      } catch (err) {
        const message = `Sync failed: ${errorText(err, "unknown error")}`;
        setLastSync(message);
        setNotice(`⚠️ ${message}`);
      } finally {
        setSyncing(false);
      }
    },
    [refresh]
  );

  const loadOlderOrders = async () => {
    setLoadingMore(true);
    pageLimitRef.current += PAGE_SIZE;
    try {
      await refresh();
    } finally {
      setLoadingMore(false);
    }
  };

  useEffect(() => {
    // Load, then pull the latest courier statuses once per visit.
    refresh().then(() => syncTracking(true));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Good news fades by itself; errors stay until they are closed.
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 6000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // --- What the list shows ---------------------------------------------------

  const manifestByOrder = useMemo(() => new Map(manifests.map((m) => [m.order_id, m])), [manifests]);
  const orderById = useMemo(() => new Map(orders.map((o) => [o.id, o])), [orders]);

  // Other sellers are paid from courier invoices, so only own orders qualify.
  const ownAccountId = salesAccounts.find((account) => account.is_default)?.id;

  const rows = useMemo<OrderRow[]>(() => {
    const latestByOrder = new Map(latestEvents.map((e) => [e.order_id, e]));
    const sellerById = new Map(salesAccounts.map((account) => [account.id, account.name]));
    // Orders that share a customer + a 72h window with another live order.
    const duplicates = duplicateOrderIds(orders);
    return orders.map((order) => {
      const manifest = manifestByOrder.get(order.id);
      const latest = latestByOrder.get(order.id);
      return {
        order,
        manifest,
        latest,
        branch: manifest?.courier_branch ? branchDisplayName(manifest.courier_branch) : "",
        // Also when only alerts exist, so alert history is never stranded.
        trackable: Boolean(manifest || latest || alertedIds.has(order.id)),
        duplicate: duplicates.has(order.id),
        selfDelivery: isSelfDelivery(manifest),
        ownAccount: order.sales_account_id === ownAccountId,
        sellerName: salesAccounts.length > 1 ? sellerById.get(order.sales_account_id) : undefined,
      };
    });
  }, [orders, manifestByOrder, latestEvents, alertedIds, salesAccounts, ownAccountId]);

  const shownRows = useMemo(
    () =>
      rows.filter(({ order, manifest, branch, selfDelivery }) => {
        if (statusFilter === "unremitted") {
          if (order.order_status !== "delivered" || order.remitted_at) return false;
        } else if (statusFilter === "mine") {
          if (order.order_status !== "booked" || !selfDelivery) return false;
        } else if (statusFilter !== "all" && order.order_status !== statusFilter) return false;
        if (filters.seller !== "all" && order.sales_account_id !== filters.seller) return false;
        if (filters.branch !== "all" && branch !== filters.branch) return false;
        if (!isDateInRange(order.created_at, filters)) return false;
        return matchesOrderSearch(order, query, { trackingId: manifest?.tracking_id, branch });
      }),
    [rows, statusFilter, filters, query]
  );
  const shownOrders = useMemo(() => shownRows.map((row) => row.order), [shownRows]);

  // Ticks only ever cover orders on screen: drop the rest as the list changes,
  // before anything renders with them.
  const shownIds = useMemo(() => new Set(shownOrders.map((o) => o.id)), [shownOrders]);
  const ticked = pruneSelection(selected, shownIds);
  if (ticked !== selected) setSelected(ticked);
  const tickedOrders = shownOrders.filter((o) => ticked.has(o.id));
  const printPlan = planPrint(shownOrders, ticked, manifestByOrder);
  const bookPlan = useMemo(() => planBulkBooking(orders, ticked, failedBookings), [orders, ticked, failedBookings]);
  const selfPlan = useMemo(
    () =>
      planBulkBooking(orders, ticked, failedBookings, (order) =>
        order.sales_account_id === ownAccountId ? null : "for another seller"
      ),
    [orders, ticked, failedBookings, ownAccountId]
  );

  const counts = useMemo(() => {
    const out: Record<StatusFilter, number> = {
      all: orders.length, pending: 0, booked: 0, delivered: 0, returned: 0, cancelled: 0, unremitted: 0, mine: 0,
    };
    for (const { order, selfDelivery } of rows) {
      out[order.order_status]++;
      if (order.order_status === "booked" && selfDelivery) out.mine++;
      if (order.order_status === "delivered" && !order.remitted_at) out.unremitted++;
    }
    return out;
  }, [orders, rows]);

  // Branches that currently hold at least one of the loaded orders, busiest first.
  const branchCounts = useMemo(() => {
    const out = new Map<string, number>();
    for (const { branch } of rows) if (branch) out.set(branch, (out.get(branch) ?? 0) + 1);
    return [...out].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [rows]);
  const sellerCounts = useMemo(() => {
    const out = new Map<string, number>();
    for (const order of orders) out.set(order.sales_account_id, (out.get(order.sales_account_id) ?? 0) + 1);
    return out;
  }, [orders]);

  const unpaidTotal = useMemo(
    () => sumCod(orders.filter((o) => o.order_status === "delivered" && !o.remitted_at)),
    [orders]
  );
  const openCalls = useMemo(() => openDeliveryCalls(deliveryAttempts, orders).length, [deliveryAttempts, orders]);

  const chips = activeFilters(filters, salesAccounts);
  const isFiltered = statusFilter !== "all" || chips.length > 0 || Boolean(query.trim());
  const resetFilters = () => {
    setStatusFilter("all");
    setFilters(NO_FILTERS);
    setSearch("");
  };

  // --- Actions on one order --------------------------------------------------

  const setOrderBusy = (orderId: string, label: string | null) =>
    setBusy((prev) => {
      const next = new Map(prev);
      if (label) next.set(orderId, label);
      else next.delete(orderId);
      return next;
    });

  async function runFor(order: Order, label: string, fallback: string, work: () => Promise<void>) {
    setOrderBusy(order.id, label);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(errorText(err, fallback));
    } finally {
      setOrderBusy(order.id, null);
    }
  }

  async function bookOne(order: Order, mode: BookingMode) {
    const self = mode === "self";
    if (bookingRef.current) return;
    bookingRef.current = true;
    try {
      // Last line of defence against shipping the same parcel twice.
      const duplicates = findDuplicates(orders, order);
      const failedBefore = failedBookings.has(order.id);
      if (duplicates.length > 0 || failedBefore) {
        const ok = await confirm({
          title: duplicates.length > 0 ? "Possible duplicate order" : "Check the courier portal first",
          message: <BookingWarning order={order} duplicates={duplicates} failedBefore={failedBefore} />,
          confirmLabel: self ? "Deliver myself" : "Book anyway",
          cancelLabel: self ? "Go back" : "Don’t book",
          danger: true,
        });
        if (!ok) return;
      }
      setBookingLocked(true);
      setOrderBusy(order.id, self ? "Preparing…" : "Booking…");
      setError(null);
      try {
        const { manifest } = await (self ? requestSelfDelivery : requestBooking)(order.id);
        setFailedBookings((prev) => new Set([...prev].filter((id) => id !== order.id)));
        if (manifest.pdf_label_url) window.open(manifest.pdf_label_url, "_blank");
        setNotice(
          self
            ? `🛵 ${order.customer_name} is in My deliveries · ${manifest.tracking_id}. Tick it to print the label.`
            : `📦 ${order.customer_name} is booked · ${manifest.tracking_id}`
        );
        await refresh();
      } catch (err) {
        if (self) {
          setError(`${orderRef(order)}: ${errorText(err, "Could not set it to own delivery")}`);
          return;
        }
        setFailedBookings((prev) => new Set(prev).add(order.id));
        setError(
          `${orderRef(order)} booking failed: ${errorText(err, "Booking failed").replace(/[.\s]*$/, ".")} ` +
            "The courier may still have received it, so check the courier portal before you book it again."
        );
      }
    } finally {
      setOrderBusy(order.id, null);
      bookingRef.current = false;
      setBookingLocked(false);
    }
  }

  // A parcel the owner dropped off, or brought back.
  async function settle(order: Order, outcome: SelfOutcome) {
    if (!(await confirm(settlePrompt(order, outcome)))) return;
    await runFor(order, "Saving…", "Could not update the order", async () => {
      await settleSelfDelivery(order.id, outcome);
      setNotice(
        outcome === "delivered"
          ? `✅ Delivered to ${order.customer_name}${isPrepaid(order) ? "" : ` · ${rs(order.total_cod)} received`}`
          : `↩️ ${order.customer_name}’s order is back in stock`
      );
      await refresh();
    });
  }

  // Manually (re)send a tracking alert to the customer. Confirms first if it has
  // already been sent, so a resend is always deliberate.
  async function sendAlert(order: Order, kind: AlertKind, alreadySent: boolean) {
    const label = ALERT_LABELS[kind];
    if (
      alreadySent &&
      !(await confirm({
        title: "Send it again?",
        message: `The “${label}” message was already sent to ${order.customer_name}.`,
        confirmLabel: "Send again",
        danger: true,
      }))
    )
      return;
    setAlertBusy(`${order.id}:${kind}`);
    setError(null);
    try {
      await sendJson(`/api/orders/${order.id}/alert`, "POST", { kind });
      await refresh();
    } catch (err) {
      setError(errorText(err, `Couldn't send the ${label} message`));
    } finally {
      setAlertBusy(null);
    }
  }

  // Back out of a cancellation: a booked parcel (it has a waybill) returns to
  // booked, anything else to pending. Stock moves back out with it.
  async function undoCancel(order: Order) {
    const next: OrderStatus = manifestByOrder.has(order.id) ? "booked" : "pending";
    const ok = await confirm({
      title: `Restore ${order.order_no ?? order.customer_name}?`,
      message: `The order goes back to ${STATUS_LABEL[next].toLowerCase()}.`,
      confirmLabel: "Restore order",
    });
    if (!ok) return;
    await runFor(order, "Restoring…", "Could not restore the order", async () => {
      await sendJson(`/api/orders/${order.id}`, "PATCH", { status: next });
      await refresh();
    });
  }

  async function copyConfirmation(order: Order) {
    const manifest = manifestByOrder.get(order.id);
    const text = makeTemplates(msgTemplates, businessName).shippedConfirmation(
      order.total_cod,
      // Our own waybill means nothing on the courier's tracking page.
      isSelfDelivery(manifest) ? undefined : manifest?.tracking_id,
      isPrepaid(order)
    );
    try {
      await navigator.clipboard.writeText(text);
      setNotice(`📋 Confirmation for ${order.customer_name} copied`);
    } catch {
      setError("The browser blocked copying. Allow clipboard access and try again.");
    }
  }

  // --- Return workflow: apology message + one-click second attempt -----------

  const offerRedelivery = (order: Order) =>
    runFor(order, "Sending…", "Send failed", async () => {
      await sendJson("/api/whatsapp/send", "POST", {
        chatId: phoneToChatId(order.phone_number),
        text: makeTemplates(msgTemplates, businessName).returnedApology(),
      });
      setNotice(`💬 Redelivery offer sent to ${order.customer_name}`);
    });

  async function rebook(order: Order) {
    const ok = await confirm({
      title: `Re-book for ${order.customer_name}?`,
      message: `A fresh pending order is created (${amountInWords(order)}). Book it when the customer confirms.`,
      confirmLabel: "Create order",
    });
    if (!ok) return;
    await runFor(order, "Cloning…", "Re-book failed", async () => {
      await sendJson(`/api/orders/${order.id}/rebook`, "POST");
      await refresh();
      setNotice(`🔁 A new pending order for ${order.customer_name} is in the list`);
    });
  }

  async function archive(order: Order) {
    const ok = await confirm({
      title: `Archive ${orderRef(order)}?`,
      message: (
        <>
          <p>
            {order.customer_name} · {amountInWords(order)}
          </p>
          <p>
            It will leave the operational list, but its tracking, stock, and financial history will be preserved. It
            can’t be brought back to the list from the app.
          </p>
        </>
      ),
      confirmLabel: "Archive order",
      cancelLabel: "Keep order",
      danger: true,
    });
    if (!ok) return;
    await runFor(order, "Archiving…", "Archive failed", async () => {
      await sendJson(`/api/orders/${order.id}`, "DELETE");
      await refresh();
      setNotice(`🗄️ ${orderRef(order)} archived`);
    });
  }

  const openFor = (kind: OpenDialog["kind"]) => (order: Order) => setDialog({ kind, orderId: order.id });
  const actions: OrderActions = {
    book: (order) => void bookOne(order, "courier"),
    selfDeliver: (order) => void bookOne(order, "self"),
    settle: (order, outcome) => void settle(order, outcome),
    offerRedelivery: (order) => void offerRedelivery(order),
    timeline: openFor("timeline"),
    changeStatus: openFor("status"),
    changeSeller: openFor("seller"),
    copy: (order) => void copyConfirmation(order),
    rebook: (order) => void rebook(order),
    cancel: openFor("cancel"),
    undoCancel: (order) => void undoCancel(order),
    archive: (order) => void archive(order),
  };

  // --- Actions on the ticked orders ------------------------------------------

  const toggleTick = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const openBulkBooking = (mode: BookingMode) => {
    if (bookingRef.current) return;
    bookingRef.current = true;
    setBookingLocked(true);
    setBookingPlan({ mode, plan: mode === "self" ? selfPlan : bookPlan });
  };
  const closeBulkBooking = () => {
    bookingRef.current = false;
    setBookingLocked(false);
    setBookingPlan(null);
    // After a run the bar may be gone; don't drop keyboard users at the top.
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) headingRef.current?.focus();
    });
  };
  const finishBulkBooking = (result: BookingRunResult<BookingAnswer>) => {
    const { failed } = result;
    setFailedBookings((prev) => {
      const next = new Set(prev);
      for (const { id } of result.booked) next.delete(id);
      if (failed && bookingPlan?.mode !== "self") next.add(failed.id);
      return next;
    });
    // Only what never went out stays ticked, so carrying on is one tap.
    setSelected(new Set(result.notAttempted));
    void refresh();
  };

  const printLabels = (ids: string[]) => {
    try {
      sessionStorage.setItem(PICKED_INVOICES_KEY, JSON.stringify(ids));
    } catch {
      setError("This browser blocked handing the ticked orders over. Open Print invoices and pick them there.");
      return;
    }
    router.push("/invoices?picked=1");
  };

  // --- Render ----------------------------------------------------------------

  const dialogOrder = dialog ? orderById.get(dialog.orderId) : undefined;
  const dialogSelf = dialogOrder ? isSelfDelivery(manifestByOrder.get(dialogOrder.id)) : false;
  const closeDialog = () => setDialog(null);
  const pageMenu: ActionItem[] = [
    {
      key: "sync",
      icon: "📡",
      label: syncing ? "Checking courier…" : "Sync tracking",
      hint: lastSync ?? undefined,
      disabled: syncing,
      onSelect: () => void syncTracking(false),
    },
    { key: "reports", icon: "📊", label: "Reports & exports", href: "/reports" },
    { key: "invoices", icon: "🖨️", label: "Print invoices", href: "/invoices" },
    ...(statusFilter === "pending" || statusFilter === "booked"
      ? [
          {
            key: "notify",
            icon: "📢",
            label: `Notify ${statusFilter} customers`,
            hint: "Holiday, delay or courier strike",
            href: `/announcements?audience=${statusFilter}`,
            divider: true,
          },
        ]
      : []),
  ];

  const alertChip =
    "inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-xl border-2 px-3 font-display text-xs font-extrabold outline-none transition-colors focus-visible:ring-2 focus-visible:ring-frog lg:min-h-9";
  const alerts = (openCalls > 0 || counts.unremitted > 0) && (
    <div className="flex gap-2 overflow-x-auto [scrollbar-width:none] max-lg:order-last max-lg:w-full">
      {openCalls > 0 && (
        <Link href="/delivery" className={`${alertChip} border-flame/50 bg-flame-tint text-flame-dark hover:border-flame`}>
          ☎️ {openCalls} delivery call{openCalls === 1 ? "" : "s"} open
        </Link>
      )}
      {counts.unremitted > 0 && (
        <Link href="/payouts" className={`${alertChip} border-gold/60 bg-gold/10 text-gold-dark hover:border-gold`}>
          💰 {rs(unpaidTotal)} awaiting from courier
        </Link>
      )}
    </div>
  );

  const listProps = {
    rows: shownRows,
    selected: ticked,
    onToggle: toggleTick,
    actions,
    busy,
    bookingLocked,
    manySellers: salesAccounts.length > 1,
  };

  const selectAll = (all: boolean) => setSelected(all ? new Set(shownIds) : new Set());
  const listTotals = (
    <p className="min-w-0 text-right text-xs font-bold text-ink-soft lg:shrink-0" aria-live="polite">
      {isFiltered ? `${shownRows.length} of ${orders.length}` : shownRows.length} order{shownRows.length === 1 && !isFiltered ? "" : "s"}
      {codParts(shownOrders).map((part, i) => (
        <span key={part} className={i > 0 ? "block xl:inline" : undefined}>
          <span className={i > 0 ? "hidden xl:inline" : undefined}> · </span>
          <span className="whitespace-nowrap text-ink">{part}</span>
        </span>
      ))}
    </p>
  );

  return (
    <div className={`mx-auto min-w-0 max-w-7xl space-y-2 px-4 pt-3 sm:px-6 lg:space-y-2.5 lg:pt-4 ${ticked.size > 0 ? "pb-48 lg:pb-32" : "pb-8"}`}>
      <header className="flex flex-wrap items-center gap-2 lg:gap-3">
        <h1 ref={headingRef} tabIndex={-1} className="font-display text-2xl font-extrabold leading-none text-ink outline-none">Orders</h1>
        {alerts}
        <span className="min-w-0 flex-1 truncate text-right text-xs font-bold text-ink-soft" role="status">
          {syncing ? "Checking courier…" : ""}
        </span>
        <Button
          tone={showManual ? "ghost" : "gold"}
          aria-expanded={showManual}
          onClick={() => setShowManual((v) => !v)}
          className="min-h-11 !px-4 !py-0 text-sm"
        >
          {showManual ? "✕ Close" : "＋ Add order"}
        </Button>
        <ActionMenu label="More order tools" title="Order tools" items={pageMenu} className="h-11 w-11" />
      </header>

      {!usingSupabase && (
        <p data-dev-warning className="truncate text-xs font-bold text-gold-dark">
          ⚠️ In-memory store: orders are lost on restart. Set DATABASE_URL to persist.
        </p>
      )}

      {showManual && (
        <div className="space-y-3 pb-2">
          <ManualOrderForm
            orders={orders}
            products={products}
            salesAccounts={salesAccounts}
            onError={setError}
            onSaved={() => {
              setShowManual(false);
              return refresh();
            }}
          />
        </div>
      )}

      <div className="relative flex gap-2">
        <input
          type="search"
          aria-label="Search this list"
          placeholder="🔎 Name, phone, order no, waybill…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="min-h-11 min-w-0 flex-1 rounded-xl border-2 border-cardline bg-surface px-3 text-base font-semibold text-ink outline-none placeholder:text-ink-soft focus:border-frog lg:text-sm"
        />
        <button
          type="button"
          aria-haspopup="dialog"
          aria-expanded={filtersOpen}
          onClick={() => setFiltersOpen((v) => !v)}
          className={`flex min-h-11 shrink-0 items-center gap-1.5 rounded-xl border-2 px-3 font-display text-sm font-extrabold outline-none transition-colors focus-visible:ring-2 focus-visible:ring-frog ${
            chips.length > 0 ? "border-frog bg-pond text-frog-dark" : "border-cardline bg-surface text-ink hover:border-frog/50"
          }`}
        >
          Filters
          {chips.length > 0 && (
            <span className="min-w-5 rounded-full bg-frog px-1.5 text-center text-xs leading-5 text-on-bright">
              {chips.length}
              <span className="sr-only"> active</span>
            </span>
          )}
        </button>
        {filtersOpen && (
          <FiltersPanel
            filters={filters}
            onChange={setFilters}
            sellers={salesAccounts}
            sellerCounts={sellerCounts}
            branches={branchCounts}
            shown={shownRows.length}
            onClose={() => setFiltersOpen(false)}
          />
        )}
      </div>

      <div className="flex items-center justify-between gap-4">
        <StatusTabs value={statusFilter} counts={counts} onChange={setStatusFilter} />
        {isDesktop && loaded && listTotals}
      </div>

      {chips.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {chips.map((chip) => (
            <button
              key={chip.key}
              type="button"
              onClick={() => setFilters(chip.cleared)}
              aria-label={`Remove filter ${chip.label}`}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-xl border-2 border-frog/50 bg-pond px-3 font-display text-xs font-extrabold text-frog-dark outline-none hover:border-frog focus-visible:ring-2 focus-visible:ring-frog lg:min-h-8"
            >
              {chip.label} <span aria-hidden="true">✕</span>
            </button>
          ))}
          <button
            type="button"
            onClick={() => setFilters(NO_FILTERS)}
            className="min-h-11 rounded-xl px-3 font-display text-xs font-extrabold text-ink-soft underline underline-offset-2 outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-frog lg:min-h-8"
          >
            Clear all
          </button>
        </div>
      )}

      {!loaded ? (
        <ListSkeleton />
      ) : orders.length === 0 ? (
        loadFailed ? (
          <EmptyState mood="thinking" title="Orders did not load" text="Check your connection, then try again.">
            <Button tone="frog" onClick={() => void refresh()}>Try again</Button>
          </EmptyState>
        ) : (
          <EmptyState mood="sleepy" title="No orders yet" text="Orders you dispatch from the workspace show up here.">
            <Button tone="gold" onClick={() => setShowManual(true)}>＋ Add order</Button>
          </EmptyState>
        )
      ) : shownRows.length === 0 ? (
        <EmptyState
          mood="thinking"
          title="No matching orders"
          text={
            query.trim()
              ? `Nothing in this list matches “${query.trim()}”. Older orders may not be loaded here.`
              : "No orders match the filters you picked."
          }
        >
          {query.trim() && (
            <Button tone="frog" onClick={() => openGlobalSearch(query.trim())}>🔍 Search all orders</Button>
          )}
          <Button tone="ghost" onClick={resetFilters}>Clear search &amp; filters</Button>
        </EmptyState>
      ) : (
        <>
          {isDesktop ? (
            <OrderTable {...listProps} onSelectAll={selectAll} />
          ) : (
            <>
              <div className="flex items-center justify-between gap-x-3">
                <SelectAll total={shownRows.length} ticked={ticked.size} onChange={selectAll}>
                  Select all
                </SelectAll>
                {listTotals}
              </div>
              <OrderCards {...listProps} />
            </>
          )}
        </>
      )}

      {totalOrders > orders.length && (
        <div className="flex flex-col items-center gap-2 pt-3 text-center">
          <p className="text-sm font-bold text-ink-soft">
            Showing the newest {orders.length} of {totalOrders} orders. Every pending, in-flight and unpaid order is
            always loaded.
          </p>
          <Button tone="ghost" onClick={() => void loadOlderOrders()} disabled={loadingMore} className="min-h-11 text-sm">
            {loadingMore ? "Loading…" : `Load ${Math.min(PAGE_SIZE, totalOrders - orders.length)} older orders`}
          </Button>
        </div>
      )}

      {ticked.size > 0 && (
        <SelectionBar
          count={ticked.size}
          cod={codParts(tickedOrders).join(" · ")}
          bookable={bookPlan.clear.length + bookPlan.flagged.length}
          bookSkipped={bookPlan.skipped}
          selfDeliverable={selfPlan.clear.length + selfPlan.flagged.length}
          print={printPlan}
          // Stays enabled under the review, so closing it can hand the focus back.
          bookDisabled={bookingLocked && !bookingPlan}
          onClear={() => setSelected(new Set())}
          onBook={() => openBulkBooking("courier")}
          onSelfDeliver={() => openBulkBooking("self")}
          onPrint={() => printLabels(printPlan.ids)}
        />
      )}

      {(error || notice) && (
        <div
          className={`fixed inset-x-3 z-[45] mx-auto max-w-lg space-y-2 ${
            ticked.size > 0 ? "bottom-[14.5rem] sm:bottom-52 lg:bottom-32" : "bottom-[calc(4.9rem+env(safe-area-inset-bottom))] lg:bottom-5"
          }`}
        >
          {notice && <Toast role="status" text={notice} onClose={() => setNotice(null)} />}
          {error && <Toast role="alert" text={error} onClose={() => setError(null)} />}
        </div>
      )}

      {bookingPlan && (
        <BulkBookDialog
          mode={bookingPlan.mode}
          plan={bookingPlan.plan}
          onFinished={finishBulkBooking}
          onPrint={printLabels}
          onClose={closeBulkBooking}
        />
      )}
      {dialogOrder && dialog?.kind === "timeline" && (
        <TimelineDialog
          order={dialogOrder}
          manifest={manifestByOrder.get(dialogOrder.id)}
          version={timelineVersion}
          busyKey={alertBusy}
          error={error}
          onSend={(order, kind, alreadySent) => void sendAlert(order, kind, alreadySent)}
          onClose={closeDialog}
        />
      )}
      {dialogOrder && dialog?.kind === "status" && (
        <ChoiceDialog
          title="Change status"
          subtitle={`${orderRef(dialogOrder)} · ${dialogOrder.customer_name} · ${amountInWords(dialogOrder)}`}
          note="This moves stock and payout totals. It does not contact the courier or the customer."
          current={dialogOrder.order_status}
          confirmLabel="Change status"
          options={[
            {
              value: "pending",
              label: "Pending",
              hint: dialogSelf
                ? "Drops your own waybill, so it can go by courier. Throw the old label away"
                : "Still in the shop, stock on the shelf",
            },
            {
              value: "booked",
              label: "Booked",
              hint: dialogSelf ? "In My deliveries, stock taken off the shelf" : "With the courier, stock taken off the shelf",
            },
            {
              value: "delivered",
              label: "Delivered",
              hint: dialogSelf ? "Sold, and you have the cash" : "Sold, waits for the courier payout",
            },
            { value: "returned", label: "Returned", hint: "Came back, stock on the shelf again" },
          ]}
          onSave={async (status) => {
            await sendJson(`/api/orders/${dialogOrder.id}`, "PATCH", { status });
            setNotice(`${dialogOrder.customer_name} is now ${STATUS_LABEL[status as OrderStatus].toLowerCase()}`);
            await refresh();
          }}
          onClose={closeDialog}
        />
      )}
      {dialogOrder && dialog?.kind === "seller" && (
        <ChoiceDialog
          title="Change seller"
          subtitle={`${orderRef(dialogOrder)} · ${dialogOrder.customer_name}`}
          current={dialogOrder.sales_account_id}
          confirmLabel="Change seller"
          options={salesAccounts.map((account) => ({ value: account.id, label: account.name }))}
          onSave={async (sellerId) => {
            const data = await sendJson(`/api/orders/${dialogOrder.id}`, "PATCH", { sales_account_id: sellerId });
            setOrders((current) => current.map((order) => (order.id === dialogOrder.id ? data.order : order)));
          }}
          onClose={closeDialog}
        />
      )}
      {dialogOrder && dialog?.kind === "cancel" && (
        <CancelOrderDialog
          order={dialogOrder}
          trackingId={manifestByOrder.get(dialogOrder.id)?.tracking_id}
          courierName={manifestByOrder.get(dialogOrder.id)?.courier_name}
          defaultReason={rows.find((r) => r.order.id === dialogOrder.id)?.duplicate ? "Duplicate order" : undefined}
          onClose={closeDialog}
          onCancelled={() => {
            closeDialog();
            void refresh();
          }}
        />
      )}
      {confirmDialog}
    </div>
  );
}

function Toast({ role, text, onClose }: { role: "status" | "alert"; text: string; onClose: () => void }) {
  return (
    <div
      role={role}
      className={`flex animate-pop items-center gap-2 rounded-2xl border-2 py-1 pl-4 pr-1 font-display text-sm font-bold shadow-xl ${
        role === "alert" ? "border-danger-line bg-danger-bg text-danger-ink" : "border-cardline bg-surface text-ink"
      }`}
    >
      <p className="min-w-0 flex-1 break-words py-1.5">{text}</p>
      <button
        type="button"
        onClick={onClose}
        aria-label="Dismiss"
        className="h-11 w-11 shrink-0 rounded-xl text-base outline-none hover:bg-surface-soft focus-visible:ring-2 focus-visible:ring-frog"
      >
        ✕
      </button>
    </div>
  );
}

function EmptyState({
  mood,
  title,
  text,
  children,
}: {
  mood: "sleepy" | "thinking";
  title: string;
  text: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-center gap-2 px-4 py-12 text-center">
      <Froggy mood={mood} size={84} />
      <h2 className="font-display text-lg font-extrabold text-ink">{title}</h2>
      <p className="max-w-sm text-sm font-semibold text-ink-soft">{text}</p>
      <div className="mt-2 flex flex-wrap justify-center gap-2">{children}</div>
    </div>
  );
}

function ListSkeleton() {
  return (
    <div className="space-y-2.5 pt-2" aria-busy="true" aria-label="Loading orders">
      {[0, 1, 2, 3, 4, 5].map((n) => (
        <div key={n} className="h-32 animate-pulse rounded-2xl bg-track/60 lg:h-16" />
      ))}
    </div>
  );
}
