"use client";

import { useRef, type ReactNode } from "react";
import type { BackupOverview, NightlyBackup } from "@/lib/backup";
import { useConfirm } from "../../components/confirm-dialog";
import { Button } from "../../components/ui";
import type { BackupTask, RestorePlan, useBackup } from "../../components/use-backup";
import { Block, ErrorNote, TEXT_BUTTON, plural, whenText } from "./shared";

type Backup = ReturnType<typeof useBackup>;

const HOUR = 3_600_000;
/** A night plus some slack; the weekly one gets the same slack on top of a week. */
const NIGHTLY_LATE = 27 * HOUR;
const WEEKLY_LATE = 7 * 24 * HOUR + 3 * HOUR;

const latest = (overview: BackupOverview | null, kind: NightlyBackup["kind"]) => overview?.automatic.find((b) => b.kind === kind);
const isLate = (backup: NightlyBackup, limit: number, now: number) => now - Date.parse(backup.finished_at) > limit;

/** One line for the Setup list. */
export function backupStatus({ overview, overviewError, task, plan }: Backup, now: number): { text: string; warn?: boolean } {
  if (task.step === "downloading") return { text: `Saving a copy, ${task.pct}%` };
  if (task.step === "checking") return { text: `Checking a copy, ${task.pct}%` };
  if (task.step === "restoring") return { text: `Restoring, ${task.pct}%` };
  if (plan && plan.missingTotal > 0) return { text: "A restore is waiting for you" };
  if (!overview) return overviewError ? { text: "Couldn’t check the last backup", warn: true } : { text: "Checking the last backup…" };
  const nightly = latest(overview, "nightly");
  if (!nightly) return { text: "Runs every night at 3:00 AM" };
  const when = whenText(nightly.finished_at, now);
  return isLate(nightly, NIGHTLY_LATE, now) ? { text: `No new backup since ${when}`, warn: true } : { text: `Last backup ${when}` };
}

const fileSize = (bytes: number) =>
  bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

export function BackupPanel({ backup, now, onRestored }: { backup: Backup; now: number; onRestored: () => void }) {
  return (
    <div className="grid gap-4">
      <Automatic backup={backup} now={now} />
      <SaveCopy backup={backup} />
      <Restore backup={backup} onRestored={onRestored} />
      <p className="px-1 text-sm font-semibold text-ink-soft">
        If the whole shop is ever lost, the nightly backup can rebuild everything. That needs the backup password, so keep it in your
        password manager.
      </p>
    </div>
  );
}

function Automatic({ backup: { overview, overviewError, refresh }, now }: { backup: Backup; now: number }) {
  const nightly = latest(overview, "nightly");
  const weekly = latest(overview, "weekly");
  const late = Boolean(nightly && isLate(nightly, NIGHTLY_LATE, now));
  const chatsLate = Boolean(weekly && isLate(weekly, WEEKLY_LATE, now));
  const healthy = Boolean(nightly) && !late;

  return (
    <section
      aria-labelledby="automatic-backup"
      className={`card3d min-w-0 p-4 sm:p-5 ${late ? "!border-flame !bg-flame-tint" : healthy ? "!border-frog !bg-pond" : ""}`}
    >
      <h3 id="automatic-backup" className="text-sm font-bold text-ink-soft">Automatic backup</h3>
      {overview ? (
        <>
          <p className={`mt-0.5 text-balance font-display text-2xl font-extrabold leading-tight ${late ? "text-flame-dark" : healthy ? "text-frog-dark" : "text-ink"}`}>
            {!nightly
              ? "Runs every night at 3:00 AM"
              : late
                ? `No new backup since ${whenText(nightly.finished_at, now)}`
                : `Last backup ${whenText(nightly.finished_at, now)}`}
          </p>
          <p className="mt-1.5 text-sm font-semibold text-ink">
            {!nightly
              ? "The first report hasn’t reached this page yet."
              : late
                ? "It should run every night at 3:00 AM. Save a copy below for now, and get the backup looked at."
                : `Runs every night at 3:00 AM. ${fileSize(nightly.size_bytes)}, encrypted, and the last month of nights is kept.`}
          </p>
          <p className={`mt-1.5 text-sm font-semibold ${chatsLate ? "text-flame-dark" : "text-ink-soft"}`}>
            {!weekly
              ? "Chats are backed up on Sundays."
              : chatsLate
                ? `Chats should be backed up every Sunday, but the last one was ${whenText(weekly.finished_at, now)}.`
                : `Chats are backed up on Sundays, last ${whenText(weekly.finished_at, now)} (${fileSize(weekly.size_bytes)}).`}
          </p>
        </>
      ) : (
        !overviewError && <p className="mt-0.5 font-display text-xl font-extrabold text-ink">Checking the last backup…</p>
      )}
      {overviewError && (
        <div className="mt-2">
          <ErrorNote>Couldn&rsquo;t check the last backup. {overviewError}</ErrorNote>
          <button type="button" onClick={() => void refresh()} className={`mt-1 ${TEXT_BUTTON}`}>Try again</button>
        </div>
      )}
    </section>
  );
}

