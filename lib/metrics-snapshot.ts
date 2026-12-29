import { createHash } from "crypto";
import {
  getMetricsDataVersion,
  getMetricsLiveTotals,
  listAdSpendForMetrics,
  listAllOrdersForMetrics,
  listManifestDispatches,
  listProducts,
  listSettlementEvents,
  queryDatabase,
  usingSupabase,
} from "./db.ts";
import { applyLiveTotals, computeMetrics, type Metrics } from "./metrics.ts";
import { markSchemaCurrent, schemaIsCurrent } from "./schema-once.ts";
import { requireTenantSession } from "./tenant-context.ts";
import type { AdSpend, BusinessSettings, Product } from "./types.ts";

// Computing metrics reads every order, manifest and settlement event (about
// 2 MB, and growing). A cache in each server's memory was not enough: Vercel
// runs many short-lived servers and any order change emptied it, so the history
// was downloaded ~170 times a day, over half of the database's egress.
//
// So one saved result per tenant lives in the database, shared by every server,
// and is rebuilt at most once an hour. The numbers people watch while working
// are laid over it live (applyLiveTotals).
const MAX_AGE_MS = 60 * 60_000;
// Bump when Metrics changes shape or meaning, so older saved copies are dropped.
const FORMAT = 2;

interface Snapshot {
  key: string;
  version: string;
  builtAt: number;
  metrics: Metrics;
}

const g = globalThis as unknown as {
  __metricsSnapshots?: Map<string, Snapshot>;
  __metricsBuilds?: Map<string, Promise<Snapshot>>;
  __metricsSnapshotReady?: Set<string>;
};
const local = (g.__metricsSnapshots ??= new Map());
const builds = (g.__metricsBuilds ??= new Map());

const colomboDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Colombo" });

// Inputs that reshape the reports and that the owner edits by hand: a change
// here shows at once. Stock counts and bank cash are left out because every
// booking or payout moves them, and applyLiveTotals already covers them.
export function snapshotKey(
  day: string,
  settings: BusinessSettings,
  products: Product[],
  adSpend: AdSpend[]
): string {
  const inputs = [
    FORMAT,
    day,
    settings.stock_unit_cost,
    settings.courier_cost_base,
    settings.courier_return_cost,
    settings.courier_cost_overrides,
    products.map((p) => [p.id, p.name, p.unit_cost, p.stock_units > 0]),
    adSpend.map((s) => [s.day, s.amount]),
  ];
  return createHash("sha256").update(JSON.stringify(inputs)).digest("hex");
}

export function isReusable(
  snapshot: Pick<Snapshot, "key" | "version" | "builtAt">,
  key: string,
  version: string,
  now: number
): boolean {
  if (snapshot.key !== key) return false;
  return snapshot.version === version || now - snapshot.builtAt < MAX_AGE_MS;
}

async function ensureSnapshotSchema(): Promise<void> {
  const { tenantId } = await requireTenantSession();
  const ready = (g.__metricsSnapshotReady ??= new Set());
  if (ready.has(tenantId)) return;
  const db = { query: queryDatabase };
  if (!(await schemaIsCurrent(db, "metrics-snapshot", ensureSnapshotSchema))) {
    await queryDatabase(`create table if not exists metrics_snapshot (
      id       int primary key default 1 check (id = 1),
      key      varchar(64) not null,
      version  text not null,
      built_at timestamptz not null,
      metrics  jsonb not null
    )`);
    await queryDatabase("alter table metrics_snapshot enable row level security");
    await markSchemaCurrent(db, "metrics-snapshot", ensureSnapshotSchema);
  }
  ready.add(tenantId);
}

async function readShared(): Promise<Snapshot | null> {
  await ensureSnapshotSchema();
  const { rows } = await queryDatabase<{
    key: string;
    version: string;
    built_at: string;
    metrics: Metrics;
  }>("select key, version, built_at, metrics from metrics_snapshot where id = 1");
  const row = rows[0];
  if (!row) return null;
  return { key: row.key, version: row.version, builtAt: Date.parse(row.built_at), metrics: row.metrics };
}

async function writeShared(snapshot: Snapshot): Promise<void> {
  await queryDatabase(
    `insert into metrics_snapshot (id, key, version, built_at, metrics) values (1, $1, $2, $3, $4)
     on conflict (id) do update set key = excluded.key, version = excluded.version,
       built_at = excluded.built_at, metrics = excluded.metrics`,
    [snapshot.key, snapshot.version, new Date(snapshot.builtAt).toISOString(), JSON.stringify(snapshot.metrics)]
  );
}

async function computeFromHistory(
  settings: BusinessSettings,
  products: Product[],
  adSpend: AdSpend[]
): Promise<Metrics> {
  const [orders, manifests, events] = await Promise.all([
    listAllOrdersForMetrics(),
    listManifestDispatches(),
    listSettlementEvents(),
  ]);
  return computeMetrics(orders, manifests, settings, products, events, adSpend);
}

export async function loadMetrics(settings: BusinessSettings): Promise<Metrics> {
  const { tenantId } = await requireTenantSession();
  const day = colomboDay.format(new Date());
  const [products, adSpend, version, live] = await Promise.all([
    listProducts(),
    listAdSpendForMetrics(day),
    getMetricsDataVersion().catch(() => null),
    getMetricsLiveTotals(day).catch(() => null),
  ]);
  if (!usingSupabase || !version || !live) return computeFromHistory(settings, products, adSpend);

  const key = snapshotKey(day, settings, products, adSpend);
  const usable = (s: Snapshot | null | undefined): s is Snapshot =>
    Boolean(s && isReusable(s, key, version, Date.now()));

  let found: Snapshot | null | undefined = local.get(tenantId);
  if (!usable(found)) {
    // The saved copy only saves traffic, so losing it must not cost the page.
    found = await readShared().catch((err) => {
      console.error("Saved metrics could not be read", err);
      return null;
    });
  }
  let snapshot: Snapshot;
  if (usable(found)) {
    snapshot = found;
  } else {
    // Several widgets ask at once when a page opens; they share one rebuild.
    const buildId = `${tenantId}:${key}`;
    let build = builds.get(buildId);
    if (!build) {
      build = (async () => {
        const built: Snapshot = {
          key,
          version,
          builtAt: Date.now(),
          metrics: await computeFromHistory(settings, products, adSpend),
        };
        await writeShared(built).catch((err) => console.error("Metrics could not be saved", err));
        return built;
      })().finally(() => builds.delete(buildId));
      builds.set(buildId, build);
    }
    snapshot = await build;
  }
  local.set(tenantId, snapshot);
  return applyLiveTotals(snapshot.metrics, live, settings, products);
}
