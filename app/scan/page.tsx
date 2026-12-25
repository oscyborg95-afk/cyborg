"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../components/ui";
import { scanTime } from "@/lib/parcel-scan-policy";
import type { CourierCheck, ScanBoard, ScanResult } from "@/lib/parcel-scan";

// Packing-table scanner. Point the phone at a packed parcel's label: the
// waybill barcode is checked against the order and the parcel is stamped
// "scanned & shipped". Green = fine, amber = read the warning, red = take the
// parcel out (cancelled, old label, unknown).

// ---- Barcode reading ---------------------------------------------------------

interface DetectedBarcode {
  rawValue: string;
}
interface BarcodeDetectorLike {
  detect(source: HTMLVideoElement): Promise<DetectedBarcode[]>;
}
interface BarcodeDetectorCtor {
  new (options?: { formats?: string[] }): BarcodeDetectorLike;
  getSupportedFormats?: () => Promise<string[]>;
}

type CameraState = "off" | "starting" | "on" | "denied" | "no-camera" | "error";

// Our labels are Code-128; the rest are accepted so a courier sticker or a
// typed QR can still be looked up.
const NATIVE_FORMATS = ["code_128", "code_39", "ean_13", "qr_code"];
// The same value must be read twice within this window before it counts, so a
// half-seen or blurred barcode can never be accepted from one frame.
const CONFIRM_WINDOW_MS = 1200;
// After a label is accepted, the same label is ignored for this long while it
// is still in front of the camera.
const SAME_CODE_COOLDOWN_MS = 6000;
const NATIVE_INTERVAL_MS = 90;

