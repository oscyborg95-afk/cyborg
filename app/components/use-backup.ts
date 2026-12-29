"use client";

// Download and restore for the Quest page's backup section. Both work in small
// requests, because the host caps one request at about 4.5 MB.

import { useCallback, useEffect, useRef, useState } from "react";
import type { BackupOverview } from "@/lib/backup";
import {
  BACKUP_APP,
  BACKUP_TABLES,
  BACKUP_VERSION,
  chunkRows,
  oldestFirst,
  readBackupFile,
  type BackupFile,
  type BackupRow,
} from "@/lib/backup-format";

export interface RestorePlan {
  file: BackupFile;
  filename: string;
  /** Rows in the file, across every table. */
  total: number;
  /** Only the tables with something to add back. */
  missing: { name: string; label: string; rows: BackupRow[] }[];
  missingTotal: number;
}

export type BackupTask =
  | { step: "idle" }
  | { step: "downloading"; pct: number; label: string }
  | { step: "checking"; pct: number; label: string }
  | { step: "restoring"; pct: number; label: string }
  | { step: "downloaded"; filename: string; bytes: number; rows: number }
  | { step: "restored"; added: number; skipped: number }
  | { step: "failed"; during: "download" | "check" | "restore"; message: string };

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, { cache: "no-store", ...init });
  } catch {
    throw new Error("No connection. Check your internet, then try again.");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) throw new Error(data?.error || `The server answered ${res.status}.`);
  return data as T;
}

