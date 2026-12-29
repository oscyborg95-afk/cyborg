// The backup file the owner downloads from the Quest page, and the rules both
// sides share. Pure: safe to import from the browser.

export const BACKUP_APP = "daily-cart";
export const BACKUP_VERSION = 1;

export interface BackupTable {
  name: string;
  /** Primary key column; every table here has a single-column key. */
  key: string;
  label: string;
}

// Parents before children, so a restore never inserts a row whose parent is
// still missing. A download walks the list backwards for the same reason: rows
// added while it runs then always have their parent in the file.
//
// Left out on purpose: the WhatsApp login (wa_auth), app accounts, chats, and
// every queue that sends messages. Bringing an old queue back could message
// customers twice.
export const BACKUP_TABLES: readonly BackupTable[] = [
  { name: "sales_accounts", key: "id", label: "Sellers" },
  { name: "products", key: "id", label: "Products" },
  { name: "suppliers", key: "id", label: "Suppliers" },
  { name: "product_supplier_configs", key: "id", label: "Supplier setups" },
  { name: "courier_closures", key: "id", label: "Closed days" },
  { name: "courier_remittances", key: "id", label: "Courier payouts" },
  { name: "orders", key: "id", label: "Orders" },
  { name: "shipping_manifests", key: "id", label: "Waybills" },
  { name: "tracking_events", key: "id", label: "Tracking history" },
  { name: "delivery_events", key: "id", label: "Delivery updates" },
  { name: "delivery_attempts", key: "id", label: "Delivery attempts" },
  { name: "customer_alerts", key: "id", label: "Alerts sent" },
  { name: "courier_remittance_lines", key: "id", label: "Payout lines" },
  { name: "seller_settlements", key: "id", label: "Seller settlements" },
  { name: "seller_settlement_lines", key: "id", label: "Settlement lines" },
  { name: "purchase_orders", key: "id", label: "Purchase orders" },
  { name: "purchase_order_lines", key: "id", label: "Purchase order lines" },
  { name: "purchase_order_receipts", key: "id", label: "Stock received" },
  { name: "order_notes", key: "id", label: "Order notes" },
  { name: "parcel_scans", key: "id", label: "Parcel scans" },
  { name: "customer_profiles", key: "phone_key", label: "Customers" },
  { name: "customer_events", key: "id", label: "Customer history" },
  { name: "chat_states", key: "phone_number", label: "Chat stages" },
  { name: "welcome_sends", key: "chat_id", label: "Welcomes sent" },
  { name: "ad_spend", key: "day", label: "Ad spend days" },
];

export type BackupRow = Record<string, unknown>;

export interface BackupFile {
  app: typeof BACKUP_APP;
  version: number;
  created_at: string;
  tenant_id: string;
  business_name: string;
  tables: Record<string, BackupRow[]>;
}

export const backupTable = (name: string) => BACKUP_TABLES.find((t) => t.name === name) ?? null;

/** Checks a parsed file and returns it, or throws a sentence the owner can act on. */
export function readBackupFile(raw: unknown): BackupFile {
  const file = raw as Partial<BackupFile> | null;
  if (!file || typeof file !== "object" || file.app !== BACKUP_APP || typeof file.tables !== "object" || !file.tables) {
    throw new Error("This isn't a Daily Cart backup file.");
  }
  if (typeof file.version !== "number" || file.version > BACKUP_VERSION) {
    throw new Error("This backup was made by a newer version of the app.");
  }
  if (typeof file.tenant_id !== "string" || typeof file.created_at !== "string" || Number.isNaN(Date.parse(file.created_at))) {
    throw new Error("This backup file is damaged. Try another one.");
  }
  for (const { name, key } of BACKUP_TABLES) {
    const rows = file.tables[name];
    if (rows === undefined) continue;
    if (!Array.isArray(rows) || rows.some((r) => !r || typeof r !== "object" || r[key] === undefined || r[key] === null)) {
      throw new Error("This backup file is damaged. Try another one.");
    }
  }
  return file as BackupFile;
}

/** Splits rows so no request passes `maxRows` or roughly `maxChars` of JSON. */
export function chunkRows<T>(rows: T[], maxRows: number, maxChars: number): T[][] {
  const chunks: T[][] = [];
  let current: T[] = [];
  let size = 0;
  for (const row of rows) {
    const length = JSON.stringify(row).length + 1;
    if (current.length > 0 && (current.length >= maxRows || size + length > maxChars)) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(row);
    size += length;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** Oldest first, so an order that replaces another comes after the original. */
export function oldestFirst(rows: BackupRow[]): BackupRow[] {
  return [...rows].sort((a, b) => String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")));
}
