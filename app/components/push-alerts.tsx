"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "./ui";

type State = "checking" | "off" | "on" | "blocked" | "install" | "unsupported";

function keyBytes(base64: string): Uint8Array<ArrayBuffer> {
  const raw = atob((base64 + "=".repeat((4 - (base64.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

async function save(subscription: PushSubscription, test: boolean) {
  const res = await fetch("/api/push", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ subscription, test }),
  });
  if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error || "Could not turn on alerts. Try again.");
}

// Turns on phone alerts for this device, and sends one straight away so the
// owner knows it works before relying on it.
export function PushAlerts() {
  const [state, setState] = useState<State>("checking");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const check = useCallback(async (): Promise<State> => {
    if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
      // Safari on iPhone only offers alerts to an app on the Home Screen.
      return /iPhone|iPad/.test(navigator.userAgent) ? "install" : "unsupported";
    }
    if (Notification.permission === "denied") return "blocked";
    const registration = await navigator.serviceWorker.getRegistration();
    const subscription = await registration?.pushManager.getSubscription();
    if (!subscription || Notification.permission !== "granted") return "off";
    // The server may have lost this device; saving again is harmless.
    await save(subscription, false).catch(() => {});
    return "on";
  }, []);

  useEffect(() => {
    let live = true;
    check()
      .catch((): State => "off")
      .then((next) => live && setState(next));
    return () => {
      live = false;
    };
  }, [check]);

  async function turnOn() {
    setBusy(true);
    setMessage(null);
    try {
      if ((await Notification.requestPermission()) !== "granted") {
        setState(Notification.permission === "denied" ? "blocked" : "off");
        return;
      }
      await navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" });
      const registration = await navigator.serviceWorker.ready;
      const res = await fetch("/api/push", { cache: "no-store" });
      const data = (await res.json()) as { publicKey?: string; error?: string };
      if (!data.publicKey) throw new Error(data.error || "Could not turn on alerts. Try again.");
      // One left from older keys would block a new subscription.
      await (await registration.pushManager.getSubscription())?.unsubscribe();
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: keyBytes(data.publicKey),
      });
      setState("on");
      await save(subscription, true);
      setMessage({ ok: true, text: "Test alert sent. It should pop up now." });
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : "Could not turn on alerts. Try again." });
    } finally {
      setBusy(false);
    }
  }

  async function test() {
    setBusy(true);
    setMessage(null);
    try {
      const subscription = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
      if (!subscription) return setState("off");
      await save(subscription, true);
      setMessage({ ok: true, text: "Test alert sent. It should pop up now." });
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : "The test alert didn't go through." });
    } finally {
      setBusy(false);
    }
  }

  async function turnOff() {
    setBusy(true);
    setMessage(null);
    try {
      const subscription = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
      if (subscription) {
        await fetch("/api/push", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ endpoint: subscription.endpoint }),
        });
        await subscription.unsubscribe();
      }
      setState("off");
    } catch {
      setMessage({ ok: false, text: "Could not turn off alerts. Try again." });
    } finally {
      setBusy(false);
    }
  }

  if (state === "checking") return null;
  const note = message && (
    <p role="status" className={`mt-2 text-sm font-bold ${message.ok ? "text-frog-dark" : "text-danger-ink"}`}>
      {message.text}
    </p>
  );

  if (state === "on") {
    return (
      <div className="px-1 text-sm font-bold text-ink-soft">
        <div className="flex flex-wrap items-center gap-x-4">
          <span>🔔 Alerts are on for this device.</span>
          <button type="button" disabled={busy} onClick={() => void test()} className="min-h-11 text-sky-dark underline">
            Send a test
          </button>
          <button type="button" disabled={busy} onClick={() => void turnOff()} className="min-h-11 underline">
            Turn off
          </button>
        </div>
        {note}
      </div>
    );
  }

  return (
    <section className="rounded-2xl border-2 border-gold bg-gold/15 p-4">
      <h2 className="font-display text-base font-extrabold text-ink">🔕 Alerts are off on this device</h2>
      <p className="mt-1 text-sm font-semibold text-ink">
        {state === "blocked"
          ? "Notifications are blocked for this app. Allow them in your phone's settings for this app or browser, then open this page again."
          : state === "install"
            ? "On iPhone, first add the app to your Home Screen: tap Share, then “Add to Home Screen”. Then open it from there and come back to this page."
            : state === "unsupported"
              ? "This browser can't show alerts. Open this page in Chrome on your phone."
              : "Get a phone alert at 9:15 with the branches to call, and again at 10:30 and 12:00 if any are left."}
      </p>
      {state === "off" && (
        <Button tone="gold" onClick={() => void turnOn()} disabled={busy} className="mt-3 min-h-11 !px-4 !py-2 text-sm">
          {busy ? "Turning on…" : "🔔 Turn on alerts"}
        </Button>
      )}
      {note}
    </section>
  );
}