const post = <T,>(body: unknown) =>
  call<T>("/api/backup/restore", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

const messageOf = (error: unknown) => (error instanceof Error ? error.message : "Something went wrong. Try again.");

async function gzip(text: string): Promise<{ blob: Blob; extension: string }> {
  const plain = new Blob([text], { type: "application/json" });
  if (typeof CompressionStream === "undefined") return { blob: plain, extension: "json" };
  const buffer = await new Response(plain.stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
  return { blob: new Blob([buffer], { type: "application/gzip" }), extension: "json.gz" };
}

async function readText(file: File): Promise<string> {
  const head = new Uint8Array(await file.slice(0, 2).arrayBuffer());
  if (head[0] !== 0x1f || head[1] !== 0x8b) return file.text();
  if (typeof DecompressionStream === "undefined") throw new Error("This browser can't open the file. Update it, or use another one.");
  return new Response(file.stream().pipeThrough(new DecompressionStream("gzip"))).text();
}

export function useBackup(businessName: string) {
  const [overview, setOverview] = useState<BackupOverview | null>(null);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [task, setTask] = useState<BackupTask>({ step: "idle" });
  const [plan, setPlan] = useState<RestorePlan | null>(null);
  const running = useRef(false);

  const refresh = useCallback(async () => {
    try {
      setOverview(await call<BackupOverview>("/api/backup"));
      setOverviewError(null);
    } catch (error) {
      setOverviewError(messageOf(error));
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => void refresh(), 0);
    return () => window.clearTimeout(timer);
  }, [refresh]);

  const busy = task.step === "downloading" || task.step === "checking" || task.step === "restoring";

  // Leaving mid-restore is safe (run it again), but losing it silently is not.
  useEffect(() => {
    if (!busy) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [busy]);

  const run = useCallback(async (during: "download" | "check" | "restore", work: () => Promise<void>) => {
    if (running.current) return;
    running.current = true;
    try {
      await work();
    } catch (error) {
      setTask({ step: "failed", during, message: messageOf(error) });
    } finally {
      running.current = false;
    }
  }, []);

  const download = useCallback(
    () =>
      run("download", async () => {
        setTask({ step: "downloading", pct: 0, label: "Getting ready" });
        const fresh = await call<BackupOverview>("/api/backup");
        setOverview(fresh);
        const expected = Math.max(1, fresh.tables.reduce((sum, t) => sum + t.rows, 0));
        const tables: Record<string, BackupRow[]> = {};
        const createdAt = new Date();
        let done = 0;
        for (const table of [...BACKUP_TABLES].reverse()) {
          if (!fresh.tables.some((t) => t.name === table.name)) continue;
          const rows: BackupRow[] = (tables[table.name] = []);
          let after: string | null = null;
          do {
            setTask({ step: "downloading", pct: Math.min(99, Math.round((done / expected) * 100)), label: table.label });
            const query: string = `table=${table.name}${after === null ? "" : `&after=${encodeURIComponent(after)}`}`;
            const page: { rows: BackupRow[]; next: string | null } = await call(`/api/backup?${query}`);
            for (const row of page.rows) rows.push(row);
            done += page.rows.length;
            after = page.next;
          } while (after !== null);
        }
        const file: BackupFile = {
          app: BACKUP_APP,
          version: BACKUP_VERSION,
          created_at: createdAt.toISOString(),
          tenant_id: fresh.tenant_id,
          business_name: businessName,
          tables,
        };
        const { blob, extension } = await gzip(JSON.stringify(file));
        const slug = businessName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "shop";
        const day = createdAt.toLocaleDateString("en-CA", { timeZone: "Asia/Colombo" });
        const filename = `${slug}-backup-${day}.${extension}`;
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = filename;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
        setTask({ step: "downloaded", filename, bytes: blob.size, rows: done });
      }),
    [businessName, run]
  );

  /** Reads a backup and works out what is missing. Changes nothing. */
  const check = useCallback(
    (picked: File) =>
      run("check", async () => {
        setPlan(null);
        setTask({ step: "checking", pct: 0, label: "Opening the file" });
        let parsed: unknown;
        try {
          parsed = JSON.parse(await readText(picked));
        } catch (error) {
          if (error instanceof Error && error.message.startsWith("This browser")) throw error;
          throw new Error("This isn't a Daily Cart backup file.");
        }
        const file = readBackupFile(parsed);
        const missing: RestorePlan["missing"] = [];
        const total = BACKUP_TABLES.reduce((sum, t) => sum + (file.tables[t.name]?.length ?? 0), 0);
        let done = 0;
        for (const table of BACKUP_TABLES) {
          const rows = file.tables[table.name] ?? [];
          const gone = new Set<string>();
          for (const keys of chunkRows(rows.map((r) => String(r[table.key])), 5000, 1_000_000)) {
            setTask({ step: "checking", pct: Math.round((done / Math.max(1, total)) * 100), label: table.label });
            const answer = await post<{ missing: string[] }>({ mode: "check", tenant_id: file.tenant_id, table: table.name, keys });
            answer.missing.forEach((key) => gone.add(key));
            done += keys.length;
          }
          if (gone.size > 0) {
            missing.push({
              name: table.name,
              label: table.label,
              rows: oldestFirst(rows.filter((r) => gone.has(String(r[table.key])))),
            });
          }
        }
        setPlan({ file, filename: picked.name, total, missing, missingTotal: missing.reduce((s, m) => s + m.rows.length, 0) });
        setTask({ step: "idle" });
      }),
    [run]
  );

  /** Adds the missing rows back. Safe to run again if it stops halfway. */
  const restore = useCallback(
    (current: RestorePlan) =>
      run("restore", async () => {
        let added = 0;
        let skipped = 0;
        for (const table of current.missing) {
          for (const rows of chunkRows(table.rows, 500, 1_500_000)) {
            const pct = Math.round(((added + skipped) / Math.max(1, current.missingTotal)) * 100);
            setTask({ step: "restoring", pct, label: table.label });
            const answer = await post<{ added: number; skipped: number }>({
              mode: "apply",
              tenant_id: current.file.tenant_id,
              table: table.name,
              rows,
            });
            added += answer.added;
            skipped += answer.skipped;
          }
        }
        setPlan(null);
        setTask({ step: "restored", added, skipped });
        void refresh();
      }),
    [refresh, run]
  );

  /** Back to the start: forgets the chosen file and any message. */
  const reset = useCallback(() => {
    if (running.current) return;
    setPlan(null);
    setTask({ step: "idle" });
  }, []);

  return { overview, overviewError, refresh, task, busy, plan, download, check, restore, reset };
}