const MAIN_THINGS = [
  ["orders", "order"],
  ["customer_profiles", "customer"],
  ["products", "product"],
  ["courier_remittances", "courier payout"],
] as const;

function SaveCopy({ backup: { overview, task, busy, download } }: { backup: Backup }) {
  const inside = MAIN_THINGS.map(([table, noun]) => ({ noun, rows: overview?.tables.find((t) => t.name === table)?.rows ?? 0 }))
    .filter(({ rows }) => rows > 0)
    .map(({ noun, rows }) => plural(rows, noun));
  const failed = task.step === "failed" && task.during === "download";
  return (
    <Block title="Save a copy now">
      <p className="text-sm font-semibold text-ink">
        {inside.length > 0 ? `Holds your ${listOf(inside)}, with their full history.` : "Holds your orders, customers, products and payouts, with their full history."}{" "}
        <span className="text-ink-soft">It leaves out WhatsApp chats and login, settings and message templates.</span>
      </p>
      <p className="mt-2 text-sm font-semibold text-ink">
        <strong className="font-extrabold">Keep the file private.</strong>{" "}
        It has your customers&rsquo; names, phone numbers and addresses, and it isn&rsquo;t locked.
      </p>
      {task.step === "downloading" ? (
        <Progress task={task} title="Saving your copy" />
      ) : (
        <Button onClick={() => void download()} disabled={busy} className="mt-3 min-h-12 w-full sm:w-auto">
          {failed ? "Try again" : "Save a copy now"}
        </Button>
      )}
      {failed && <ErrorNote className="mt-3">The copy wasn&rsquo;t saved. {task.message}</ErrorNote>}
      {task.step === "downloaded" && (
        <Outcome title="Copy saved">
          <span className="break-all">{task.filename}</span>, {fileSize(task.bytes)}, {plural(task.rows, "record")}. Look for it in your downloads.
        </Outcome>
      )}
    </Block>
  );
}

