// Trans Express public tracking, across its December 2026 system move.
//
// The same URL answers from one of two systems, switching every few minutes
// while Trans Express migrates (first seen 2026-12-21):
//   old: GET ?waybill_id=…   → { data: [{ key: "order_details", value: [...] },
//                                       { key: "tracking_history", value: [...] }] }
//        and 405 to a POST;
//   new: POST { waybill_id } → { data: { waybill_id, current_status,
//                                        status_history: [{ name, remarks, added_date }] } }
//        and 405 to a GET.
// Each system knows only its own waybills (old: BH…, new: BEE…), and either
// answers 422 for a waybill it does not have.
//
// Since 2026-12-22 the lookups go to the portal, which runs the new system, so
// POST goes first. We try the method that last worked, switch on a 405, and reshape new-system
// answers into the old shape so every parser and the delivery sync stay as
// they were.

export class CourierWaybillNotFoundError extends Error {
  constructor(trackingId: string, detail: string) {
    super(`Courier tracking has no waybill ${trackingId}: ${detail}`);
    this.name = "CourierWaybillNotFoundError";
  }
}

type Method = "GET" | "POST";

const state = globalThis as unknown as { __txPublicTrackingMethod?: Method };

export interface PublicTrackingOptions {
  url: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

async function request(trackingId: string, method: Method, options: PublicTrackingOptions): Promise<Response> {
  const doFetch = options.fetchImpl ?? fetch;
  const signal = AbortSignal.timeout(options.timeoutMs ?? 15_000);
  if (method === "GET") {
    const url = new URL(options.url);
    url.searchParams.set("waybill_id", trackingId);
    return doFetch(url, { headers: { Accept: "application/json" }, cache: "no-store", signal });
  }
  return doFetch(options.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ waybill_id: trackingId }),
    cache: "no-store",
    signal,
  });
}

/** Fetch one waybill's public tracking, always in the old response shape. */
export async function fetchPublicTrackingPayload(
  trackingId: string,
  options: PublicTrackingOptions
): Promise<unknown> {
  const preferred = state.__txPublicTrackingMethod ?? "POST";
  const other: Method = preferred === "GET" ? "POST" : "GET";
  // The third try covers the system switching between our first two requests.
  const attempts: Method[] = [preferred, other, preferred];
  let refused = "";
  for (const method of attempts) {
    const response = await request(trackingId, method, options);
    const text = await response.text();
    if (response.status === 405) {
      refused = `${method} 405: ${text.slice(0, 120).replace(/\s+/g, " ")}`;
      continue;
    }
    if (response.status === 422) {
      state.__txPublicTrackingMethod = method;
      throw new CourierWaybillNotFoundError(trackingId, text.slice(0, 160).replace(/\s+/g, " "));
    }
    if (!response.ok) {
      throw new Error(`Public tracking failed for ${trackingId} (${method} ${response.status}): ${text.slice(0, 160)}`);
    }
    state.__txPublicTrackingMethod = method;
    return normalizePublicTrackingPayload(JSON.parse(text) as unknown);
  }
  throw new Error(`Public tracking refused both GET and POST for ${trackingId} (${refused})`);
}

/**
 * New-system timestamps ("2026-12-21T09:50:21.121503", Sri Lanka time) in the
 * old system's form ("2026-12-21 09:50:21"). The delivery sync keys events on
 * this text, so one event must read the same from either system.
 */
export function courierLocalTimestamp(value: string): string {
  const text = value.trim();
  const local = text.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.\d+)?$/);
  if (local) return `${local[1]} ${local[2]}`;
  const parsed = new Date(text);
  if (/(?:Z|[+-]\d\d:?\d\d)$/i.test(text) && !Number.isNaN(parsed.getTime())) {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Colombo",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
      })
        .formatToParts(parsed)
        .map((part) => [part.type, part.value])
    );
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
  }
  return text;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Reshape a new-system answer into the old one; old answers pass through. */
export function normalizePublicTrackingPayload(payload: unknown): unknown {
  const data = (payload as { data?: unknown } | null)?.data;
  if (!data || Array.isArray(data) || typeof data !== "object") return payload;
  const details = data as Record<string, unknown>;
  const rows = Array.isArray(details.status_history) ? details.status_history : [];
  const history = rows.flatMap((row) => {
    const item = (row ?? {}) as Record<string, unknown>;
    const name = text(item.name) ?? text(item.status_name);
    const at = text(item.added_date) ?? text(item.status_created_at);
    if (!name || !at) return [];
    return [{ status_name: name, status_created_at: courierLocalTimestamp(at), remarks: text(item.remarks) }];
  });
  return {
    data: [
      {
        key: "order_details",
        value: [
          {
            ...details,
            current_status: text(details.current_status),
            branch_name: text(details.branch_name) ?? text(details.branch) ?? text(details.current_branch),
          },
        ],
      },
      { key: "tracking_history", value: history },
    ],
  };
}
