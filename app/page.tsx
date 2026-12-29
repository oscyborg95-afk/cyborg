"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { io, type Socket } from "socket.io-client";
import { DISTRICTS, shippingFeeFor } from "@/lib/districts";
import { chatIdToPhone } from "@/lib/phone";
import { makeTemplates } from "@/lib/templates";
import { itemsSubtotal } from "@/lib/items";
import { repriceItems, type ReorderDetails } from "@/lib/reorder";
import {
  PAYMENT_METHODS,
  PAYMENT_METHOD_META,
  isPrepaid,
  type PaymentMethod,
} from "@/lib/payments";
import { customerRisk, phoneKey } from "@/lib/risk";
import type { Metrics } from "@/lib/metrics";
import { getWorkerConnection, workerClientFetch } from "@/lib/worker-client";
import type {
  BusinessSettings,
  ChatState,
  ChatStateValue,
  Order,
  OrderItem,
  Product,
  SalesAccount,
  ShippingManifest,
  WaChat,
  WaMessage,
} from "@/lib/types";
import { Froggy } from "./components/froggy";
import { isSelfDelivery } from "@/lib/self-delivery";
import { BranchCallButton } from "./components/branch-call-button";
import { useConfirm } from "./components/confirm-dialog";
import { Button, Card, Confetti } from "./components/ui";
import { CityPicker } from "./components/city-picker";
import { ItemsEditor } from "./components/items-editor";
import { Coach, useColomboCountdown, type CoachLine } from "./components/coach";
import { XPBurst, playChime } from "./components/celebrations";

const WORKER_URL = process.env.NEXT_PUBLIC_WA_WORKER_URL || "http://localhost:3001";

const FILTERS = ["All", "Unreplied", "Follow-up", "Awaiting Address", "Shipped"] as const;
type Filter = (typeof FILTERS)[number];

// A chat is "stale" when the customer went quiet mid-funnel: waiting on an
// address or an OK for longer than this. Stale chats are recoverable money —
// they get a queue and a one-tap nudge.
const STALE_AFTER_MS = 2 * 60 * 60 * 1000;

function isStaleState(s: ChatState | undefined, now: number): boolean {
  return (
    !!s &&
    (s.state === "AWAITING_ADDRESS" || s.state === "AWAITING_CONFIRMATION") &&
    now - new Date(s.updated_at).getTime() > STALE_AFTER_MS
  );
}

function hoursStuck(s: ChatState, now: number): number {
  return Math.floor((now - new Date(s.updated_at).getTime()) / 3_600_000);
}

const STATE_BADGES: Record<ChatStateValue, { label: string; className: string }> = {
  NEW: { label: "NEW", className: "bg-[#f2ede3] text-ink-soft" },
  AWAITING_ADDRESS: { label: "AWAIT ADDR", className: "bg-flame-tint text-flame-dark" },
  AWAITING_CONFIRMATION: { label: "AWAIT CONF", className: "bg-gold/25 text-gold-dark" },
  CONFIRMED: { label: "CONFIRMED", className: "bg-sky-tint text-sky-dark" },
  SHIPPED: { label: "SHIPPED", className: "bg-pond text-frog-dark" },
};

interface Draft {
  sales_account_id: string;
  customer_name: string;
  phone_number: string;
  phone_2: string;
  parsed_address: string;
  city: string;
  city_id: string; // courier city id when picked from the list, "" otherwise
  district: string;
  items: OrderItem[]; // multi-product cart — subtotal feeds the COD total
  shipping_fee: string;
  discount: string;
  payment_method: PaymentMethod;
  // Only meaningful for a replacement: the order we packed wrong.
  replaces_order_id: string;
}

const inputCls =
  "mt-1 w-full rounded-xl border-2 border-cardline bg-cream/60 px-3 py-2 font-display text-sm font-bold text-ink outline-none focus:border-frog";

// --- WhatsApp-style time formatting -----------------------------------------

// Built once: creating a formatter is ~60x slower than using one, and the inbox
// formats up to 1,000 timestamps per render.
const timeFmt = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
const weekdayFmt = new Intl.DateTimeFormat("en-US", { weekday: "short" });
const dateFmt = new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "2-digit" });
const dayLabelFmt = new Intl.DateTimeFormat("en-GB", {
  weekday: "short",
  day: "numeric",
  month: "short",
});

function startOfDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

// Chat-list timestamp: time today, "Yesterday", weekday inside a week, else date.
function fmtChatTime(ts: number, now: number): string {
  if (!ts) return "";
  const today = startOfDay(now);
  if (ts >= today) return timeFmt.format(ts);
  if (ts >= today - 86_400_000) return "Yesterday";
  if (ts >= today - 6 * 86_400_000)
    return weekdayFmt.format(ts);
  return dateFmt.format(ts);
}

// Day-separator label between message groups.
function fmtDayLabel(ts: number, now: number): string {
  const today = startOfDay(now);
  if (ts >= today) return "Today";
  if (ts >= today - 86_400_000) return "Yesterday";
  return dayLabelFmt.format(ts);
}

// Delivery ticks for our own messages: 🕓 pending, ✓ sent, ✓✓ delivered, ✓✓ read.
function Ticks({ status }: { status?: number }) {
  if (status === undefined) return null;
  if (status <= 1) return <span className="text-xs opacity-70">🕓</span>;
  const read = status >= 4;
  return (
    <span className={"text-xs font-extrabold " + (read ? "text-[#53bdeb]" : "opacity-70")}>
      {status >= 3 ? "✓✓" : "✓"}
    </span>
  );
}

// --- Avatars (profile pictures with initials fallback) ----------------------

const avatarCache = new Map<string, string | null>(); // jid -> url (null = none)
const avatarInFlight = new Map<string, Promise<string | null>>();

// Each uncached avatar costs the worker a profilePictureUrl lookup against
// WhatsApp, which rate-limits it. Run only a few at a time so opening the
// inbox never fires hundreds at once (ban safety, and a calmer network tab).
const AVATAR_CONCURRENCY = 4;
let avatarActive = 0;
const avatarQueue: Array<() => void> = [];

function inAvatarSlot<T>(task: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      avatarActive++;
      task()
        .then(resolve, reject)
        .finally(() => {
          avatarActive--;
          avatarQueue.shift()?.();
        });
    };
    if (avatarActive < AVATAR_CONCURRENCY) start();
    else avatarQueue.push(start);
  });
}

function fetchAvatar(jid: string): Promise<string | null> {
  if (avatarCache.has(jid)) return Promise.resolve(avatarCache.get(jid)!);
  let p = avatarInFlight.get(jid);
  if (!p) {
    p = inAvatarSlot(() => workerClientFetch(`${WORKER_URL}/avatar/${encodeURIComponent(jid)}`))
      .then((r) => (r.ok ? r.json() : { url: null }))
      .then((d: { url: string | null }) => {
        avatarCache.set(jid, d.url);
        avatarInFlight.delete(jid);
        return d.url;
      })
      .catch(() => {
        avatarInFlight.delete(jid);
        return null;
      });
    avatarInFlight.set(jid, p);
  }
  return p;
}

const AVATAR_TONES = ["#7ac74f", "#5aa9e6", "#b088f9", "#f4a259", "#e5989b", "#48b8a0"];

function Avatar({ jid, name, size = 44 }: { jid: string; name: string; size?: number }) {
  // Keyed by jid so the chat header's avatar never shows the previous chat's photo.
  const [loaded, setLoaded] = useState<{ jid: string; url: string | null } | null>(null);
  const url = loaded?.jid === jid ? loaded.url : (avatarCache.get(jid) ?? null);
  // The initials circle doubles as the visibility probe: fetch only once it
  // has sat on screen briefly, so scrolling past a row doesn't queue a lookup.
  const [probe, setProbe] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!probe || avatarCache.has(jid)) return;
    let alive = true;
    let timer: number | undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        window.clearTimeout(timer);
        if (!entries.some((e) => e.isIntersecting)) return;
        timer = window.setTimeout(() => {
          observer.disconnect();
          fetchAvatar(jid).then((u) => alive && setLoaded({ jid, url: u }));
        }, 200);
      },
      { rootMargin: "200px" }
    );
    observer.observe(probe);
    return () => {
      alive = false;
      window.clearTimeout(timer);
      observer.disconnect();
    };
  }, [jid, probe]);
  const initials = (name || "?")
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? "")
    .join("");
  const tone = AVATAR_TONES[[...jid].reduce((s, ch) => s + ch.charCodeAt(0), 0) % AVATAR_TONES.length];
  if (url) {
    return (
      // eslint-disable-next-line @next/next/no-img-element -- WhatsApp CDN url, not a static asset
      <img
        src={url}
        alt=""
        width={size}
        height={size}
        className="shrink-0 rounded-full object-cover"
        style={{ width: size, height: size }}
        onError={() => setLoaded({ jid, url: null })}
      />
    );
  }
  return (
    <div
      ref={setProbe}
      className="flex shrink-0 items-center justify-center rounded-full font-display font-extrabold text-on-bright"
      style={{ width: size, height: size, background: tone, fontSize: size * 0.38 }}
    >
      {initials || "?"}
    </div>
  );
}

// --- Inline media (photos, voice notes, stickers) ----------------------------

type MediaBytes = { mime: string; data: string } | "missing";
const mediaCache = new Map<string, MediaBytes>();

/** Seed the cache (used for instant optimistic rendering of a just-sent photo). */
function seedMediaCache(id: string, mime: string, data: string) {
  mediaCache.set(id, { mime, data });
}

// The real Baileys worker intentionally stops persisting wa_media bytes (only
// mock-worker messages `seed-*` / `out-*` carry stored media on /media/:id).
// Skipping the fetch for real WhatsApp IDs avoids a storm of 404 console errors.
function canFetchWorkerMedia(messageId: string): boolean {
  return messageId.startsWith("seed-") || messageId.startsWith("out-");
}

