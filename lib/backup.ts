// Server side of the Quest page's backup and restore. Restoring only ever adds
// rows that are missing: it never updates or deletes a live one.

import { queryDatabase, usingSupabase, withTransaction } from "./db.ts";
import { requireTenantSession } from "./tenant-context.ts";
import { BACKUP_TABLES, backupTable, type BackupRow, type BackupTable } from "./backup-format.ts";

export class BackupError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/** The file holds every customer's name, phone and address, so owners only. */
export async function requireBackupOwner() {
  const session = await requireTenantSession().catch(() => {
    throw new BackupError("Log in to use backups.", 401);
  });
  if (session.role !== "owner") throw new BackupError("Only the owner can use backups.", 403);
  if (!usingSupabase) throw new BackupError("Backups need the database, which isn't connected here.", 503);
  return session;
}

function knownTable(name: unknown): BackupTable {
  const table = typeof name === "string" ? backupTable(name) : null;
  if (!table) throw new BackupError("Unknown kind of record.");
  return table;
}

// search_path falls back to `public`, which is another business's data. Always
// resolve the table inside this tenant's own schema.
async function resolve(table: BackupTable): Promise<{ sql: string; columns: string[] } | null> {
  const { rows } = await queryDatabase<{ schema: string; column: string }>(
    `select table_schema as schema, column_name as column from information_schema.columns
      where table_schema = current_schema() and table_name = $1 and is_generated = 'NEVER'
      order by ordinal_position`,
    [table.name]
  );
  if (rows.length === 0) return null;
  const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
  return { sql: `${quote(rows[0].schema)}.${quote(table.name)}`, columns: rows.map((r) => r.column) };
}

export interface NightlyBackup {
  kind: "nightly" | "weekly";
  finished_at: string;
  size_bytes: number;
}

export interface BackupOverview {
  tenant_id: string;
  tables: { name: string; label: string; rows: number }[];
  /** Written by the worker server's db-backup.sh; empty until it has reported once. */
  automatic: NightlyBackup[];
}

export async function getBackupOverview(): Promise<BackupOverview> {
  const { tenantId } = await requireBackupOwner();
  const { rows: found } = await queryDatabase<{ name: string; schema: string }>(
    "select table_name as name, table_schema as schema from information_schema.tables where table_schema = current_schema() and table_name = any($1)",
    [BACKUP_TABLES.map((t) => t.name)]
  );
  const present = BACKUP_TABLES.filter((t) => found.some((f) => f.name === t.name));
  const counts = present.length
    ? await queryDatabase<{ name: string; rows: number }>(
        present.map((t) => `select '${t.name}' as name, count(*)::int as rows from "${found[0].schema}"."${t.name}"`).join(" union all ")
      )
    : { rows: [] };

  const { rows: ready } = await queryDatabase<{ ok: boolean }>("select to_regclass('public.backup_runs') is not null as ok");
  const automatic = ready[0]?.ok
    ? (await queryDatabase<NightlyBackup & Record<string, unknown>>(
        "select kind, finished_at, size_bytes::float8 as size_bytes from public.backup_runs where kind in ('nightly','weekly') order by kind"
      )).rows
    : [];

  return {
    tenant_id: tenantId,
    tables: present.map((t) => ({ name: t.name, label: t.label, rows: counts.rows.find((c) => c.name === t.name)?.rows ?? 0 })),
    automatic,
  };
}

const PAGE_ROWS = 2000;

/** One page of a table as exact JSON text, in key order. */
export async function readBackupPage(name: unknown, after: string | null): Promise<{ rows: BackupRow[]; next: string | null }> {
  await requireBackupOwner();
  const table = knownTable(name);
  const target = await resolve(table);
  if (!target) return { rows: [], next: null };
  const { rows } = await queryDatabase<{ k: string; doc: string }>(
    `select t."${table.key}"::text as k, to_jsonb(t)::text as doc from ${target.sql} t
      where $1::text is null or t."${table.key}"::text collate "C" > $1
      order by t."${table.key}"::text collate "C" limit ${PAGE_ROWS}`,
    [after]
  );
  return {
    rows: rows.map((r) => JSON.parse(r.doc) as BackupRow),
    next: rows.length === PAGE_ROWS ? rows[rows.length - 1].k : null,
  };
}

function requireSameBusiness(fileTenant: unknown, tenantId: string) {
  if (fileTenant !== tenantId) throw new BackupError("This backup belongs to a different business.", 409);
}

/** Which of these keys no longer exist. */
export async function findMissing(input: { tenant_id?: unknown; table?: unknown; keys?: unknown }): Promise<string[]> {
  const { tenantId } = await requireBackupOwner();
  requireSameBusiness(input.tenant_id, tenantId);
  const table = knownTable(input.table);
  if (!Array.isArray(input.keys) || input.keys.length > 5000 || input.keys.some((k) => typeof k !== "string")) {
    throw new BackupError("Too many records in one request.");
  }
  const target = await resolve(table);
  if (!target) return [];
  const { rows } = await queryDatabase<{ k: string }>(
    `select k from unnest($1::text[]) as k except select t."${table.key}"::text from ${target.sql} t`,
    [input.keys]
  );
  return rows.map((r) => r.k);
}

/** Adds back rows that are missing. Rows that can't fit are skipped and counted. */
export async function restoreRows(input: { tenant_id?: unknown; table?: unknown; rows?: unknown }): Promise<{ added: number; skipped: number }> {
  const { tenantId } = await requireBackupOwner();
  requireSameBusiness(input.tenant_id, tenantId);
  const table = knownTable(input.table);
  const rows = input.rows;
  if (!Array.isArray(rows) || rows.length > 500 || rows.some((r) => !r || typeof r !== "object" || Array.isArray(r))) {
    throw new BackupError("Too many records in one request.");
  }
  const target = await resolve(table);
  if (!target || rows.length === 0) return { added: 0, skipped: rows.length };

  return withTransaction(async (db) => {
    if (!db) return { added: 0, skipped: rows.length };
    const insert = async (batch: BackupRow[]) => {
      // Columns the file doesn't know about keep their database default.
      const columns = target.columns.filter((c) => batch.some((r) => r[c] !== undefined)).map((c) => `"${c}"`).join(", ");
      const result = await db.query(
        `insert into ${target.sql} (${columns})
         select ${columns} from jsonb_populate_recordset(null::${target.sql}, $1::jsonb)
         on conflict do nothing`,
        [JSON.stringify(batch)]
      );
      return result.rowCount ?? 0;
    };
    await db.query("savepoint batch");
    try {
      const added = await insert(rows as BackupRow[]);
      return { added, skipped: rows.length - added };
    } catch (error) {
      if (!isDataError(error)) throw error;
      await db.query("rollback to savepoint batch");
    }
    // One bad row (say, its order was removed for good) must not block the rest.
    let added = 0;
    for (const row of rows as BackupRow[]) {
      await db.query("savepoint one");
      try {
        added += await insert([row]);
      } catch (error) {
        if (!isDataError(error)) throw error;
        await db.query("rollback to savepoint one");
      }
    }
    return { added, skipped: rows.length - added };
  });
}

// 22xxx = a value the column can't hold, 23xxx = a constraint said no.
function isDataError(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  return typeof code === "string" && /^2[23]/.test(code);
}