const listOf = (items: string[]) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`);

function Restore({ backup, onRestored }: { backup: Backup; onRestored: () => void }) {
  const { task, busy, plan, check, restore, reset } = backup;
  const { confirm, confirmDialog } = useConfirm();
  const picker = useRef<HTMLInputElement>(null);

  // Reload even after a failure: part of it may already be back.
  const addBack = async (current: RestorePlan) => {
    await restore(current);
    onRestored();
  };

  const review = async (current: RestorePlan) => {
    const ok = await confirm({
      title: `Add back ${plural(current.missingTotal, "record")}?`,
      message: (
        <>
          <p>Nothing you have now is changed or removed.</p>
          <p>Anything you deleted on purpose since {madeOn(current)} comes back too.</p>
        </>
      ),
      confirmLabel: "Add back",
    });
    if (ok) await addBack(current);
  };

  const failedCheck = task.step === "failed" && task.during === "check";
  const failedRestore = task.step === "failed" && task.during === "restore";

  let body: ReactNode;
  if (task.step === "checking") {
    body = <Progress task={task} title="Comparing the copy with your shop" />;
  } else if (task.step === "restoring") {
    body = <Progress task={task} title="Adding records back" note="Keep this page open until it finishes." />;
  } else if (task.step === "restored") {
    body = (
      <>
        <Outcome title={task.added > 0 ? `Added back ${plural(task.added, "record")}` : "No records were added"}>
          {task.skipped > 0 &&
            `${plural(task.skipped, "record")} couldn’t be added because what they belong to no longer exists, or a newer copy is already here.`}
        </Outcome>
        <Button tone="ghost" onClick={reset} className="!bg-surface-soft mt-3 min-h-12">Done</Button>
      </>
    );
  } else if (plan && plan.missingTotal === 0) {
    body = (
      <>
        <Outcome title="Nothing is missing">Everything in the backup from {madeOn(plan)} is still here.</Outcome>
        <Button tone="ghost" onClick={reset} disabled={busy} className="!bg-surface-soft mt-3 min-h-12">Done</Button>
      </>
    );
  } else if (plan) {
    body = (
      <>
        <p className="font-display text-xl font-extrabold leading-tight text-ink">
          {plural(plan.missingTotal, "record is", "records are")} missing and can be added back
        </p>
        <p className="mt-1 text-sm font-semibold text-ink-soft">From the backup made {madeOn(plan)}</p>
        <dl className="mt-2 divide-y-2 divide-cardline/50">
          {[...plan.missing]
            .sort((a, b) => b.rows.length - a.rows.length)
            .map((kind) => (
              <div key={kind.name} className="flex justify-between gap-3 py-2 text-sm font-bold text-ink">
                <dt>{kind.label}</dt>
                <dd className="font-display font-extrabold tabular-nums">{kind.rows.length.toLocaleString("en-LK")}</dd>
              </div>
            ))}
        </dl>
        <p className="mt-2 rounded-xl bg-pond px-3 py-2 text-sm font-bold text-frog-dark">Nothing you have now is changed or removed.</p>
        <p className="mt-2 text-sm font-semibold text-ink-soft">
          Records you deleted on purpose since then will come back too.
        </p>
        {failedRestore && (
          <ErrorNote className="mt-3">
            The restore stopped. {task.message} What was added so far is safe, and you can run it again.
          </ErrorNote>
        )}
        <div className="mt-3 flex flex-wrap gap-2">
          <Button onClick={() => void (failedRestore ? addBack(plan) : review(plan))} disabled={busy} className="min-h-12 flex-1 whitespace-nowrap sm:flex-none">
            {failedRestore ? "Run it again" : `Add back ${plural(plan.missingTotal, "record")}`}
          </Button>
          <Button tone="ghost" onClick={reset} disabled={busy} className="!bg-surface-soft min-h-12">Cancel</Button>
        </div>
      </>
    );
  } else {
    body = (
      <>
        <p className="text-sm font-semibold text-ink">
          Pick a copy you saved from this page. You see what is missing before anything is added.
        </p>
        {failedCheck && <ErrorNote className="mt-3">{task.message} Nothing in your shop was touched.</ErrorNote>}
        <Button tone="ghost" onClick={() => picker.current?.click()} disabled={busy} className="!bg-surface-soft mt-3 min-h-12 w-full sm:w-auto">
          {failedCheck ? "Choose another file" : "Choose a backup file"}
        </Button>
      </>
    );
  }

  return (
    <Block title="Restore from a copy">
      {confirmDialog}
      {body}
      {/* iPhones grey out files whose type isn't listed, and .gz often arrives as plain binary. */}
      <input
        ref={picker}
        type="file"
        hidden
        aria-label="Backup file"
        accept=".gz,.json,application/gzip,application/x-gzip,application/json,application/octet-stream"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void check(file);
        }}
      />
    </Block>
  );
}

const madeOn = ({ file }: RestorePlan) => {
  const at = new Date(file.created_at);
  const day = at.toLocaleDateString("en-GB", { timeZone: "Asia/Colombo", day: "numeric", month: "long", year: "numeric" });
  const time = at.toLocaleTimeString("en-US", { timeZone: "Asia/Colombo", hour: "numeric", minute: "2-digit" });
  return `${day}, ${time}`;
};

function Progress({ task, title, note }: { task: Extract<BackupTask, { pct: number }>; title: string; note?: string }) {
  return (
    <div className="mt-3">
      <div className="flex items-baseline justify-between gap-3">
        <p role="status" className="font-display text-base font-extrabold text-ink">{title}</p>
        <p className="font-display text-base font-extrabold tabular-nums text-ink">{task.pct}%</p>
      </div>
      <div role="progressbar" aria-label={title} aria-valuemin={0} aria-valuemax={100} aria-valuenow={task.pct} className="mt-1.5 h-4 overflow-hidden rounded-full bg-track">
        <div className="h-full rounded-full bg-frog transition-[width] duration-300" style={{ width: `${Math.max(3, task.pct)}%` }} />
      </div>
      <p className="mt-1.5 text-sm font-semibold text-ink-soft">
        {task.label}
        {note && <span className="block font-bold text-ink">{note}</span>}
      </p>
    </div>
  );
}

function Outcome({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div role="status" className="mt-3 rounded-xl bg-pond px-3 py-2.5">
      <p className="font-display text-base font-extrabold text-frog-dark">{title}</p>
      {children && <p className="text-sm font-semibold text-ink">{children}</p>}
    </div>
  );
}