function useBarcodeScanner(onCode: (code: string) => void) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [state, setState] = useState<CameraState>("off");
  const [engine, setEngine] = useState<"native" | "zxing" | null>(null);
  const [torch, setTorch] = useState<{ supported: boolean; on: boolean }>({ supported: false, on: false });
  const [message, setMessage] = useState<string | null>(null);
  const stopRef = useRef<(() => void) | null>(null);
  const trackRef = useRef<MediaStreamTrack | null>(null);
  const onCodeRef = useRef(onCode);
  const candidate = useRef<{ code: string; at: number; hits: number }>({ code: "", at: 0, hits: 0 });

  useEffect(() => {
    onCodeRef.current = onCode;
  }, [onCode]);

  const handleRaw = useCallback((raw: string) => {
    const code = raw.trim();
    if (!code) return;
    const now = Date.now();
    const c = candidate.current;
    if (c.code === code && now - c.at < CONFIRM_WINDOW_MS) {
      c.hits += 1;
    } else {
      c.code = code;
      c.hits = 1;
    }
    c.at = now;
    if (c.hits === 2) onCodeRef.current(code);
  }, []);

  const stop = useCallback(() => {
    stopRef.current?.();
    stopRef.current = null;
    trackRef.current = null;
    setTorch({ supported: false, on: false });
    setState((s) => (s === "on" || s === "starting" ? "off" : s));
  }, []);

  const start = useCallback(async () => {
    const video = videoRef.current;
    if (!video) return;
    stopRef.current?.();
    setMessage(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setState("no-camera");
      setMessage("This browser can't use the camera. Open the app in Chrome, or type the waybill below.");
      return;
    }
    setState("starting");
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } },
      });
    } catch (err) {
      const name = err instanceof DOMException ? err.name : "";
      if (name === "NotAllowedError" || name === "SecurityError") {
        setState("denied");
        setMessage("Camera access is blocked. Allow the camera for this site in the browser settings, then tap Start again.");
      } else if (name === "NotFoundError" || name === "OverconstrainedError") {
        setState("no-camera");
        setMessage("No camera was found. Type the waybill below instead.");
      } else {
        setState("error");
        setMessage("The camera didn't start. Close other apps using it and tap Start again.");
      }
      return;
    }

    const track = stream.getVideoTracks()[0];
    trackRef.current = track;
    // Keep refocusing as parcels move closer and further away.
    try {
      await track.applyConstraints({ advanced: [{ focusMode: "continuous" } as MediaTrackConstraintSet] });
    } catch {
      /* not every camera supports it */
    }
    const caps = (track.getCapabilities?.() ?? {}) as MediaTrackCapabilities & { torch?: boolean };
    setTorch({ supported: Boolean(caps.torch), on: false });

    video.srcObject = stream;
    video.setAttribute("playsinline", "true");
    video.muted = true;
    try {
      await video.play();
    } catch {
      /* autoplay can need a gesture; Start was one */
    }

    let cancelled = false;
    const stopStream = () => {
      cancelled = true;
      stream.getTracks().forEach((t) => t.stop());
      video.srcObject = null;
    };

    // Chrome on Android reads barcodes natively and fast. Everything else
    // (iPhone Safari, Firefox) falls back to ZXing.
    const Detector = (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
    let nativeFormats: string[] = [];
    if (Detector) {
      try {
        const supported = (await Detector.getSupportedFormats?.()) ?? [];
        nativeFormats = NATIVE_FORMATS.filter((f) => supported.includes(f));
      } catch {
        nativeFormats = [];
      }
    }

    if (Detector && nativeFormats.includes("code_128")) {
      const detector = new Detector({ formats: nativeFormats });
      let timer = 0;
      const tick = async () => {
        if (cancelled) return;
        if (video.readyState >= 2) {
          try {
            const found = await detector.detect(video);
            for (const b of found) handleRaw(b.rawValue);
          } catch {
            /* a frame that couldn't be read */
          }
        }
        if (!cancelled) timer = window.setTimeout(tick, NATIVE_INTERVAL_MS);
      };
      void tick();
      stopRef.current = () => {
        window.clearTimeout(timer);
        stopStream();
      };
      setEngine("native");
    } else {
      try {
        const [{ BrowserMultiFormatReader }, { BarcodeFormat, DecodeHintType }] = await Promise.all([
          import("@zxing/browser"),
          import("@zxing/library"),
        ]);
        const hints = new Map();
        hints.set(DecodeHintType.POSSIBLE_FORMATS, [
          BarcodeFormat.CODE_128,
          BarcodeFormat.CODE_39,
          BarcodeFormat.EAN_13,
          BarcodeFormat.QR_CODE,
        ]);
        hints.set(DecodeHintType.TRY_HARDER, true);
        const reader = new BrowserMultiFormatReader(hints, {
          delayBetweenScanAttempts: 60,
          delayBetweenScanSuccess: 150,
        });
        const controls = await reader.decodeFromVideoElement(video, (result) => {
          if (result && !cancelled) handleRaw(result.getText());
        });
        stopRef.current = () => {
          controls.stop();
          stopStream();
        };
        setEngine("zxing");
      } catch {
        stopStream();
        setState("error");
        setMessage("The barcode reader didn't load. Check the connection and tap Start again.");
        return;
      }
    }
    if (cancelled) return;
    setState("on");
  }, [handleRaw]);

  const toggleTorch = useCallback(async () => {
    const track = trackRef.current;
    if (!track) return;
    const next = !torch.on;
    try {
      await track.applyConstraints({ advanced: [{ torch: next } as MediaTrackConstraintSet] });
      setTorch((t) => ({ ...t, on: next }));
    } catch {
      setTorch({ supported: false, on: false });
    }
  }, [torch.on]);

  useEffect(() => () => stopRef.current?.(), []);

  return { videoRef, state, engine, torch, message, start, stop, toggleTorch };
}

// ---- Feedback -----------------------------------------------------------------

type Tone = "ok" | "warn" | "stop";

