"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { io, type Socket } from "socket.io-client";
import { getWorkerConnection } from "@/lib/worker-client";
import { ActionMenu, type ActionItem } from "./components/action-menu";
import { Button } from "./components/ui";
import { useLogout } from "./logout-button";
import { useTheme } from "./theme-toggle";

const WORKER_URL =
  process.env.NEXT_PUBLIC_WA_WORKER_URL || "http://localhost:3001";

type ConnectionState = "checking" | "connected" | "unlinked" | "offline";

const STATUS: Record<ConnectionState, { short: string; full: string; hint: string; pill: string }> = {
  checking: { short: "Checking", full: "Checking WhatsApp", hint: "One moment…", pill: "" },
  connected: { short: "Connected", full: "WhatsApp connected", hint: "Your account is linked.", pill: "" },
  unlinked: {
    short: "Not linked",
    full: "WhatsApp not linked",
    hint: "Scan the QR code in Workspace to link it.",
    pill: "!border-flame !bg-flame-tint",
  },
  offline: {
    short: "Offline",
    full: "WhatsApp offline",
    hint: "Can't reach the WhatsApp service right now.",
    pill: "!border-danger-ink !bg-danger-bg",
  },
};

/** One socket, two faces: the compact switch below lg, the status menu from lg up. */
export function WhatsAppAccountControl({ signedIn }: { signedIn: boolean }) {
  const router = useRouter();
  const [connection, setConnection] = useState<ConnectionState>("checking");
  const [open, setOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const { dark, toggle: toggleTheme } = useTheme();
  const { busy: loggingOut, logout } = useLogout();
  // Whatever opened the dialog (either face), so closing it gives the focus back.
  const openerRef = useRef<HTMLElement | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  const loadStatus = useCallback(async () => {
    try {
      const response = await fetch("/api/whatsapp/status", {
        cache: "no-store",
      });
      if (!response.ok) throw new Error("Worker unavailable");
      const data = (await response.json()) as { ready?: boolean };
      setConnection(data.ready ? "connected" : "unlinked");
    } catch {
      setConnection("offline");
    }
  }, []);

  useEffect(() => {
    let disposed = false;
    let socket: Socket | null = null;
    const initialStatusTimer = window.setTimeout(loadStatus, 0);
    // When the live Socket.io connection is up, wa:status and disconnect push
    // state transitions immediately; only poll as a fallback when hidden tabs
    // return or the socket isn't connected.
    const statusPoll = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      if (socket?.connected) return;
      void loadStatus();
    }, 15_000);
    getWorkerConnection().then(({ token, tenantId }) => {
      if (disposed) return;
      socket = io(WORKER_URL, {
        transports: ["websocket", "polling"],
        auth: { token },
        path: `/t/${tenantId}/socket.io`,
      });
      socket.on("connect", loadStatus);
      socket.on("disconnect", () => setConnection("offline"));
      socket.on("wa:status", ({ ready }: { ready: boolean }) =>
        setConnection(ready ? "connected" : "unlinked")
      );
    }).catch(() => setConnection("offline"));
    return () => {
      disposed = true;
      window.clearTimeout(initialStatusTimer);
      window.clearInterval(statusPoll);
      socket?.disconnect();
    };
  }, [loadStatus]);

  useEffect(() => {
    if (!open) return;

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    cancelRef.current?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !submitting) {
        setOpen(false);
        openerRef.current?.focus();
        return;
      }
      if (event.key !== "Tab") return;

      const focusable = dialogRef.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])'
      );
      if (!focusable?.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, submitting]);

  const openDialog = () => {
    openerRef.current = document.activeElement as HTMLElement | null;
    setError(null);
    setOpen(true);
  };

  const closeDialog = () => {
    if (submitting) return;
    setOpen(false);
    setError(null);
    openerRef.current?.focus();
  };

  const switchAccount = async () => {
    setSubmitting(true);
    setError(null);
    try {
      const response = await fetch("/api/whatsapp/logout", {
        method: "POST",
        cache: "no-store",
      });
      const data = (await response.json()) as { error?: string };
      if (!response.ok) {
        throw new Error(data.error || "Could not log out this WhatsApp account.");
      }
      setConnection("unlinked");
      setOpen(false);
      router.push("/");
      router.refresh();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Could not log out this WhatsApp account. Please try again."
      );
    } finally {
      setSubmitting(false);
    }
  };

  const connected = connection === "connected";
  const status = STATUS[connection];
  const stateLabel = status.full;

  const items: ActionItem[] = [
    ...(connected
      ? [{ key: "switch", icon: "🔄", label: "Switch WhatsApp account", onSelect: openDialog }]
      : []),
    { key: "theme", icon: dark ? "☀️" : "🌙", label: dark ? "Day mode" : "Night mode", onSelect: toggleTheme },
    ...(signedIn
      ? [{
          key: "logout",
          icon: "🚪",
          label: loggingOut ? "Logging out…" : "Log out",
          hint: "Leave this workspace",
          disabled: loggingOut,
          divider: true,
          onSelect: logout,
        }]
      : []),
  ];

  return (
    <>
      <div
        className="flex h-11 min-w-0 items-stretch overflow-hidden rounded-xl border-2 border-cardline bg-surface sm:h-9 lg:hidden"
        aria-label={stateLabel}
      >
        <span className="flex min-w-0 items-center gap-2 px-2.5">
          <span
            aria-hidden="true"
            className={
              "h-2.5 w-2.5 shrink-0 rounded-full border-2 border-surface shadow-[0_0_0_1px_var(--color-cardline)] " +
              (connected
                ? "bg-frog shadow-[0_0_0_1px_var(--color-frog-edge),0_0_8px_rgba(88,204,2,0.55)]"
                : connection === "checking"
                  ? "animate-pulse bg-gold"
                  : "bg-ink-soft")
            }
          />
        </span>
        <button
          type="button"
          disabled={!connected}
          onClick={(event) => {
            event.currentTarget.focus(); // Safari does not focus a clicked button
            openDialog();
          }}
          aria-label={
            connected
              ? "Switch WhatsApp account"
              : `${stateLabel}; account switching is unavailable`
          }
          title={connected ? "Switch WhatsApp account" : stateLabel}
          className="border-l-2 border-cardline px-2.5 font-display text-xs font-extrabold text-frog-dark transition hover:bg-pond focus-visible:outline-2 focus-visible:outline-offset-[-3px] focus-visible:outline-frog disabled:cursor-not-allowed disabled:text-ink-soft disabled:opacity-70"
        >
          <span className="text-base leading-none" aria-hidden="true">
            ↪
          </span>
        </button>
      </div>

      <div className="hidden lg:block">
        <ActionMenu
          label={`${stateLabel}. Account menu`}
          title="Account"
          items={items}
          className={`h-11 !rounded-xl !border-2 ${status.pill}`}
          header={
            <div className="mb-1 border-b-2 border-cardline/60 px-3 pb-2.5 pt-1.5">
              <p className="font-display text-sm font-extrabold text-ink">{stateLabel}</p>
              <p className="text-xs font-semibold text-ink-soft">{status.hint}</p>
            </div>
          }
        >
          <span className="flex items-center gap-2 whitespace-nowrap px-2.5 text-sm tracking-normal">
            <StatusMark connection={connection} />
            {status.short}
            <svg viewBox="0 0 12 8" className="h-2 w-3 shrink-0" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M1.5 1.5 6 6l4.5-4.5" />
            </svg>
          </span>
        </ActionMenu>
      </div>

      {open &&
        createPortal(
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-ink/45 p-4 backdrop-blur-[2px]"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) closeDialog();
            }}
          >
            <div
              ref={dialogRef}
              role="dialog"
              aria-modal="true"
              aria-labelledby="switch-whatsapp-title"
              aria-describedby="switch-whatsapp-description"
              className="card3d w-full max-w-md animate-pop bg-surface p-5 shadow-[0_24px_70px_rgba(63,58,52,0.28)] sm:p-6"
            >
              <div className="mb-4 flex items-start gap-3">
                <span
                  aria-hidden="true"
                  className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border-2 border-flame bg-flame-tint text-xl"
                >
                  ↪
                </span>
                <div>
                  <h2
                    id="switch-whatsapp-title"
                    className="font-display text-xl font-extrabold leading-tight text-ink"
                  >
                    Switch WhatsApp account?
                  </h2>
                  <p
                    id="switch-whatsapp-description"
                    className="mt-1.5 text-sm font-semibold leading-relaxed text-ink-soft"
                  >
                    This logs out the current linked device. The QR linking
                    screen appears next so you can connect another account.
                    Saved orders, customers, and chat history stay in this
                    dashboard.
                  </p>
                </div>
              </div>

              {error && (
                <p
                  role="alert"
                  className="mb-4 rounded-xl border-2 border-danger-line bg-danger-bg px-3 py-2.5 text-sm font-bold text-danger-ink"
                >
                  {error}
                </p>
              )}

              <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                <Button
                  ref={cancelRef}
                  type="button"
                  tone="ghost"
                  disabled={submitting}
                  onClick={closeDialog}
                  className="w-full sm:w-auto"
                >
                  Keep current account
                </Button>
                <Button
                  type="button"
                  tone="flame"
                  disabled={submitting}
                  onClick={switchAccount}
                  className="w-full sm:w-auto"
                >
                  {submitting ? "Logging out…" : "Log out & switch"}
                </Button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </>
  );
}

/** The status dot. Trouble gets a "!" so it does not rest on colour. */
function StatusMark({ connection }: { connection: ConnectionState }) {
  if (connection === "offline" || connection === "unlinked") {
    return (
      <span
        className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-xs leading-none text-surface ${connection === "offline" ? "bg-danger-ink" : "bg-flame-dark"}`}
      >
        !
      </span>
    );
  }
  return (
    <span
      className={`h-2.5 w-2.5 shrink-0 rounded-full ${connection === "connected" ? "bg-frog" : "animate-pulse bg-gold"}`}
    />
  );
}