function MediaBubble({ msg }: { msg: WaMessage }) {
  const [fetched, setFetched] = useState<{ id: string; value: MediaBytes } | null>(null);
  const cached = mediaCache.get(msg.id);
  const bytes: MediaBytes | null =
    cached ?? (fetched?.id === msg.id ? fetched.value : canFetchWorkerMedia(msg.id) ? null : "missing");

  useEffect(() => {
    if (mediaCache.has(msg.id) || !canFetchWorkerMedia(msg.id)) return;
    let alive = true;
    workerClientFetch(`${WORKER_URL}/media/${encodeURIComponent(msg.id)}`)
      .then((r) => (r.ok ? r.json() : "missing"))
      .then((d: MediaBytes) => {
        const v: MediaBytes = d === "missing" || !d || typeof d !== "object" || !("data" in d) ? "missing" : d;
        mediaCache.set(msg.id, v);
        if (alive) setFetched({ id: msg.id, value: v });
      })
      .catch(() => alive && setFetched({ id: msg.id, value: "missing" }));
    return () => {
      alive = false;
    };
  }, [msg.id]);

  const placeholder = msg.media === "audio" ? "🎤 Voice note" : msg.media === "sticker" ? "💟 Sticker" : "📷 Photo";
  if (bytes === null) {
    return (
      <div className="flex h-24 w-40 animate-pulse items-center justify-center rounded-xl bg-black/10 text-xs font-bold opacity-70">
        {placeholder}
      </div>
    );
  }
  if (bytes === "missing") {
    return <p className="text-xs font-semibold italic opacity-70">{placeholder} — no longer available</p>;
  }
  const src = `data:${bytes.mime};base64,${bytes.data}`;
  if (msg.media === "audio") {
    return <audio controls src={src} className="max-w-[240px]" preload="metadata" />;
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element -- base64 chat media, not a static asset
    <img
      src={src}
      alt=""
      className={
        "cursor-pointer rounded-xl object-cover " +
        (msg.media === "sticker" ? "h-28 w-28" : "max-h-72 max-w-full")
      }
      onClick={() => {
        const w = window.open();
        w?.document.write(`<body style="margin:0;background:#111;display:grid;place-items:center;height:100vh"><img src="${src}" style="max-width:100vw;max-height:100vh" /></body>`);
      }}
    />
  );
}

// Below xl the three panes are a navigation stack, not columns. Their depth is
// mirrored into session history so the Android/browser back button walks
// dispatch → chat → inbox instead of closing the installed app.
type MobileView = "inbox" | "chat" | "dispatch";
const PANE_DEPTH: Record<MobileView, number> = { inbox: 0, chat: 1, dispatch: 2 };
const isPaneStackLayout = () => !window.matchMedia("(min-width: 1280px)").matches;

// --- Inbox and conversation lists --------------------------------------------
// Memoized so typing in the dispatch form or message box, whose state lives in
// Workspace, does not re-render every chat and message on each keystroke. Keep
// the props referentially stable or the memo does nothing.

const ChatRow = memo(function ChatRow({
  chat,
  chatState,
  active,
  now,
  onSelect,
}: {
  chat: WaChat;
  chatState: ChatState | undefined;
  active: boolean;
  now: number;
  onSelect: (chatId: string) => void;
}) {
  const badge = STATE_BADGES[chatState?.state ?? "NEW"];
  const stale = isStaleState(chatState, now);
  return (
    <button
      onClick={() => onSelect(chat.id)}
      className={
        "flex min-h-[4.75rem] w-full items-center gap-3 border-b border-cardline/60 px-3 py-3 text-left transition hover:bg-pond/40 xl:min-h-0 xl:gap-2.5 xl:py-2.5 " +
        (active ? "bg-pond/70" : "")
      }
    >
      <Avatar jid={chat.id} name={chat.name} size={42} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-2">
          <span
            className={
              "truncate font-display text-base text-ink xl:text-sm " +
              (chat.unreadCount > 0 ? "font-extrabold" : "font-bold")
            }
          >
            {chat.name}
          </span>
          <span
            className={
              "shrink-0 font-display text-xs font-bold " +
              (chat.unreadCount > 0 ? "text-frog-dark" : "text-ink-soft")
            }
          >
            {fmtChatTime(chat.timestamp, now)}
          </span>
        </div>
        <div className="mt-0.5 flex items-center justify-between gap-2">
          <p
            className={
              "truncate text-sm xl:text-xs " +
              (chat.unreadCount > 0
                ? "font-bold text-ink"
                : "font-semibold text-ink-soft")
            }
          >
            {chat.lastMessage}
          </p>
          <span className="flex shrink-0 items-center gap-1">
            {chat.unreadCount > 0 && (
              <span className="flex h-4.5 min-w-[18px] items-center justify-center rounded-full bg-frog px-1 font-display text-xs font-extrabold leading-none text-on-bright">
                {chat.unreadCount}
              </span>
            )}
            <span
              className={`rounded-full px-1.5 py-0.5 font-display text-xs font-extrabold ${badge.className}`}
            >
              {badge.label}
            </span>
          </span>
        </div>
        {stale && chatState && (
          <p className="mt-0.5 font-display text-xs font-extrabold text-gold-dark">
            ⏰ stuck {hoursStuck(chatState, now)}h — send a nudge
          </p>
        )}
      </div>
    </button>
  );
});

const ChatList = memo(function ChatList({
  chats,
  states,
  activeChatId,
  now,
  onSelect,
}: {
  chats: WaChat[];
  states: Record<string, ChatState>;
  activeChatId: string | null;
  now: number;
  onSelect: (chatId: string) => void;
}) {
  return chats.map((chat) => (
    <ChatRow
      key={chat.id}
      chat={chat}
      chatState={states[chatIdToPhone(chat.id)]}
      active={chat.id === activeChatId}
      now={now}
      onSelect={onSelect}
    />
  ));
});

const MessageList = memo(function MessageList({
  messages,
  now,
}: {
  messages: WaMessage[];
  now: number;
}) {
  return (
    <>
      {messages.map((m, i) => {
        const prev = messages[i - 1];
        const newDay = !prev || startOfDay(prev.timestamp) !== startOfDay(m.timestamp);
        // Media placeholders ("[photo]") aren't captions — hide them
        // under the rendered media; real captions show below the image.
        const isPlaceholder = /^\[(photo|video|voice note|document|sticker|location)\]$/.test(
          m.body
        );
        return (
          <div key={m.id}>
            {newDay && (
              <div className="my-3 flex justify-center">
                <span className="rounded-full bg-white px-3 py-1 font-display text-xs font-extrabold uppercase tracking-wide text-ink-soft shadow-sm">
                  {fmtDayLabel(m.timestamp, now)}
                </span>
              </div>
            )}
            <div className={m.fromMe ? "flex justify-end" : "flex justify-start"}>
              <div
                className={
                "max-w-[88%] rounded-2xl px-3 py-2 text-[15px] font-semibold shadow-sm sm:max-w-[82%] xl:max-w-[70%] xl:text-sm " +
                  (m.fromMe
                    ? "rounded-br-md bg-frog text-on-bright"
                    : "rounded-bl-md border-2 border-cardline bg-white text-ink")
                }
              >
                {m.media ? (
                  <div className="space-y-1.5">
                    <MediaBubble msg={m} />
                    {!isPlaceholder && <p className="whitespace-pre-wrap">{m.body}</p>}
                  </div>
                ) : (
                  <p className="whitespace-pre-wrap">{m.body}</p>
                )}
                <div
                  className={
                    "mt-0.5 flex items-center justify-end gap-1 text-xs font-bold " +
                    (m.fromMe ? "text-on-bright/85" : "text-ink-soft")
                  }
                >
                  <span>{timeFmt.format(m.timestamp)}</span>
                  {m.fromMe && <Ticks status={m.status} />}
                </div>
              </div>
            </div>
          </div>
        );
      })}
    </>
  );
});