function useFeedback() {
  const ctxRef = useRef<AudioContext | null>(null);

  // Must run from a tap: browsers keep audio locked until then.
  const unlock = useCallback(() => {
    try {
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctx) return;
      ctxRef.current ??= new Ctx();
      void ctxRef.current.resume();
    } catch {
      /* no audio: vibration and colour still work */
    }
  }, []);

  const play = useCallback((tone: Tone) => {
    const pattern = tone === "ok" ? [70] : tone === "warn" ? [90, 70, 90] : [350, 120, 350];
    try {
      navigator.vibrate?.(pattern);
    } catch {
      /* not on iPhone */
    }
    const ctx = ctxRef.current;
    if (!ctx) return;
    const beeps: Array<[number, number, number, OscillatorType]> =
      tone === "ok"
        ? [[1320, 0, 0.09, "sine"]]
        : tone === "warn"
          ? [[880, 0, 0.1, "square"], [880, 0.16, 0.1, "square"]]
          : [[196, 0, 0.32, "sawtooth"], [147, 0.42, 0.45, "sawtooth"]];
    const t0 = ctx.currentTime;
    for (const [freq, at, len, type] of beeps) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t0 + at);
      gain.gain.exponentialRampToValueAtTime(tone === "ok" ? 0.35 : 0.25, t0 + at + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + at + len);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t0 + at);
      osc.stop(t0 + at + len + 0.02);
    }
  }, []);

  return { unlock, play };
}

// Keep the screen awake while scanning a pile of parcels.
function useWakeLock(active: boolean) {
  useEffect(() => {
    if (!active) return;
    type Sentinel = { release: () => Promise<void> };
    const nav = navigator as unknown as { wakeLock?: { request: (t: "screen") => Promise<Sentinel> } };
    if (!nav.wakeLock) return;
    let sentinel: Sentinel | null = null;
    let disposed = false;
    const acquire = () => {
      if (document.visibilityState !== "visible") return;
      nav.wakeLock!
        .request("screen")
        .then((s) => {
          if (disposed) void s.release();
          else sentinel = s;
        })
        .catch(() => {});
    };
    acquire();
    document.addEventListener("visibilitychange", acquire);
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", acquire);
      void sentinel?.release().catch(() => {});
    };
  }, [active]);
}

// ---- Page ---------------------------------------------------------------------

const TONE_STYLE: Record<Tone, { box: string; icon: string }> = {
  ok: { box: "border-frog-edge bg-frog text-on-bright", icon: "✅" },
  warn: { box: "border-flame-edge bg-flame text-on-bright", icon: "⚠️" },
  stop: { box: "border-red-900 bg-red-600 text-white", icon: "⛔" },
};

const VERDICT_ICON: Record<string, string> = {
  shipped: "✅",
  already_scanned: "⚠️",
  do_not_ship: "⛔",
  unknown: "❓",
  undone: "↩️",
  courier_missing: "🚫",
};

function CourierLine({ check, onRetry }: { check: CourierCheck | "checking"; onRetry?: () => void }) {
  if (check === "checking") {
    return <p className="mt-3 rounded-lg bg-black/15 px-3 py-2 text-sm font-bold">🔎 Checking Trans Express…</p>;
  }
  if (check.state === "found") {
    return (
      <p className="mt-3 rounded-lg bg-black/15 px-3 py-2 text-sm font-extrabold">
        🚚 Trans Express has this waybill{check.status ? ` · ${check.status}` : ""}
      </p>
    );
  }
  if (check.state === "missing") {
    return (
      <p className="mt-3 rounded-lg bg-black/25 px-3 py-2 text-sm font-extrabold">
        🚫 Trans Express doesn&apos;t have this waybill{check.unstamped ? " — taken off the shipped list" : ""}
      </p>
    );
  }
  if (check.state === "unreachable") {
    return (
      <p className="mt-3 flex flex-wrap items-center gap-2 rounded-lg bg-black/20 px-3 py-2 text-sm font-extrabold">
        ⚠️ Couldn&apos;t reach Trans Express to confirm this waybill.
        {onRetry && (
          <button type="button" onClick={onRetry} className="underline">
            Check again
          </button>
        )}
      </p>
    );
  }
  return null;
}

