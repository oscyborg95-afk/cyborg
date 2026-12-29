import webpush from "web-push";
import { queryDatabase, usingSupabase } from "./db.ts";
import { markSchemaCurrent, schemaIsCurrent } from "./schema-once.ts";
import { requireTenantSession } from "./tenant-context.ts";

// Phone notifications from the installed app (Web Push). Each shop's signing
// keys are made on first use and kept in its own database, so there is nothing
// to configure. Losing them only means turning alerts on again.

export interface PushDevice {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface PushMessage {
  title: string;
  body: string;
  /** Page the tap opens, inside the app. */
  url: string;
  /** A newer message with the same tag replaces the older one. */
  tag: string;
}

export interface PushResult {
  devices: number;
  sent: number;
}

interface PushKeys {
  public_key: string;
  private_key: string;
}

const g = globalThis as unknown as {
  __pushReady?: Set<string>;
  __pushDevices?: Map<string, PushDevice>;
  __pushKeys?: PushKeys;
};
const memDevices: Map<string, PushDevice> = (g.__pushDevices ??= new Map());
const schemaDb = { query: queryDatabase };

async function ensurePushSchema(): Promise<void> {
  const { tenantId } = await requireTenantSession();
  const ready = (g.__pushReady ??= new Set());
  if (ready.has(tenantId)) return;
  if (!(await schemaIsCurrent(schemaDb, "push", ensurePushSchema))) {
    await queryDatabase(`create table if not exists push_keys (
      id          int primary key default 1 check (id = 1),
      public_key  text not null,
      private_key text not null
    )`);
    await queryDatabase(`create table if not exists push_devices (
      endpoint   text primary key,
      p256dh     text not null,
      auth       text not null,
      created_at timestamptz not null default now()
    )`);
    await markSchemaCurrent(schemaDb, "push", ensurePushSchema);
  }
  ready.add(tenantId);
}

async function pushKeys(): Promise<PushKeys> {
  const fresh = () => {
    const made = webpush.generateVAPIDKeys();
    return { public_key: made.publicKey, private_key: made.privateKey };
  };
  if (!usingSupabase) return (g.__pushKeys ??= fresh());
  await ensurePushSchema();
  const read = () => queryDatabase<PushKeys & Record<string, unknown>>("select public_key, private_key from push_keys where id = 1");
  const saved = (await read()).rows[0];
  if (saved) return saved;
  const made = fresh();
  // Two first requests at once: whichever row landed is the one both use.
  await queryDatabase(
    "insert into push_keys (id, public_key, private_key) values (1, $1, $2) on conflict (id) do nothing",
    [made.public_key, made.private_key]
  );
  return (await read()).rows[0];
}

export async function pushPublicKey(): Promise<string> {
  return (await pushKeys()).public_key;
}

// The browser hands us the address to post to, so only the real push services
// are accepted: anything else would make this server call a stranger's URL.
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /^([a-z0-9-]+\.)*push\.services\.mozilla\.com$/,
  /^([a-z0-9-]+\.)*push\.apple\.com$/,
  /^([a-z0-9-]+\.)*notify\.windows\.com$/,
];

export function readPushDevice(raw: unknown): PushDevice | null {
  const input = raw as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | null;
  const { endpoint, keys } = input ?? {};
  if (typeof endpoint !== "string" || endpoint.length > 1_000) return null;
  if (typeof keys?.p256dh !== "string" || !/^[\w-]{80,100}={0,2}$/.test(keys.p256dh)) return null;
  if (typeof keys.auth !== "string" || !/^[\w-]{20,30}={0,2}$/.test(keys.auth)) return null;
  try {
    const url = new URL(endpoint);
    if (url.protocol !== "https:" || url.port || !PUSH_HOSTS.some((host) => host.test(url.hostname))) return null;
  } catch {
    return null;
  }
  return { endpoint, p256dh: keys.p256dh, auth: keys.auth };
}

export async function savePushDevice(device: PushDevice): Promise<void> {
  if (!usingSupabase) {
    memDevices.set(device.endpoint, device);
    return;
  }
  await ensurePushSchema();
  await queryDatabase(
    `insert into push_devices (endpoint, p256dh, auth) values ($1, $2, $3)
     on conflict (endpoint) do update set p256dh = excluded.p256dh, auth = excluded.auth`,
    [device.endpoint, device.p256dh, device.auth]
  );
}

export async function removePushDevice(endpoint: string): Promise<void> {
  if (!usingSupabase) {
    memDevices.delete(endpoint);
    return;
  }
  await ensurePushSchema();
  await queryDatabase("delete from push_devices where endpoint = $1", [endpoint]);
}

export async function listPushDevices(): Promise<PushDevice[]> {
  if (!usingSupabase) return [...memDevices.values()];
  await ensurePushSchema();
  return (await queryDatabase<PushDevice & Record<string, unknown>>("select endpoint, p256dh, auth from push_devices")).rows;
}

// Push services want a way to identify the sender: the app's own address.
const contact = () => `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL || "cyborg-sigma-two.vercel.app"}`;

/** Sends to every phone and computer with alerts on (or just one of them). */
export async function sendPush(message: PushMessage, onlyEndpoint?: string): Promise<PushResult> {
  const devices = (await listPushDevices()).filter((d) => !onlyEndpoint || d.endpoint === onlyEndpoint);
  if (devices.length === 0) return { devices: 0, sent: 0 };
  const keys = await pushKeys();
  const results = await Promise.all(
    devices.map(async (device) => {
      try {
        await webpush.sendNotification(
          { endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } },
          JSON.stringify(message),
          {
            vapidDetails: { subject: contact(), publicKey: keys.public_key, privateKey: keys.private_key },
            // Woken from sleep, and not delivered hours late.
            urgency: "high",
            TTL: 60 * 60,
            timeout: 8_000,
          }
        );
        return true;
      } catch (error) {
        const status = (error as { statusCode?: number }).statusCode;
        // The app was uninstalled or notifications were switched off there.
        if (status === 404 || status === 410) await removePushDevice(device.endpoint).catch(() => {});
        else console.error("[push] send failed:", status ?? (error instanceof Error ? error.message : error));
        return false;
      }
    })
  );
  return { devices: devices.length, sent: results.filter(Boolean).length };
}