export default function Workspace() {
  const { confirm, confirmDialog } = useConfirm();
  const [checkingConnection, setCheckingConnection] = useState(false);
  const [mobileView, setMobileView] = useState<MobileView>("inbox");
  const [chats, setChats] = useState<WaChat[]>([]);
  const [activeChatId, setActiveChatId] = useState<null | string>(null);
  const [messages, setMessages] = useState<WaMessage[]>([]);
  const [input, setInput] = useState("");
  const [filter, setFilter] = useState<Filter>("All");
  const [query, setQuery] = useState("");
  // Re-render clock for staleness (a chat can go stale while the tab sits open).
  const [now, setNow] = useState(() => Date.now());
  const [states, setStates] = useState<Record<string, ChatState>>({});
  const [orders, setOrders] = useState<Order[]>([]);
  const [manifests, setManifests] = useState<ShippingManifest[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [salesAccounts, setSalesAccounts] = useState<SalesAccount[]>([]);
  const [workerOffline, setWorkerOffline] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [parsing, setParsing] = useState(false);
  const [fillingLast, setFillingLast] = useState(false);
  // Which past order the draft was copied from — a reminder to double-check.
  const [filledFrom, setFilledFrom] = useState<string | null>(null);
  const [dispatching, setDispatching] = useState(false);
  // Confirmation message drafted after a successful dispatch — sent manually.
  const [confirmText, setConfirmText] = useState<string | null>(null);
  const [sendingConfirm, setSendingConfirm] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [celebrate, setCelebrate] = useState(false);
  const [waReady, setWaReady] = useState<boolean | null>(null); // null = not known yet
  const [qrImage, setQrImage] = useState<string | null>(null);
  const [settings, setSettings] = useState<BusinessSettings | null>(null);
  const [metrics, setMetrics] = useState<Metrics | null>(null);
  const [xpBurst, setXpBurst] = useState<{ id: number; title: string; sub?: string } | null>(null);
  // Photo staged in the composer, ready to send with an optional caption.
  const [attach, setAttach] = useState<{ mime: string; data: string } | null>(null);
  const [sendingPhoto, setSendingPhoto] = useState(false);
  const [deletingChat, setDeletingChat] = useState(false);
  const [missedCount, setMissedCount] = useState(0);

  // People who said yes and were never booked (read by the evening scan).
  useEffect(() => {
    fetch("/api/missed-orders?summary=1", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : { agreedCount: 0 }))
      .then((data: { agreedCount?: number }) => setMissedCount(data.agreedCount ?? 0))
      .catch(() => {});
  }, []);

  // Branches to call now. The inbox stays open all day, so keep it current.
  const [branchCallsDue, setBranchCallsDue] = useState(0);
  useEffect(() => {
    const load = () => {
      if (document.visibilityState !== "visible") return;
      fetch("/api/branch-calls?view=count", { cache: "no-store" })
        .then((res) => (res.ok ? res.json() : null))
        .then((data: { due?: number } | null) => data && setBranchCallsDue(data.due ?? 0))
        .catch(() => {});
    };
    load();
    const timer = setInterval(load, 10 * 60_000);
    document.addEventListener("visibilitychange", load);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", load);
    };
  }, []);

  const activeChatIdRef = useRef<string | null>(null);
  // The order whose courier booking went out without a confirmed answer.
  const courierTriedRef = useRef<string | null>(null);
  const dispatchKeyRef = useRef<{ chatId: string; key: string } | null>(null);
  activeChatIdRef.current = activeChatId;
  const mobileViewRef = useRef<MobileView>("inbox");
  // How many history entries this component pushed, so we never pop past our own.
  const paneEntriesRef = useRef(0);

  // Drilling in pushes a history entry; backing out pops one so the gesture and
  // the hardware back button stay in sync. Next patches pushState to graft its
  // own router state onto ours, so a plain object here is safe.
  const showPane = useCallback((next: MobileView) => {
    const current = mobileViewRef.current;
    if (current === next) return;
    // Track the pane eagerly: two taps landing in the same commit would
    // otherwise both read the stale value and push a duplicate history entry.
    mobileViewRef.current = next;
    if (!isPaneStackLayout()) {
      setMobileView(next);
      return;
    }
    const delta = PANE_DEPTH[current] - PANE_DEPTH[next];
    if (delta < 0) {
      paneEntriesRef.current += 1;
      window.history.pushState({ mobileView: next }, "");
      setMobileView(next);
      return;
    }
    // history.go(-n) fires a single popstate for the destination, which reconciles
    // the pane. Only fall back to a bare setState if none of the stack is ours.
    const steps = Math.min(delta, paneEntriesRef.current);
    if (steps > 0) window.history.go(-steps);
    else setMobileView(next);
  }, []);

  useEffect(() => {
    // A restored entry (reload, bfcache, or back into the app) can still carry a
    // pane from a previous visit, but the component always mounts at the inbox.
    // Make the entry we start on agree, so the first back press doesn't restore a
    // pane the user never opened. Spreading the existing state keeps Next's
    // router internals — and skips its replaceState patch, which defers to __NA.
    if (window.history.state?.mobileView) {
      window.history.replaceState({ ...window.history.state, mobileView: "inbox" }, "");
    }
    const onPopState = (event: PopStateEvent) => {
      const view = (event.state as { mobileView?: MobileView } | null)?.mobileView ?? "inbox";
      paneEntriesRef.current = PANE_DEPTH[view];
      mobileViewRef.current = view;
      setMobileView(view);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const prevWaReadyRef = useRef<boolean | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const deepLinkHandledRef = useRef(false);
  // "Reorder" from a customer profile: open this chat with the last order's
  // details filled in. The profile passes the phone key because the chat may
  // be a privacy ID (@lid) that carries no number.
  const pendingReorderRef = useRef<{ chatId: string; key: string } | null>(null);
  const [reorderKeys, setReorderKeys] = useState<Record<string, string>>({});
  // Typing-presence throttle: at most one "composing" ping per 4s, "paused" after 3s idle.
  const typingRef = useRef<{ last: number; timer: ReturnType<typeof setTimeout> | null }>({
    last: 0,
    timer: null,
  });

  const activeChat = chats.find((c) => c.id === activeChatId) ?? null;
  const activePhone = activeChatId ? chatIdToPhone(activeChatId) : null;
  const activeState: ChatStateValue = (activePhone && states[activePhone]?.state) || "NEW";
  const activeOrders = useMemo(() => {
    if (!activePhone) return [];
    const key = phoneKey(activePhone);
    return orders.filter(
      (order) =>
        phoneKey(order.phone_number) === key ||
        (order.phone_2 && phoneKey(order.phone_2) === key)
    );
  }, [orders, activePhone]);
  const activeRisk = useMemo(
    () => (activePhone ? customerRisk(orders, activePhone) : null),
    [orders, activePhone]
  );
  // Phone key for "Same details as last order". A privacy-ID chat has no
  // number to look up unless the customer profile handed one over.
  const activeReorderKey = activeChatId
    ? reorderKeys[activeChatId] ??
      (activeChatId.endsWith("@lid") || !activePhone || phoneKey(activePhone).length < 9
        ? null
        : phoneKey(activePhone))
    : null;
  const latestManifest = manifests
    .filter((m) => !isSelfDelivery(m) && activeOrders.some((o) => o.id === m.order_id))
    .sort((a, b) => b.created_at.localeCompare(a.created_at))[0];

  const loadChats = useCallback(async () => {
    const linked = new URLSearchParams(window.location.search).get("chat");
    // Asked for on every refresh, or an old linked chat would vanish mid-read.
    const res = await fetch(`/api/whatsapp/chats${linked ? `?include=${encodeURIComponent(linked)}` : ""}`);
    const data = await res.json();
    if (res.ok) {
      const requested = deepLinkHandledRef.current ? null : linked;
      const hasRequested =
        requested && (data.chats as WaChat[]).some((chat) => chat.id === requested);
      setChats(
        hasRequested
          ? (data.chats as WaChat[]).map((chat) =>
              chat.id === requested ? { ...chat, unreadCount: 0 } : chat
            )
          : data.chats
      );
      if (hasRequested && requested) {
        deepLinkHandledRef.current = true;
        const reorder = phoneKey(new URLSearchParams(window.location.search).get("reorder") ?? "");
        if (reorder.length >= 9) {
          pendingReorderRef.current = { chatId: requested, key: reorder };
          setReorderKeys((prev) => ({ ...prev, [requested]: reorder }));
        }
        setActiveChatId(requested);
        showPane("chat");
        workerClientFetch(`${WORKER_URL}/read`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chatId: requested }),
        }).catch(() => {});
        fetch(`/api/whatsapp/messages/${encodeURIComponent(requested)}`)
          .then(async (messageRes) => {
            const payload = await messageRes.json();
            if (messageRes.ok) setMessages(payload.messages);
          })
          .catch(() => {});
      }
      setWorkerOffline(false);
    } else if (data.offline) {
      setWorkerOffline(true);
    }
  }, [showPane]);

  const loadStates = useCallback(async () => {
    const res = await fetch("/api/chat-state");
    const data = await res.json();
    if (res.ok) {
      const map: Record<string, ChatState> = {};
      for (const s of data.states as ChatState[]) map[s.phone_number] = s;
      setStates(map);
    }
  }, []);

  const loadOrders = useCallback(async () => {
    const res = await fetch("/api/orders?view=lite");
    const data = await res.json();
    if (res.ok) {
      setOrders(data.orders);
      setManifests(data.manifests);
    }
  }, []);

  const loadMessages = useCallback(async (chatId: string) => {
    const res = await fetch(`/api/whatsapp/messages/${encodeURIComponent(chatId)}`);
    const data = await res.json();
    if (res.ok) setMessages(data.messages);
  }, []);

  const loadProducts = useCallback(async () => {
    const res = await fetch("/api/products");
    const data = await res.json();
    if (res.ok) setProducts(data.products);
  }, []);

  const loadSalesAccounts = useCallback(async () => {
    const res = await fetch("/api/sales-accounts");
    const data = await res.json();
    if (res.ok) setSalesAccounts(data.accounts ?? []);
  }, []);

  // Settings carry the operator's custom message templates; metrics feed the
  // coach's dialogue (goal progress, streak risk). Both are decoration — the
  // workspace keeps working if either fetch fails.
  const loadSettings = useCallback(async () => {
    try {
      const res = await fetch("/api/settings");
      const data = await res.json();
      if (res.ok) setSettings(data.settings);
    } catch {}
  }, []);

  const loadMetrics = useCallback(async () => {
    try {
      const res = await fetch("/api/metrics");
      const data = await res.json();
      if (res.ok) setMetrics(data.metrics);
    } catch {}
  }, []);

  const t = makeTemplates(settings?.templates ?? {}, settings?.business_name || "Your Store");

  // Fetch status through Next so production browsers do not need direct access
  // to the worker (and never fall back to their own localhost for the QR).
  const loadWaStatus = useCallback(async () => {
    try {
      const res = await fetch("/api/whatsapp/status", { cache: "no-store" });
      if (!res.ok) {
        const data = await res.json();
        if (data.offline) setWorkerOffline(true);
        return;
      }
      const data = await res.json();
      setWorkerOffline(false);
      setWaReady(data.ready);
      setQrImage(data.qr);
    } catch {
      // Worker unreachable — the "offline" banner (driven by /api/whatsapp/chats) covers this.
    }
  }, []);

  // "Check again" on the not-connected notice.
  async function checkConnection() {
    setCheckingConnection(true);
    try {
      await Promise.all([loadChats(), loadWaStatus()]);
    } catch {
      // Still unreachable: the notice stays up.
    } finally {
      setCheckingConnection(false);
    }
  }

  // Initial load + realtime socket.
  useEffect(() => {
    // A dropped connection rejects these fetches; the offline banner and the
    // next poll/reload cover it, so don't surface them as uncaught errors.
    const quiet = () => {};
    loadChats().catch(quiet);
    loadStates().catch(quiet);
    loadOrders().catch(quiet);
    loadProducts().catch(quiet);
    loadSalesAccounts().catch(quiet);
    loadWaStatus();
    loadSettings();
    loadMetrics();

    let historyReload: number | undefined;
    let disposed = false;
    let socket: Socket | null = null;
    // The socket keeps the UI instant when the worker is publicly reachable.
    // Poll every 5s only while visible and either the socket is down or we are
    // waiting on a rotating QR code to link WhatsApp.
    const statusPoll = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      if (socket?.connected && prevWaReadyRef.current === true) return;
      void loadWaStatus();
    }, 5_000);
    getWorkerConnection().then(({ token, tenantId }) => {
      if (disposed) return;
      socket = io(WORKER_URL, {
        transports: ["websocket", "polling"],
        auth: { token },
        path: `/t/${tenantId}/socket.io`,
      });
      socket.on("connect", () => {
      setWorkerOffline(false);
      loadWaStatus();
      });
    // Worker crashed or went offline: flip the UI to offline immediately instead
    // of stranding a stale green "connected" state until the next refresh.
      socket.on("disconnect", () => setWorkerOffline(true));
      socket.on("wa:status", ({ ready: r }: { ready: boolean }) => setWaReady(r));
      socket.on("wa:qr", ({ qr }: { qr: string }) => setQrImage(qr));
      // After a relink the phone backfills history in several chunks. Reload
      // the inbox (and the open thread) once they settle, so chats from the
      // outage appear without a manual refresh.
      socket.on("wa:history-synced", () => {
        window.clearTimeout(historyReload);
        historyReload = window.setTimeout(() => {
          loadChats().catch(quiet);
          if (activeChatIdRef.current) loadMessages(activeChatIdRef.current).catch(quiet);
        }, 2_000);
      });
      socket.on("wa:chat-deleted", ({ chatId }: { chatId: string }) => {
      setChats((prev) => prev.filter((chat) => chat.id !== chatId));
      if (chatId !== activeChatIdRef.current) return;
      activeChatIdRef.current = null;
      setActiveChatId(null);
      showPane("inbox");
      setMessages([]);
      setDraft(null);
      setConfirmText(null);
      setAttach(null);
      });
    // Delivery acks: bump the ticks on our bubbles as WhatsApp confirms them.
      socket.on(
      "wa:update",
      ({ id, chatId, status }: { id: string; chatId: string; status: number }) => {
        if (chatId !== activeChatIdRef.current) return;
        setMessages((prev) =>
          prev.map((m) => (m.id === id ? { ...m, status: Math.max(m.status ?? 0, status) } : m))
        );
      }
    );
      socket.on("wa:message", (msg: WaMessage) => {
      if (msg.chatId === activeChatIdRef.current) {
        setMessages((prev) => {
          if (prev.some((m) => m.id === msg.id)) return prev;
          // Our own sends are shown optimistically with a local- id; swap the
          // placeholder for the real message when the worker echoes it back.
          const tempIdx = msg.fromMe
            ? prev.findIndex((m) => m.id.startsWith("local-") && m.body === msg.body)
            : -1;
          if (tempIdx !== -1) {
            const cachedMedia = mediaCache.get(prev[tempIdx].id);
            if (cachedMedia) mediaCache.set(msg.id, cachedMedia);
          }
          const base = tempIdx === -1 ? prev : prev.filter((_, i) => i !== tempIdx);
          return [...base, msg];
        });
      }
      setChats((prev) => {
        const existing = prev.find((c) => c.id === msg.chatId);
        const updated: WaChat = existing
          ? {
              ...existing,
              lastMessage: msg.body,
              timestamp: msg.timestamp,
              unreadCount:
                msg.fromMe || msg.chatId === activeChatIdRef.current
                  ? 0
                  : existing.unreadCount + 1,
            }
          : {
              id: msg.chatId,
              name: msg.senderName || chatIdToPhone(msg.chatId),
              lastMessage: msg.body,
              timestamp: msg.timestamp,
              unreadCount: msg.fromMe ? 0 : 1,
            };
        return [updated, ...prev.filter((c) => c.id !== msg.chatId)].sort(
          (a, b) => b.timestamp - a.timestamp
        );
      });
      });
    }).catch(() => setWorkerOffline(true));
    return () => {
      disposed = true;
      window.clearInterval(statusPoll);
      window.clearTimeout(historyReload);
      socket?.disconnect();
    };
  }, [loadChats, loadMessages, loadStates, loadOrders, loadProducts, loadSalesAccounts, loadWaStatus, loadSettings, loadMetrics, showPane]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  // Background courier sync every 10 minutes: statuses roll forward (and the
  // customers get their auto-alerts) without anyone opening the Orders page.
  // The minute tick keeps the stale-chat queue honest while the tab sits open.
  // Hidden tabs skip it: the worker and crons already sync in the background,
  // and every extra run re-reads all in-flight orders (database egress).
  useEffect(() => {
    const sync = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      fetch("/api/track/sync", { method: "POST" })
        .then(async (res) => {
          if (!res.ok) return;
          const data = (await res.json().catch(() => null)) as
            | { eventsAccepted?: number; alertsSent?: number }
            | null;
          if ((data?.eventsAccepted ?? 0) > 0 || (data?.alertsSent ?? 0) > 0) {
            loadOrders().catch(() => {});
            loadStates().catch(() => {});
            loadMetrics();
          }
        })
        .catch(() => {});
    }, 10 * 60 * 1000);
    const clock = setInterval(() => setNow(Date.now()), 60_000);
    return () => {
      clearInterval(sync);
      clearInterval(clock);
    };
  }, [loadOrders, loadStates, loadMetrics]);

  // A little celebration the moment WhatsApp goes from "scan me" to linked.
  useEffect(() => {
    if (prevWaReadyRef.current === false && waReady === true) {
      setCelebrate(true);
      setTimeout(() => setCelebrate(false), 3600);
    }
    prevWaReadyRef.current = waReady;
  }, [waReady]);

  const selectChat = useCallback(async (chatId: string) => {
    setActiveChatId(chatId);
    showPane("chat");
    setDraft(null);
    setFilledFrom(null);
    setConfirmText(null);
    setNotice(null);
    setError(null);
    setAttach(null);
    setChats((prev) => prev.map((c) => (c.id === chatId ? { ...c, unreadCount: 0 } : c)));
    // Mark read on the phone too — blue ticks for the customer, badge cleared.
    workerClientFetch(`${WORKER_URL}/read`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chatId }),
    }).catch(() => {});
    await loadMessages(chatId).catch(() =>
      setError("Couldn't load this chat — check your connection and tap it again.")
    );
  }, [showPane, loadMessages]);

  async function deleteActiveChat() {
    if (!activeChat || !activePhone || deletingChat) return;
    const confirmed = await confirm({
      title: `Permanently delete ${activeChat.name}'s chat data from this system?`,
      message: (
        <>
          <p>This removes messages, stored media, customer profile, chat state, and AI history.</p>
          <p>Orders, invoices, courier records, financial history, and both WhatsApp phones are preserved.</p>
        </>
      ),
      confirmLabel: "Delete chat data",
      cancelLabel: "Keep it",
      danger: true,
    });
    if (!confirmed) return;

    const chatId = activeChat.id;
    const phone = activePhone;
    setDeletingChat(true);
    setError(null);
    try {
      const res = await fetch(`/api/whatsapp/messages/${encodeURIComponent(chatId)}`, {
        method: "DELETE",
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to delete chat data");

      activeChatIdRef.current = null;
      setActiveChatId(null);
      showPane("inbox");
      setChats((prev) => prev.filter((chat) => chat.id !== chatId));
      setMessages([]);
      setDraft(null);
      setConfirmText(null);
      setAttach(null);
      setStates((prev) => {
        const next = { ...prev };
        delete next[phone];
        return next;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete chat data");
    } finally {
      setDeletingChat(false);
    }
  }

  // Show "typing…" on the customer's phone while the operator writes.
  function pingTyping() {
    const chatId = activeChatIdRef.current;
    if (!chatId) return;
    const t = typingRef.current;
    const nowMs = Date.now();
    const post = (state: "composing" | "paused") =>
      workerClientFetch(`${WORKER_URL}/typing`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chatId, state }),
      }).catch(() => {});
    if (nowMs - t.last > 4000) {
      t.last = nowMs;
      post("composing");
    }
    if (t.timer) clearTimeout(t.timer);
    t.timer = setTimeout(() => {
      t.last = 0;
      post("paused");
    }, 3000);
  }

  async function setChatState(state: ChatStateValue) {
    if (!activeChatId || !activePhone) return;
    const res = await fetch("/api/chat-state", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        phone_number: activePhone,
        chat_id: activeChatId,
        state,
        display_name: activeChat?.name,
      }),
    });
    const data = await res.json();
    if (res.ok) setStates((prev) => ({ ...prev, [activePhone]: data.state }));
  }

  async function sendText(text: string): Promise<boolean> {
    if (!activeChatId || !text.trim()) return false;
    setError(null);
    // Optimistic: show the bubble immediately; the worker's socket echo
    // replaces it with the real message (no full-list reload round trip).
    const temp: WaMessage = {
      id: `local-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      chatId: activeChatId,
      body: text,
      fromMe: true,
      timestamp: Date.now(),
      senderName: "You",
      status: 1,
    };
    setMessages((prev) => [...prev, temp]);
    const res = await fetch("/api/whatsapp/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chatId: activeChatId, text }),
    });
    const data = await res.json();
    if (!res.ok) {
      setMessages((prev) => prev.filter((m) => m.id !== temp.id));
      setError(data.error);
      if (data.offline) setWorkerOffline(true);
      return false;
    }
    return true;
  }

  // Send the staged photo (with the typed text as its caption).
  async function sendPhoto() {
    if (!activeChatId || !attach) return;
    setSendingPhoto(true);
    setError(null);
    const caption = input.trim();
    const temp: WaMessage = {
      id: `local-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      chatId: activeChatId,
      body: caption || "[photo]",
      fromMe: true,
      timestamp: Date.now(),
      senderName: "You",
      status: 1,
      media: "image",
    };
    seedMediaCache(temp.id, attach.mime, attach.data); // renders instantly
    setMessages((prev) => [...prev, temp]);
    try {
      const res = await fetch("/api/whatsapp/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chatId: activeChatId, text: caption, media: attach }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Send failed");
      setAttach(null);
      setInput("");
    } catch (err) {
      setMessages((prev) => prev.filter((m) => m.id !== temp.id));
      setError(err instanceof Error ? err.message : "Photo send failed");
    } finally {
      setSendingPhoto(false);
    }
  }

  function stagePhoto(file: File) {
    if (!file.type.startsWith("image/")) return;
    if (file.size > 5 * 1024 * 1024) {
      setError("Photo too big — 5 MB max.");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result);
      const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
      setAttach({ mime: file.type, data: base64 });
    };
    reader.readAsDataURL(file);
  }

  async function handleSend() {
    if (attach) {
      await sendPhoto();
      return;
    }
    const text = input;
    setInput("");
    const ok = await sendText(text);
    if (!ok) setInput(text); // give the typed message back on failure
  }

  // --- Quick actions (dynamic action bar) ---------------------------------

  // What the sale is worth …
  const draftTotal = draft
    ? Math.max(
        0,
        itemsSubtotal(draft.items) + Number(draft.shipping_fee || 0) - Number(draft.discount || 0)
      )
    : 0;
  // … and what the courier is actually told to collect. A bank transfer is
  // already in the bank and a replacement is ours to eat, so both ship at Rs. 0
  // without touching the discount field.
  const draftPrepaid = draft ? draft.payment_method !== "cod" : false;
  const draftCod = draftPrepaid ? 0 : draftTotal;

  async function quickAskAddress() {
    await sendText(t.askAddress());
    await setChatState("AWAITING_ADDRESS");
  }

  async function quickCodConfirm() {
    await sendText(t.codConfirm(draftTotal));
    await setChatState("AWAITING_CONFIRMATION");
  }

  async function quickTrackingAlert() {
    if (!latestManifest) return;
    await sendText(t.trackingAlert(latestManifest.tracking_id));
  }

  async function quickDelayBonus() {
    await sendText(t.delayBonus());
  }

  // Follow-up nudges: re-upserting the same state stamps updated_at, so the
  // chat leaves the stale queue and re-enters it if the customer stays quiet.
  async function quickFollowUpAddress() {
    await sendText(t.followUpAddress());
    await setChatState("AWAITING_ADDRESS");
  }

  async function quickFollowUpConfirm() {
    await sendText(t.followUpConfirm());
    await setChatState("AWAITING_CONFIRMATION");
  }

  // --- Logistics copilot (right panel) -------------------------------------

  async function parseFromChat() {
    if (!activeChatId) return;
    setParsing(true);
    setError(null);
    setFilledFrom(null);
    try {
      const customerMsgs = messages.filter((m) => !m.fromMe).slice(-12);
      const customerLines = customerMsgs.map((m) => m.body).join("\n");
      // Voice notes and photos ride along when available (mock mode) — the real
      // worker no longer stores wa_media bytes.
      const mediaIds = customerMsgs
        .filter((m) => (m.body === "[voice note]" || m.body === "[photo]") && canFetchWorkerMedia(m.id))
        .slice(-3)
        .map((m) => m.id);
      const res = await fetch("/api/parse", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ raw_text: customerLines, media_ids: mediaIds }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setDraft({
        sales_account_id: salesAccounts.find((account) => account.is_default)?.id ?? "00000000-0000-4000-8000-000000000001",
        customer_name: data.name,
        phone_number: data.phone || (activePhone ?? ""),
        phone_2: data.phone_2 || "",
        parsed_address: data.address,
        city: data.city ?? "",
        city_id: "",
        district: data.district,
        items: [],
        shipping_fee: String(data.shipping_fee),
        discount: "",
        payment_method: "cod",
        replaces_order_id: "",
      });
      await setChatState("CONFIRMED");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Parsing failed");
    } finally {
      setParsing(false);
    }
  }

  // Repeat customer: copy name, phones and address from their latest order
  // instead of re-parsing the chat. Only fills the form — nothing is sent.
  async function fillFromLastOrder(key: string) {
    if (!activeChatId) return;
    setFillingLast(true);
    setError(null);
    setNotice(null);
    setFilledFrom(null);
    try {
      const res = await fetch(`/api/customers/${encodeURIComponent(key)}/last-order`, { cache: "no-store" });
      const data = (await res.json()) as { details?: ReorderDetails | null; error?: string };
      if (!res.ok) throw new Error(data.error || "Could not load the last order");
      const last = data.details;
      if (!last) {
        setError("No earlier order for this customer — parse the address from the chat instead.");
        return;
      }
      let catalog = products;
      if (catalog.length === 0) {
        const productRes = await fetch("/api/products");
        if (productRes.ok) catalog = ((await productRes.json()) as { products: Product[] }).products;
      }
      const accountKnown = salesAccounts.some((account) => account.id === last.sales_account_id);
      setDraft((current) => ({
        sales_account_id: accountKnown
          ? last.sales_account_id
          : current?.sales_account_id ??
            salesAccounts.find((account) => account.is_default)?.id ??
            "00000000-0000-4000-8000-000000000001",
        customer_name: last.customer_name,
        phone_number: last.phone_number,
        phone_2: last.phone_2,
        parsed_address: last.parsed_address,
        city: last.city,
        city_id: last.city_id == null ? "" : String(last.city_id),
        district: last.district,
        // Keep a cart the operator already started; otherwise offer the same
        // products again at today's prices.
        items: current?.items.length ? current.items : repriceItems(last.items, catalog),
        shipping_fee: String(shippingFeeFor(last.district)),
        discount: "",
        payment_method: "cod",
        replaces_order_id: "",
      }));
      const when = new Date(last.source_created_at).toLocaleDateString("en-GB", {
        day: "numeric",
        month: "short",
        year: "numeric",
      });
      setFilledFrom(
        `Filled from ${last.source_order_no ?? "their last order"} (${when}). Check the address and items are still right before you send anything.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load the last order");
    } finally {
      setFillingLast(false);
    }
  }

  // Customer profile → "Reorder": fill the form once the deep-linked chat is
  // open and the sales accounts are known.
  useEffect(() => {
    const pending = pendingReorderRef.current;
    if (!pending || pending.chatId !== activeChatId || salesAccounts.length === 0) return;
    pendingReorderRef.current = null;
    void fillFromLastOrder(pending.key);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeChatId, salesAccounts]);

  // `self` = the owner drops it off: same order and label, no courier booking.
  async function dispatch(self = false) {
    if (!draft || !activeChatId) return;
    if (dispatchKeyRef.current?.chatId !== activeChatId) {
      dispatchKeyRef.current = { chatId: activeChatId, key: crypto.randomUUID() };
    }
    const idempotencyKey = dispatchKeyRef.current.key;
    if (self && courierTriedRef.current === idempotencyKey) {
      const ok = await confirm({
        title: "Check the courier portal first",
        message: "Booking this order with the courier was tried and not confirmed, so the courier may already have it.",
        confirmLabel: "Deliver myself",
        cancelLabel: "Go back",
        danger: true,
      });
      if (!ok) return;
    }
    if (!self) courierTriedRef.current = idempotencyKey;
    setDispatching(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/dispatch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify({
          chat_id: activeChatId,
          ...draft,
          raw_address: messages.filter((m) => !m.fromMe).slice(-12).map((m) => m.body).join("\n"),
          shipping_fee: Number(draft.shipping_fee || 0),
          discount: Number(draft.discount || 0),
          payment_method: draft.payment_method,
          replaces_order_id: draft.replaces_order_id || null,
          self_delivery: self,
        }),
      });
      const rawText = await res.text();
      let data: {
        error?: string;
        order: Order;
        manifest: ShippingManifest;
      } | null = null;
      try {
        data = rawText ? JSON.parse(rawText) : null;
      } catch {
        data = null;
      }
      if (!res.ok || !data) {
        throw new Error(data?.error || `Dispatch failed (${res.status}) — tap Dispatch again to retry safely`);
      }
      if (data.manifest?.pdf_label_url) window.open(data.manifest.pdf_label_url, "_blank");
      setNotice(`${self ? "🛵 You deliver" : "Booked"} ✓ ${data.manifest.tracking_id}`);
      // Draft the customer confirmation but let the operator send it manually.
      setConfirmText(
        t.shippedConfirmation(
          data.order.total_cod,
          self ? undefined : data.manifest.tracking_id,
          isPrepaid(data.order)
        )
      );
      setCelebrate(true);
      playChime("win"); // user just clicked DISPATCH — gesture-safe
      setTimeout(() => setCelebrate(false), 3600);
      setDraft(null);
      setFilledFrom(null);
      dispatchKeyRef.current = null;
      await Promise.all([loadOrders(), loadStates(), loadMessages(activeChatId), loadProducts()]);
      // Update the nav chips + tell the operator where today's quest stands.
      // One fetch serves both: the badge takes these metrics from the event
      // instead of requesting its own copy.
      try {
        const m: Metrics = (await (await fetch("/api/metrics")).json()).metrics;
        if (m) {
          setMetrics(m);
          window.dispatchEvent(new CustomEvent("metrics:refresh", { detail: m }));
          const goalDone = m.shippedToday >= m.dailyGoal;
          setNotice(
            `${self ? "🛵 You deliver" : "Booked"} ✓ ${data.manifest.tracking_id}` +
              (goalDone
                ? ` — 🎯 DAILY GOAL COMPLETE (${m.shippedToday}/${m.dailyGoal})!`
                : ` — 📦 ${m.shippedToday}/${m.dailyGoal} today, ${m.dailyGoal - m.shippedToday} to go!`)
          );
          setXpBurst({
            id: Date.now(),
            title: `+1 📦 shipped!`,
            sub: goalDone
              ? m.shippedToday > m.dailyGoal
                ? `🔥 ${m.shippedToday} today — you're on a heater!`
                : "🎯 DAILY GOAL SMASHED!"
              : `${m.dailyGoal - m.shippedToday} more for today's goal — keep going!`,
          });
        }
      } catch {
        // metrics are decoration — the booking already succeeded
        setXpBurst({ id: Date.now(), title: "+1 📦 shipped!" });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Dispatch failed");
    } finally {
      setDispatching(false);
    }
  }

  async function sendConfirmation() {
    if (!confirmText) return;
    setSendingConfirm(true);
    try {
      const ok = await sendText(confirmText);
      if (ok) {
        setConfirmText(null);
        setNotice((prev) => (prev ? `${prev} — confirmation sent` : "Confirmation sent ✓"));
      }
    } finally {
      setSendingConfirm(false);
    }
  }

  const setDraftField = (field: Exclude<keyof Draft, "items">, value: string) => {
    setDraft((d) => {
      if (!d) return d;
      const next = { ...d, [field]: value };
      if (field === "district") next.shipping_fee = String(shippingFeeFor(value));
      return next;
    });
  };

  // --- Filters + search ------------------------------------------------------

  const staleCount = useMemo(
    () => chats.filter((c) => isStaleState(states[chatIdToPhone(c.id)], now)).length,
    [chats, states, now]
  );

  const visibleChats = useMemo(() => {
    const q = query.trim().toLowerCase();
    return chats.filter((c) => {
      const phone = chatIdToPhone(c.id);
      const chatState = states[phone];
      if (filter === "Unreplied" && c.unreadCount === 0) return false;
      if (filter === "Follow-up" && !isStaleState(chatState, now)) return false;
      if (filter === "Awaiting Address" && chatState?.state !== "AWAITING_ADDRESS") return false;
      if (filter === "Shipped" && chatState?.state !== "SHIPPED") return false;
      if (
        q &&
        !c.name.toLowerCase().includes(q) &&
        !phone.includes(q) &&
        !c.lastMessage.toLowerCase().includes(q)
      )
        return false;
      return true;
    });
  }, [chats, states, filter, query, now]);

  // --- Keyboard triage: j/k walk the inbox, "/" jumps to search --------------

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing =
        !!target && ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
      if (e.key === "/" && !typing) {
        e.preventDefault();
        searchRef.current?.focus();
        return;
      }
      if (e.key === "Escape" && target === searchRef.current) {
        searchRef.current?.blur();
        return;
      }
      if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key !== "j" && e.key !== "k") return;
      if (visibleChats.length === 0) return;
      e.preventDefault();
      const idx = visibleChats.findIndex((c) => c.id === activeChatIdRef.current);
      const next =
        e.key === "j"
          ? visibleChats[Math.min(idx + 1, visibleChats.length - 1)]
          : visibleChats[Math.max(idx - 1, 0)];
      if (next && next.id !== activeChatIdRef.current) selectChat(next.id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // What Cash says in the copilot corner. Urgency first, then encouragement.
  const countdown = useColomboCountdown();
  const coachLines: CoachLine[] = (() => {
    if (parsing) return [{ text: "Reading the chat… gimme a sec. 🤔", mood: "thinking" }];
    if (celebrate) return [{ text: "GOOOAL! Parcel booked! 🎉 Send the confirmation and grab the next one!", mood: "celebrate" }];
    const lines: CoachLine[] = [];
    if (draft) {
      lines.push({
        text:
          draft.items.length === 0
            ? "Draft's ready! Now tap a product to add it to the parcel. 🛒"
            : "Looking good! Check the city, then SMASH that dispatch button. 🚀",
        mood: "happy",
      });
    }
    if (metrics) {
      if (metrics.streakAtRisk) {
        lines.push({
          text: `🚨 Your ${metrics.dispatchStreakDays}-day streak DIES in ${countdown.label}! One dispatch saves it. Just one!`,
          mood: "idle",
        });
      }
      if (metrics.shippedToday < metrics.dailyGoal) {
        lines.push({
          text: `📦 ${metrics.shippedToday}/${metrics.dailyGoal} shipped today — ${metrics.dailyGoal - metrics.shippedToday} more and the daily quest is CLEARED.`,
          mood: metrics.shippedToday > 0 ? "happy" : "idle",
        });
      } else {
        lines.push({
          text: `🎯 Daily goal done (${metrics.shippedToday}/${metrics.dailyGoal})! Every extra parcel is bonus glory.`,
          mood: "happy",
        });
      }
      const toNext = metrics.levelTarget - metrics.delivered;
      if (toNext > 0 && toNext <= 5) {
        lines.push({
          text: `👑 Only ${toNext} ${toNext === 1 ? "delivery" : "deliveries"} from Level ${metrics.level + 1}. So close I can taste the flies.`,
          mood: "happy",
        });
      }
      if (metrics.shippedToday > 0 && metrics.shippedToday >= metrics.bestDay) {
        lines.push({
          text: `🚀 ${metrics.shippedToday} today — this is your BEST DAY EVER. Legend.`,
          mood: "celebrate",
        });
      }
    }
    if (!activeChat) lines.push({ text: "Pick a chat and let's ship some orders! 🐸", mood: "sleepy" });
    return lines;
  })();

  // Nothing to work with until WhatsApp is actually linked — take over the
  // screen with the QR instead of showing an empty inbox.
  if (!workerOffline && waReady === false) {
    return (
      <>
        <Confetti run={celebrate} />
        <LinkWhatsAppScreen qrImage={qrImage} />
      </>
    );
  }

  return (
    <div className="h-full min-w-0 xl:grid xl:grid-cols-[290px_minmax(0,1fr)_350px] xl:divide-x-2 xl:divide-cardline xl:overflow-hidden">
      {confirmDialog}
      <Confetti run={celebrate} />
      <XPBurst burst={xpBurst} />

      {/* LEFT: inbox */}
      <aside className={`${mobileView === "inbox" ? "flex" : "hidden"} h-full min-h-0 min-w-0 flex-col bg-surface/55 xl:flex`} aria-label="WhatsApp inbox">
        <div className="border-b-2 border-cardline p-2">
          <input
            ref={searchRef}
            className="mb-2 min-h-11 w-full rounded-xl border-2 border-cardline bg-surface px-3 text-base font-semibold text-ink outline-none focus:border-frog xl:min-h-0 xl:py-1.5 xl:text-xs"
            placeholder="🔎 Search name, phone, message…  ( / )"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div className="flex gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none]">
            {FILTERS.map((f) => (
              <button
                key={f}
                onClick={() => setFilter(f)}
                className={
                  "min-h-10 shrink-0 rounded-full px-3 py-1 font-display text-sm font-bold transition xl:min-h-0 xl:text-xs " +
                  (filter === f
                    ? "bg-frog text-on-bright"
                    : "bg-[#f2ede3] text-ink-soft hover:bg-pond hover:text-frog-dark")
                }
              >
                {f === "Follow-up" && staleCount > 0 ? `🔔 Follow-up (${staleCount})` : f}
              </button>
            ))}
          </div>
        </div>
        {staleCount > 0 && filter !== "Follow-up" && (
          <button
            onClick={() => setFilter("Follow-up")}
            className="border-b-2 border-cardline bg-gold/20 px-3 py-2 text-left font-display text-xs font-extrabold text-gold-dark transition hover:bg-gold/30"
          >
            🔔 {staleCount} chat{staleCount === 1 ? "" : "s"} stuck mid-order — tap to review
            &amp; nudge
          </button>
        )}
        {branchCallsDue > 0 && (
          <Link
            href="/branch-calls"
            className="border-b-2 border-cardline bg-sky-tint px-3 py-2 text-left font-display text-xs font-extrabold text-sky-dark transition hover:bg-sky-tint/70"
          >
            📞 {branchCallsDue} parcel{branchCallsDue === 1 ? "" : "s"} to call the branch about. See the list
          </Link>
        )}
        {missedCount > 0 && (
          <Link
            href="/missed-orders"
            className="border-b-2 border-cardline bg-flame-tint px-3 py-2 text-left font-display text-xs font-extrabold text-flame-dark transition hover:bg-flame-tint/70"
          >
            🧾 {missedCount} customer{missedCount === 1 ? "" : "s"} said yes but {missedCount === 1 ? "has" : "have"} no order — see who
          </Link>
        )}
        {workerOffline && (
          <div role="status" className="border-b-2 border-cardline bg-flame-tint p-3 text-sm font-semibold text-ink">
            <p className="font-display font-extrabold text-flame-dark">📵 WhatsApp is not connected</p>
            <p className="mt-1">
              New messages will not show here. Orders, booking and printing still work. It reconnects by itself.
            </p>
            <Button
              tone="ghost"
              onClick={() => void checkConnection()}
              disabled={checkingConnection}
              className="mt-2 min-h-11 !px-4 !py-0 text-sm"
            >
              {checkingConnection ? "Checking…" : "Check again"}
            </Button>
            {process.env.NODE_ENV === "development" && (
              <p className="mt-2 text-xs text-ink-soft">
                Developer: <code>cd worker && npm start</code>, or <code>npm run mock</code> for fake chats.
              </p>
            )}
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-y-auto">
          <ChatList
            chats={visibleChats}
            states={states}
            activeChatId={activeChatId}
            now={now}
            onSelect={selectChat}
          />
          {visibleChats.length === 0 && (
            <div className="flex flex-col items-center gap-2 p-6 text-center">
              <Froggy mood="sleepy" size={64} />
              <p className="font-display text-xs font-bold text-ink-soft">
                No chats in this view.
              </p>
            </div>
          )}
        </div>
      </aside>

      {/* CENTER: live chat + action bar */}
      <section className={`${mobileView === "chat" ? "flex" : "hidden"} h-full min-h-0 min-w-0 flex-col xl:flex`} aria-label="Conversation">
        {activeChat ? (
          <>
            <div className="flex flex-wrap items-center gap-2 border-b-2 border-cardline bg-surface/75 px-2 py-2 sm:px-4 xl:flex-nowrap xl:gap-3">
              <button type="button" onClick={() => showPane("inbox")} aria-label="Back to inbox" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border-2 border-cardline bg-surface font-display text-xl font-extrabold text-ink focus-visible:outline-2 focus-visible:outline-frog xl:hidden">‹</button>
              <Avatar jid={activeChat.id} name={activeChat.name} size={38} />
              <div className="min-w-0 flex-1">
                <div className="font-display text-base font-extrabold text-ink">
                  <span className="block truncate">{activeChat.name}</span>
                </div>
                <div className="truncate text-xs font-semibold text-ink-soft">{activePhone}</div>
              </div>
              <button type="button" onClick={() => showPane("dispatch")} aria-label="Open dispatch tools" className="flex h-11 shrink-0 items-center gap-1.5 rounded-xl border-2 border-grape bg-grape-tint px-3 font-display text-sm font-extrabold text-grape-dark focus-visible:outline-2 focus-visible:outline-grape xl:hidden"><span aria-hidden="true">🚚</span><span className="hidden min-[360px]:inline">Dispatch</span></button>
              <select
                aria-label="Chat order state"
                className="order-last min-h-11 flex-1 rounded-xl border-2 border-cardline bg-surface px-2 font-display text-sm font-bold text-ink outline-none focus:border-frog xl:order-none xl:ml-auto xl:min-h-0 xl:flex-none xl:py-1.5 xl:text-xs"
                value={activeState}
                onChange={(e) => setChatState(e.target.value as ChatStateValue)}
              >
                {Object.keys(STATE_BADGES).map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
              <Button
                tone="flame"
                onClick={deleteActiveChat}
                disabled={deletingChat}
                className="order-last !h-11 !w-11 !px-0 !py-0 !text-sm xl:order-none xl:!h-auto xl:!w-auto xl:!px-2.5 xl:!py-1.5 xl:!text-xs"
                title="Delete this chat's data from the system"
              >
                <span aria-hidden="true">🗑</span><span className="sr-only xl:not-sr-only">{deletingChat ? "Deleting…" : " Delete"}</span>
              </Button>
            </div>

            <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto bg-cream/40 p-4">
              <MessageList messages={messages} now={now} />
              <div ref={bottomRef} />
            </div>

            {/* Dynamic action bar */}
            <div className="flex shrink-0 gap-2 overflow-x-auto border-t-2 border-cardline bg-surface/75 px-3 py-2 [scrollbar-width:none] xl:flex-wrap xl:px-4 xl:py-2.5">
              <Button tone="ghost" onClick={quickAskAddress} className="!px-3 !py-2 !text-xs">
                📍 Ask for address
              </Button>
              {activeState === "AWAITING_ADDRESS" && (
                <Button tone="gold" onClick={quickFollowUpAddress} className="!px-3 !py-2 !text-xs">
                  🔔 Remind: address
                </Button>
              )}
              {activeState === "AWAITING_CONFIRMATION" && (
                <Button tone="gold" onClick={quickFollowUpConfirm} className="!px-3 !py-2 !text-xs">
                  🔔 Remind: confirm
                </Button>
              )}
              {draftTotal > 0 && (
                <Button tone="gold" onClick={quickCodConfirm} className="!px-3 !py-2 !text-xs">
                  💰 Send Rs. {draftTotal} COD confirm
                </Button>
              )}
              {activeState === "SHIPPED" && latestManifest && (
                <Button tone="sky" onClick={quickTrackingAlert} className="!px-3 !py-2 !text-xs">
                  📦 Send tracking alert
                </Button>
              )}
              <BranchCallButton key={activeChat.id} chatId={activeChat.id} className="!px-3 !py-2 !text-xs" />
              <Button tone="ghost" onClick={quickDelayBonus} className="!px-3 !py-2 !text-xs">
                🎁 Shipping delay bonus
              </Button>
            </div>

            {attach && (
              <div className="flex items-center gap-3 border-t-2 border-cardline bg-white/80 px-4 py-2">
                {/* eslint-disable-next-line @next/next/no-img-element -- staged upload preview */}
                <img
                  src={`data:${attach.mime};base64,${attach.data}`}
                  alt=""
                  className="h-16 w-16 rounded-xl object-cover"
                />
                <p className="flex-1 font-display text-xs font-bold text-ink-soft">
                  📎 Photo ready — the message box below becomes its caption.
                </p>
                <button
                  onClick={() => setAttach(null)}
                  className="rounded-lg px-2 py-1 font-display text-xs font-bold text-flame-dark hover:bg-flame-tint"
                >
                  ✕ Remove
                </button>
              </div>
            )}
            <div className="flex shrink-0 items-end gap-2 border-t-2 border-cardline bg-surface/90 p-2.5 sm:p-3">
              <input
                ref={fileRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) stagePhoto(f);
                  e.target.value = "";
                }}
              />
              <button
                onClick={() => fileRef.current?.click()}
                title="Attach a photo"
                aria-label="Attach a photo"
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border-2 border-cardline bg-surface text-lg transition hover:border-frog hover:bg-pond"
              >
                📎
              </button>
              <textarea
                rows={1}
                className="min-h-11 max-h-28 min-w-0 flex-1 resize-none rounded-xl border-2 border-cardline bg-surface px-3 py-2.5 text-base font-semibold text-ink outline-none focus:border-frog xl:text-sm"
                placeholder={attach ? "Add a caption… (Enter to send)" : "Type a message…  (Enter sends, Shift+Enter = new line)"}
                value={input}
                onChange={(e) => {
                  setInput(e.target.value);
                  pingTyping();
                  // Autosize up to ~4 lines, like WhatsApp's composer.
                  e.target.style.height = "auto";
                  e.target.style.height = `${Math.min(e.target.scrollHeight, 112)}px`;
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    handleSend();
                    (e.target as HTMLTextAreaElement).style.height = "auto";
                  }
                }}
                onPaste={(e) => {
                  // Pasting a screenshot stages it as a photo, like WhatsApp Web.
                  const file = [...e.clipboardData.items]
                    .find((it) => it.type.startsWith("image/"))
                    ?.getAsFile();
                  if (file) {
                    e.preventDefault();
                    stagePhoto(file);
                  }
                }}
              />
              <Button
                tone="frog"
                onClick={handleSend}
                disabled={sendingPhoto || (!input.trim() && !attach)}
              >
                {sendingPhoto ? "…" : attach ? "Send 📷" : "Send"}
              </Button>
            </div>
          </>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-3">
            <Froggy mood="idle" size={110} />
            <p className="font-display text-base font-bold text-ink-soft">
              Pick a chat and let&apos;s ship some orders!
            </p>
          </div>
        )}
      </section>

      {/* RIGHT: logistics copilot */}
      <aside className={`${mobileView === "dispatch" ? "flex" : "hidden"} h-full min-h-0 min-w-0 flex-col overflow-y-auto bg-surface/95 p-4 xl:flex xl:bg-surface/55`} aria-label="Dispatch tools">
        <div className="sticky top-0 z-10 -mx-4 -mt-4 mb-3 flex items-center gap-3 border-b-2 border-cardline bg-surface/95 px-4 py-3 xl:static xl:m-0 xl:mb-2 xl:block xl:border-0 xl:bg-transparent xl:p-0">
          <button type="button" onClick={() => showPane("chat")} aria-label="Close dispatch tools" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border-2 border-cardline bg-surface-soft font-display text-xl font-extrabold text-ink focus-visible:outline-2 focus-visible:outline-frog xl:hidden">‹</button>
          <div className="min-w-0 flex-1"><h2 className="font-display text-lg font-extrabold text-ink xl:text-xs xl:uppercase xl:tracking-wide xl:text-ink-soft">Dispatch copilot</h2><p className="truncate text-sm font-semibold text-ink-soft xl:hidden">{activeChat ? `Prepare ${activeChat.name}'s COD order` : "Open a chat first"}</p></div>
        </div>
        <Coach lines={coachLines} size={56} className="mb-3" />
        {metrics && metrics.streakAtRisk && (
          <div className="danger-pulse mb-3 flex items-center justify-between rounded-xl border-2 border-flame bg-flame-tint px-3 py-2">
            <span className="font-display text-xs font-extrabold text-flame-dark">
              🔥 {metrics.dispatchStreakDays}-day streak at risk!
            </span>
            <span className="rounded-lg bg-white px-2 py-0.5 font-mono text-xs font-bold text-flame-dark">
              ⏰ {countdown.label}
            </span>
          </div>
        )}

        {error && (
          <p className="mb-3 rounded-xl border-2 border-[#f3c1c1] bg-[#fdecec] p-2.5 font-display text-xs font-bold text-[#c04545]">
            {error}
          </p>
        )}
        {filledFrom && draft && (
          <p className="mb-3 animate-pop rounded-xl border-2 border-sky bg-sky-tint p-2.5 font-display text-xs font-bold text-sky-dark">
            ↺ {filledFrom}
          </p>
        )}
        {notice && (
          <p className="mb-3 animate-pop rounded-xl border-2 border-frog bg-pond p-2.5 font-display text-xs font-bold text-frog-dark">
            🎉 {notice}{" "}
            <a href="/invoices" className="underline">
              Print invoice →
            </a>
          </p>
        )}
        {confirmText && (
          <div className="mb-3 animate-pop rounded-xl border-2 border-gold bg-gold/15 p-2.5">
            <p className="mb-1.5 font-display text-xs font-extrabold uppercase tracking-wide text-ink-soft">
              📨 Confirmation ready — not sent yet
            </p>
            <p className="mb-2 whitespace-pre-wrap rounded-lg bg-white/70 p-2 text-xs font-semibold text-ink">
              {confirmText}
            </p>
            <div className="flex gap-2">
              <Button
                tone="frog"
                onClick={sendConfirmation}
                disabled={sendingConfirm}
                className="!px-3 !py-2 !text-xs"
              >
                {sendingConfirm ? "Sending…" : "Send to customer"}
              </Button>
              <Button
                tone="ghost"
                onClick={() => setConfirmText(null)}
                disabled={sendingConfirm}
                className="!px-3 !py-2 !text-xs"
              >
                Don&apos;t send
              </Button>
            </div>
          </div>
        )}

        {activeChat ? (
          <>
            {activeRisk && activeRisk.tier !== "new" && (
              <div
                className={
                  "mb-3 rounded-xl border-2 p-2.5 " +
                  (activeRisk.tier === "risky"
                    ? "border-flame bg-flame-tint"
                    : activeRisk.tier === "watch"
                      ? "border-gold bg-gold/15"
                      : "border-frog bg-pond")
                }
              >
                <p className="font-display text-xs font-extrabold text-ink">
                  {activeRisk.emoji} {activeRisk.label}
                </p>
                <p className="mt-0.5 font-display text-xs font-bold text-ink-soft">
                  {activeRisk.hint}
                </p>
              </div>
            )}
            {activeReorderKey && (
              <Button
                tone="sky"
                onClick={() => void fillFromLastOrder(activeReorderKey)}
                disabled={fillingLast || parsing}
                className="mb-2 w-full"
              >
                {fillingLast ? "📦 Finding their last order…" : "↺ Same details as last order"}
              </Button>
            )}
            <Button
              tone="grape"
              onClick={parseFromChat}
              disabled={parsing || fillingLast || messages.length === 0}
              className="mb-4 w-full"
            >
              {parsing ? "🤔 Reading the chat…" : "🪄 Parse address from chat"}
            </Button>

            {draft && (
              <div className="animate-pop space-y-2.5">
                <label className="block font-display text-xs font-bold text-ink-soft">
                  Selling for
                  <select
                    className={inputCls}
                    value={draft.sales_account_id}
                    onChange={(e) => setDraftField("sales_account_id", e.target.value)}
                  >
                    {salesAccounts.map((account) => (
                      <option key={account.id} value={account.id}>{account.name}</option>
                    ))}
                  </select>
                </label>
                {(
                  [
                    ["customer_name", "Name"],
                    ["phone_number", "Phone"],
                    ["phone_2", "Phone 2 (optional)"],
                    ["parsed_address", "Address"],
                  ] as const
                ).map(([field, label]) => (
                  <label key={field} className="block font-display text-xs font-bold text-ink-soft">
                    {label}
                    <input
                      className={inputCls}
                      value={draft[field]}
                      onChange={(e) => setDraftField(field, e.target.value)}
                    />
                  </label>
                ))}
                <div className="grid grid-cols-2 gap-2">
                  <label className="block font-display text-xs font-bold text-ink-soft">
                    City / Town
                    <CityPicker
                      className={inputCls}
                      value={draft.city}
                      onChange={(city, cityId) =>
                        setDraft((d) =>
                          d ? { ...d, city, city_id: cityId != null ? String(cityId) : "" } : d
                        )
                      }
                    />
                  </label>
                  <label className="block font-display text-xs font-bold text-ink-soft">
                    District
                    <select
                      className={inputCls}
                      value={draft.district}
                      onChange={(e) => setDraftField("district", e.target.value)}
                    >
                      {DISTRICTS.map((d) => (
                        <option key={d}>{d}</option>
                      ))}
                    </select>
                  </label>
                </div>
                <ItemsEditor
                  products={products}
                  items={draft.items}
                  onChange={(items) => setDraft((d) => (d ? { ...d, items } : d))}
                />
                <div className="grid grid-cols-2 gap-2">
                  <label className="block font-display text-xs font-bold text-ink-soft">
                    Ship (Rs.)
                    <input
                      type="number"
                      className={inputCls}
                      value={draft.shipping_fee}
                      onChange={(e) => setDraftField("shipping_fee", e.target.value)}
                    />
                  </label>
                  <label className="block font-display text-xs font-bold text-ink-soft">
                    Disc. (Rs.)
                    <input
                      type="number"
                      className={inputCls}
                      value={draft.discount}
                      onChange={(e) => setDraftField("discount", e.target.value)}
                    />
                  </label>
                </div>
                {/* How the customer settles. A bank transfer or a replacement
                    ships at Rs. 0 without faking it as a full discount. */}
                <div>
                  <p className="font-display text-xs font-bold text-ink-soft">Payment</p>
                  <div className="mt-1 grid grid-cols-3 gap-1.5">
                    {PAYMENT_METHODS.map((m) => {
                      const meta = PAYMENT_METHOD_META[m];
                      const on = draft.payment_method === m;
                      return (
                        <button
                          key={m}
                          type="button"
                          onClick={() =>
                            setDraft((d) =>
                              d
                                ? {
                                    ...d,
                                    payment_method: m,
                                    replaces_order_id:
                                      m === "replacement" ? d.replaces_order_id : "",
                                  }
                                : d
                            )
                          }
                          className={`rounded-xl border-2 px-2 py-1.5 font-display text-xs font-extrabold transition ${
                            on
                              ? "border-frog bg-frog/15 text-ink"
                              : "border-cardline bg-cream/60 text-ink-soft hover:border-frog/50"
                          }`}
                        >
                          {meta.emoji} {meta.short}
                        </button>
                      );
                    })}
                  </div>
                  <p className="mt-1 text-xs font-semibold leading-snug text-ink-soft">
                    {PAYMENT_METHOD_META[draft.payment_method].hint}
                  </p>
                </div>
                {/* Linking the replacement to the parcel we got wrong is what
                    turns these into a measurable cost instead of a mystery. */}
                {draft.payment_method === "replacement" && (
                  <label className="block font-display text-xs font-bold text-ink-soft">
                    Replacing which order?
                    <select
                      className={inputCls}
                      value={draft.replaces_order_id}
                      onChange={(e) => setDraftField("replaces_order_id", e.target.value)}
                    >
                      <option value="">— not linked —</option>
                      {activeOrders.map((o) => (
                        <option key={o.id} value={o.id}>
                          {o.order_no ?? o.id.slice(0, 8)} · {o.item_name || "order"} · Rs.{" "}
                          {o.total_cod}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <div className="rounded-xl bg-gold/15 px-3 py-2 font-display text-sm font-extrabold text-ink">
                  Courier collects: Rs. {draftCod}
                  {draftPrepaid && (
                    <span className="ml-1 font-bold text-ink-soft">
                      · order value Rs. {draftTotal}{" "}
                      {draft.payment_method === "bank_transfer"
                        ? "(by bank transfer)"
                        : "(our cost)"}
                    </span>
                  )}
                </div>
                <Button
                  tone="frog"
                  onClick={() => void dispatch()}
                  disabled={dispatching || draft.items.length === 0}
                  className="w-full !py-3"
                >
                  {dispatching ? "🚀 Dispatching…" : "🚀 DISPATCH — book & message"}
                </Button>
                {salesAccounts.find((account) => account.id === draft.sales_account_id)?.is_default && (
                  <Button
                    tone="ghost"
                    onClick={() => void dispatch(true)}
                    disabled={dispatching || draft.items.length === 0}
                    className="w-full !py-3"
                  >
                    🛵 Deliver myself, no courier
                  </Button>
                )}
                <p className="text-xs font-semibold leading-snug text-ink-soft">
                  Dispatch books the courier, saves the tracking ID, and marks this chat SHIPPED.
                  The Sinhala confirmation is drafted for you to review &amp; send.
                </p>
              </div>
            )}

            {/* Shipment history for this customer */}
            {activeOrders.length > 0 && (
              <div className="mt-6">
                <h3 className="mb-2 font-display text-xs font-extrabold uppercase tracking-wide text-ink-soft">
                  Shipments for this customer
                </h3>
                {activeOrders.map((o) => {
                  const m = manifests.find((mm) => mm.order_id === o.id);
                  return (
                    <div
                      key={o.id}
                      className="card3d mb-2 p-2.5 font-display text-xs font-bold"
                    >
                      <div className="flex justify-between">
                        <span className="text-ink">Rs. {o.total_cod}</span>
                        <span className="text-ink-soft">{o.order_status}</span>
                      </div>
                      {m && <div className="mt-1 font-mono text-ink-soft">{m.tracking_id}</div>}
                    </div>
                  );
                })}
              </div>
            )}
          </>
        ) : (
          <p className="font-display text-xs font-bold text-ink-soft">
            Open a chat to see order tools.
          </p>
        )}
      </aside>
    </div>
  );
}

function LinkWhatsAppScreen({ qrImage }: { qrImage: string | null }) {
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);

  const resetSession = async () => {
    setResetting(true);
    setResetError(null);
    try {
      const response = await fetch("/api/whatsapp/logout", {
        method: "POST",
        cache: "no-store",
      });
      const data = (await response.json()) as { error?: string };
      if (!response.ok) {
        throw new Error(data.error || "Could not reset the WhatsApp session.");
      }
    } catch (err) {
      setResetError(
        err instanceof Error ? err.message : "Could not reset the WhatsApp session."
      );
    } finally {
      setResetting(false);
    }
  };

  return (
    <div className="flex h-full flex-col items-center justify-center gap-5 p-6 text-center">
      <Froggy mood={qrImage ? "idle" : "thinking"} size={100} />
      <div>
        <h1 className="font-display text-2xl font-extrabold text-ink">
          {qrImage ? "📱 Scan to link WhatsApp" : "⏳ Starting up…"}
        </h1>
        <p className="mt-1 font-display text-sm font-bold text-ink-soft">
          {qrImage
            ? "WhatsApp → Settings → Linked Devices → Link a Device"
            : "Generating a QR code — this only takes a moment."}
        </p>
      </div>
      {qrImage ? (
        // eslint-disable-next-line @next/next/no-img-element -- a live base64 data URI, not a static asset
        <Card className="p-4">
          <img
            src={qrImage}
            alt="Scan with WhatsApp to link this device"
            width={260}
            height={260}
            className="rounded-xl"
          />
        </Card>
      ) : (
        <Card className="flex h-[260px] w-[260px] items-center justify-center p-4">
          <span className="font-display text-sm font-bold text-ink-soft">Loading…</span>
        </Card>
      )}
      {!qrImage && (
        <div className="flex flex-col items-center gap-2">
          <Button
            type="button"
            tone="ghost"
            disabled={resetting}
            onClick={resetSession}
          >
            {resetting ? "Resetting WhatsApp…" : "No QR? Generate a fresh one"}
          </Button>
          {resetError && (
            <p role="alert" className="max-w-md text-xs font-bold text-danger-ink">
              {resetError}
            </p>
          )}
        </div>
      )}
      <p className="font-display text-xs font-bold text-ink-soft">
        This page updates itself automatically — no need to refresh. The QR rotates every ~20s
        until it&apos;s scanned.
      </p>
    </div>
  );
}