function rs(n: number) {
  return `Rs. ${Number(n || 0).toLocaleString("en-LK")}`;
}

interface ShownResult {
  key: number;
  result?: ScanResult;
  error?: string;
  code: string;
}

export default function ScanPage() {
  const [board, setBoard] = useState<ScanBoard | null>(null);
  const [boardError, setBoardError] = useState<string | null>(null);
  const [days, setDays] = useState(3);
  const [shown, setShown] = useState<ShownResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [typed, setTyped] = useState("");
  const [showList, setShowList] = useState(false);
  const [sessionCount, setSessionCount] = useState(0);
  const [undoing, setUndoing] = useState<string | null>(null);
  const [remindersDue, setRemindersDue] = useState(0);
  // Trans Express's answer for each shown result, by result key.
  const [courier, setCourier] = useState<Record<number, CourierCheck | "checking">>({});
  const busyRef = useRef(false);
  const lastAccepted = useRef<{ code: string; at: number }>({ code: "", at: 0 });
  // A red result holds the scanner until the packer taps OK, so it can't be
  // missed while the next parcel is already under the camera.
  const holdRef = useRef(false);
  const keyRef = useRef(0);
  const { unlock, play } = useFeedback();

  const loadBoard = useCallback(async (d: number) => {
    try {
      const res = await fetch(`/api/scan?days=${d}`, { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not load the scan list");
      setBoard(data);
      setBoardError(null);
    } catch (err) {
      setBoardError(err instanceof Error ? err.message : "Could not load the scan list");
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadBoard(days);
  }, [days, loadBoard]);

  useEffect(() => {
    fetch("/api/reminders", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => setRemindersDue(Number(data?.due) || 0))
      .catch(() => {});
  }, []);

  // Ask Trans Express whether it really has this waybill. A missing waybill
  // turns the parcel red (and the server takes the shipped stamp back), even if
  // the packer has already moved on to the next parcel.
  const checkCourier = useCallback(
    async (key: number, result: ScanResult) => {
      const order = result.order;
      if (!order?.tracking_id) return;
      setCourier((c) => ({ ...c, [key]: "checking" }));
      let check: CourierCheck = { state: "unreachable" };
      try {
        const res = await fetch("/api/scan/courier", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ order_id: order.id }),
        });
        if (res.ok) check = (await res.json()) as CourierCheck;
      } catch {
        /* stays unreachable */
      }
      setCourier((c) => ({ ...c, [key]: check }));
      if (check.state !== "missing") return;
      play("stop");
      holdRef.current = true;
      if (check.unstamped && result.verdict === "shipped") setSessionCount((n) => Math.max(0, n - 1));
      const redKey = ++keyRef.current;
      setCourier((c) => ({ ...c, [redKey]: check }));
      setShown({
        key: redKey,
        code: result.code,
        result: {
          ...result,
          verdict: "do_not_ship",
          tone: "stop",
          mark: false,
          headline: "Not at Trans Express — don't ship",
          detail:
            `${order.order_no ?? "This order"} · ${order.tracking_id} isn't in Trans Express's system, ` +
            "so they won't accept this parcel. Take it out and rebook it, or ask Trans Express.",
        },
      });
      void loadBoard(days);
    },
    [days, loadBoard, play]
  );

  const submit = useCallback(
    async (rawCode: string, source: "camera" | "typed") => {
      const code = rawCode.trim();
      if (!code || busyRef.current) return;
      if (source === "camera") {
        if (holdRef.current) return;
        const now = Date.now();
        if (lastAccepted.current.code === code && now - lastAccepted.current.at < SAME_CODE_COOLDOWN_MS) return;
        lastAccepted.current = { code, at: now };
      }
      busyRef.current = true;
      setBusy(true);
      const key = ++keyRef.current;
      try {
        const res = await fetch("/api/scan", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || "The scan didn't save. Scan it again.");
        const result = data as ScanResult;
        play(result.tone);
        if (result.tone === "stop") holdRef.current = true;
        if (result.verdict === "shipped") setSessionCount((n) => n + 1);
        setShown({ key, result, code });
        void loadBoard(days);
        if (result.verdict === "shipped" || result.verdict === "already_scanned") void checkCourier(key, result);
      } catch (err) {
        play("stop");
        holdRef.current = true;
        // Let the same label be scanned again straight away.
        lastAccepted.current = { code: "", at: 0 };
        setShown({ key, code, error: err instanceof Error ? err.message : "The scan didn't save. Scan it again." });
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [checkCourier, days, loadBoard, play]
  );

  const {
    videoRef,
    state: cameraState,
    torch,
    message: cameraMessage,
    start: startCamera,
    stop: stopCamera,
    toggleTorch,
  } = useBarcodeScanner(useCallback((code: string) => void submit(code, "camera"), [submit]));
  const cameraOn = cameraState === "on" || cameraState === "starting";
  useWakeLock(cameraOn);

  // Stop the camera when the app goes to the background; start it again on return.
  const resumeRef = useRef(false);
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        resumeRef.current = cameraState === "on";
        if (resumeRef.current) stopCamera();
      } else if (resumeRef.current) {
        resumeRef.current = false;
        void startCamera();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [cameraState, startCamera, stopCamera]);

  const dismiss = () => {
    holdRef.current = false;
    setShown(null);
  };

  const undo = async (orderId: string) => {
    setUndoing(orderId);
    try {
      const res = await fetch("/api/scan/undo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ order_id: orderId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not undo");
      setSessionCount((n) => Math.max(0, n - 1));
      if (shown?.result?.order?.id === orderId) dismiss();
      lastAccepted.current = { code: "", at: 0 };
      await loadBoard(days);
    } catch (err) {
      setBoardError(err instanceof Error ? err.message : "Could not undo");
    } finally {
      setUndoing(null);
    }
  };

  // Bring each new result on screen above the bottom menu.
  const resultRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (shown) resultRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [shown]);

  const r = shown?.result;
  const tone: Tone = shown?.error ? "stop" : (r?.tone ?? "ok");
  const style = TONE_STYLE[tone];

  return (
    <main className="mx-auto min-w-0 max-w-xl space-y-4 p-3 pb-28 sm:p-6 sm:pb-6">
      <header className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="font-display text-2xl font-extrabold text-ink">📷 Scan parcels</h1>
          {!cameraOn && (
            <p className="font-display text-sm font-bold leading-snug text-ink-soft">
              Scan each packed parcel&apos;s label. Green means it&apos;s booked and now marked shipped.
            </p>
          )}
        </div>
        {remindersDue > 0 && (
          <Link
            href="/reminders"
            className="shrink-0 rounded-full bg-flame px-3 py-1.5 font-display text-sm font-extrabold text-on-bright"
          >
            ⏰ {remindersDue} due
          </Link>
        )}
      </header>

      {/* Counters */}
      <div className="grid grid-cols-3 gap-2 text-center">
        <div className="card3d px-2 py-2">
          <div className="font-display text-2xl font-extrabold text-frog-dark">{board?.scanned_today ?? "–"}</div>
          <div className="text-xs font-bold text-ink-soft">shipped today</div>
        </div>
        <button type="button" onClick={() => setShowList((v) => !v)} className="card3d px-2 py-2">
          <div className="font-display text-2xl font-extrabold text-flame-dark">{board?.to_scan.length ?? "–"}</div>
          <div className="text-xs font-bold text-ink-soft">still to scan ▾</div>
        </button>
        <div className="card3d px-2 py-2">
          <div className="font-display text-2xl font-extrabold text-sky-dark">{sessionCount}</div>
          <div className="text-xs font-bold text-ink-soft">this session</div>
        </div>
      </div>

      {/* Camera */}
      <div className="relative overflow-hidden rounded-2xl border-2 border-cardline bg-black">
        <video
          ref={videoRef}
          className={`block aspect-[16/10] w-full object-cover ${cameraOn ? "" : "opacity-0"}`}
          playsInline
          muted
          autoPlay
        />
        {cameraOn && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <div className="h-[34%] w-[86%] rounded-xl border-4 border-white/80 shadow-[0_0_0_9999px_rgba(0,0,0,0.28)]" />
            <div className="absolute h-0.5 w-[80%] animate-pulse bg-red-500/80" />
          </div>
        )}
        {!cameraOn && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-4 text-center">
            <Button
              tone="frog"
              className="min-h-14 px-8 text-lg"
              onClick={() => {
                unlock();
                void startCamera();
              }}
            >
              📷 Start scanning
            </Button>
            {cameraMessage && <p className="text-sm font-bold text-white">{cameraMessage}</p>}
          </div>
        )}
        {cameraOn && (
          <div className="absolute bottom-2 left-2 right-2 flex items-center justify-between gap-2">
            <span className="rounded-full bg-black/60 px-3 py-1 text-xs font-bold text-white">
              {cameraState === "starting" ? "Starting camera…" : busy ? "Checking…" : "Hold the barcode inside the box"}
            </span>
            <div className="flex gap-2">
              {torch.supported && (
                <button
                  type="button"
                  onClick={() => void toggleTorch()}
                  className="rounded-full bg-black/60 px-3 py-1 text-sm font-bold text-white"
                >
                  {torch.on ? "🔦 Off" : "🔦 Light"}
                </button>
              )}
              <button
                type="button"
                onClick={stopCamera}
                className="rounded-full bg-black/60 px-3 py-1 text-sm font-bold text-white"
              >
                ■ Stop
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Result */}
      {shown && (
        <div
          key={shown.key}
          ref={resultRef}
          className={`scroll-mb-24 rounded-2xl border-b-4 p-4 shadow-lg ${style.box}`}
          role="status"
          aria-live="assertive"
        >
          <div className="flex items-start gap-3">
            <div className="text-4xl leading-none">{style.icon}</div>
            <div className="min-w-0 flex-1">
              <div className="font-display text-2xl font-extrabold leading-tight">
                {shown.error ? "Not saved — scan again" : r!.headline}
              </div>
              <div className="mt-1 text-sm font-bold opacity-95">{shown.error ?? r!.detail}</div>
              <div className="mt-1 font-mono text-xs opacity-80">{r?.code ?? shown.code}</div>
            </div>
          </div>

          {r?.order && (
            <div className="mt-3 rounded-xl bg-white/15 p-3 text-sm font-bold">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                <span className="font-display text-lg">{r.order.order_no ?? "Order"}</span>
                <span className="font-mono">{r.order.tracking_id ?? "no waybill"}</span>
              </div>
              <div>
                {r.order.customer_name} · {r.order.city || r.order.district}
              </div>
              <div className="opacity-90">{r.order.item_summary}</div>
              <div>
                {r.order.payment_method === "bank_transfer"
                  ? "Paid by bank transfer — Rs. 0 to collect"
                  : r.order.payment_method === "replacement"
                    ? "Replacement — Rs. 0 to collect"
                    : `COD ${rs(r.order.total_cod)}`}
              </div>
            </div>
          )}

          {courier[shown.key] && (
            <CourierLine
              check={courier[shown.key]}
              onRetry={r && r.tone !== "stop" ? () => void checkCourier(shown.key, r) : undefined}
            />
          )}

          {r && r.warnings.length > 0 && (
            <ul className="mt-3 space-y-1.5">
              {r.warnings.map((w, i) => (
                <li key={i} className="rounded-lg bg-black/20 px-3 py-2 text-sm font-extrabold">
                  {w}
                </li>
              ))}
            </ul>
          )}

          <div className="mt-3 flex flex-wrap gap-2">
            {(tone !== "ok" || !cameraOn) && (
              <button
                type="button"
                onClick={dismiss}
                className="min-h-11 flex-1 rounded-xl bg-white px-4 font-display text-base font-extrabold text-ink"
              >
                {tone === "stop" ? "OK — set it aside" : "OK"}
              </button>
            )}
            {r?.verdict === "shipped" && r.order && (
              <button
                type="button"
                disabled={undoing === r.order.id}
                onClick={() => void undo(r.order!.id)}
                className="min-h-11 rounded-xl bg-black/25 px-4 text-sm font-extrabold"
              >
                {undoing === r.order.id ? "Undoing…" : "↩️ Undo"}
              </button>
            )}
            {r?.order && (
              <Link
                href={`/orders/${r.order.id}`}
                className="flex min-h-11 items-center rounded-xl bg-black/25 px-4 text-sm font-extrabold"
              >
                Open order
              </Link>
            )}
          </div>
        </div>
      )}

      {/* Typed or scanner-gun entry */}
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          unlock();
          const code = typed;
          setTyped("");
          holdRef.current = false;
          void submit(code, "typed");
        }}
      >
        <input
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          placeholder="Type a waybill or order no. (BEE08121 / DC-3542)"
          autoCapitalize="characters"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="go"
          className="min-h-12 min-w-0 flex-1 rounded-xl border-2 border-cardline bg-surface px-3 font-mono text-base font-bold text-ink"
        />
        <Button tone="sky" type="submit" disabled={busy || !typed.trim()} className="min-h-12 px-4">
          Check
        </Button>
      </form>

      {boardError && (
        <p className="rounded-xl border-2 border-danger-line bg-danger-bg p-3 text-sm font-bold text-danger-ink">{boardError}</p>
      )}

      {/* Still to scan */}
      {showList && board && (
        <section className="card3d space-y-2 p-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-display text-lg font-extrabold text-ink">Still to scan ({board.to_scan.length})</h2>
            <select
              value={days}
              onChange={(e) => setDays(Number(e.target.value))}
              className="rounded-lg border-2 border-cardline bg-surface px-2 py-1 text-sm font-bold text-ink"
            >
              <option value={1}>Booked last 24 h</option>
              <option value={3}>Last 3 days</option>
              <option value={7}>Last 7 days</option>
              <option value={14}>Last 14 days</option>
            </select>
          </div>
          <p className="text-xs font-bold text-ink-soft">
            Booked, the courier hasn&apos;t picked them up, and not scanned yet. Anything left here when you finish
            packing is missing from the pile.
          </p>
          {board.to_scan.length === 0 ? (
            <p className="py-2 text-center font-bold text-frog-dark">🎉 Everything booked has been scanned.</p>
          ) : (
            <ul className="divide-y divide-cardline">
              {board.to_scan.map((o) => (
                <li key={o.id} className="flex items-center justify-between gap-2 py-2 text-sm">
                  <div className="min-w-0">
                    <div className="font-bold text-ink">
                      {o.order_no ?? "—"} · {o.customer_name}
                    </div>
                    <div className="truncate text-xs text-ink-soft">
                      {o.city} · booked {scanTime(o.booked_at)}
                      {o.invoice_printed_at ? "" : " · not printed"}
                    </div>
                  </div>
                  <span className="shrink-0 font-mono text-xs font-bold text-ink">{o.tracking_id}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {/* Today's log */}
      {board && board.recent.length > 0 && (
        <section className="card3d space-y-1 p-3">
          <h2 className="font-display text-lg font-extrabold text-ink">Today&apos;s scans</h2>
          <ul className="divide-y divide-cardline">
            {board.recent.map((s) => (
              <li key={s.id} className="flex items-center justify-between gap-2 py-1.5 text-sm">
                <span className="min-w-0 truncate font-bold text-ink">
                  {VERDICT_ICON[s.verdict] ?? "•"} {s.order_no ?? s.code}
                  {s.customer_name ? ` · ${s.customer_name}` : ""}
                </span>
                <span className="shrink-0 text-xs text-ink-soft">{scanTime(s.created_at)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </main>
  );
}
