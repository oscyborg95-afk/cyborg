import assert from "node:assert/strict";
import test from "node:test";

const {
  CourierWaybillNotFoundError,
  courierLocalTimestamp,
  fetchPublicTrackingPayload,
  normalizePublicTrackingPayload,
} = await import("../lib/public-tracking.ts");
const {
  canonicalWebhookStatus,
  extractPublicTrackingBranch,
  extractPublicTrackingHistory,
  normalizeCourierHistory,
  normalizeDeliveryStatus,
} = await import("../lib/delivery-events.ts");
const { normalizeCourierWebhookStatus } = await import("../lib/courier-webhook.ts");

// Shapes as Trans Express returned them on 2026-12-21 (customer details made up).
const OLD_SYSTEM = {
  status_code: 200,
  message: "success",
  data: [
    {
      key: "order_details",
      value: [{ waybill_id: "BH515713", order_no: "DC-3605", branch_name: null, current_status: "Processing" }],
    },
    {
      key: "tracking_history",
      value: [{ status_name: "Processing", status_created_at: "2026-12-21 00:13:59", remarks: "Enter by J-nex" }],
    },
  ],
  error: null,
};

const NEW_SYSTEM = {
  data: {
    weight: 0,
    waybill_id: "BEE01270",
    order_no: "DC-3608",
    customer_name: "Test Customer",
    placed_date: "2026-12-21T09:50:21.121503",
    current_status: "PROCESSING",
    status_history: [{ name: "PROCESSING", remarks: "Enter by J-nex", added_date: "2026-12-21T09:50:21.121503" }],
  },
};

const OLD_405 = '{"message": "The POST method is not supported for route api/v1/tracking."}';
const NEW_405 =
  '{"exceptionResponse":{"code":1002,"message":"Something went wrong !"},"exceptionLogger":"Request method \'GET\' is not supported"}';

function fakeFetch(replies) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const method = init.method ?? "GET";
    calls.push(method);
    const reply = replies.shift();
    assert.ok(reply, `unexpected ${method} request`);
    return new Response(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body), {
      status: reply.status,
    });
  };
  return { impl, calls };
}

const URL_ = "https://api.example.test/api/v1/tracking";

test.beforeEach(() => {
  delete globalThis.__txPublicTrackingMethod;
});

test("old-system answers pass through unchanged", () => {
  assert.equal(normalizePublicTrackingPayload(OLD_SYSTEM), OLD_SYSTEM);
});

test("new-system answers read like old ones", () => {
  const payload = normalizePublicTrackingPayload(NEW_SYSTEM);
  assert.deepEqual(extractPublicTrackingHistory(payload), [
    { status_name: "PROCESSING", status_created_at: "2026-12-21 09:50:21", remarks: "Enter by J-nex" },
  ]);
  assert.equal(extractPublicTrackingBranch(payload), null);
  const details = payload.data.find((section) => section.key === "order_details").value[0];
  assert.equal(details.current_status, "PROCESSING");
  assert.equal(details.waybill_id, "BEE01270");
  assert.equal(
    extractPublicTrackingBranch(normalizePublicTrackingPayload({ data: { ...NEW_SYSTEM.data, branch_name: " Kandy " } })),
    "Kandy"
  );
});

const branchOf = (...status_history) =>
  extractPublicTrackingBranch(normalizePublicTrackingPayload({ data: { ...NEW_SYSTEM.data, status_history } }));

test("the branch is read from the new system's history remarks", () => {
  const assigned = {
    name: "COLLECTED_FROM_WAREHOUSE",
    remarks: "Weight is 1.00 KGs. \nOrder Assigned to KADUWELA Branch.",
    added_date: "2026-12-22T01:13:42.155",
  };
  const dispatched = {
    name: "DISPATCHED_TO_DESTINATION",
    remarks: "Dispatched to Destination: KADUWELA Branch.",
    added_date: "2026-12-22T01:16:01.266",
  };
  const received = {
    name: "RECEIVED_AT_DESTINATION",
    remarks: "Original Branch KADUWELA",
    added_date: "2026-12-22T09:22:10.274776",
  };
  for (const row of [assigned, dispatched, received]) assert.equal(branchOf(row), "KADUWELA");
  assert.equal(branchOf({ ...dispatched, remarks: "Dispatched to Destination: Kandy" }), "Kandy");
  assert.equal(
    branchOf({
      name: "RECEIVED_AT_TEMPORARY_BRANCH",
      remarks: "Temporary Branch Head Office (Customer Pickup). Original Branch Matale",
      added_date: "2026-12-22T10:00:00",
    }),
    "Head Office (Customer Pickup)"
  );
});

test("a re-routed parcel shows its latest branch, and riders are not branches", () => {
  const first = { name: "RECEIVED_AT_DESTINATION", remarks: "Original Branch KANDY", added_date: "2026-12-20T09:00:00" };
  const suggested = {
    name: "DIFFERENT_DESTINATION",
    remarks: "Order Suggested to Matale Branch.",
    added_date: "2026-12-20T10:00:00",
  };
  const rerouted = {
    name: "DISPATCHED_TO_DESTINATION",
    remarks: "Dispatched to Destination: Matale Branch.",
    added_date: "2026-12-21T01:00:00",
  };
  const rider = { name: "OUT_FOR_DELIVERY", remarks: "Assigned to A. Rider (Chilaw).", added_date: "2026-12-21T09:00:00" };
  assert.equal(branchOf(suggested, first), "KANDY");
  assert.equal(branchOf(first, suggested, rerouted, rider), "Matale");
  assert.equal(branchOf(rider), null);
});

test("new-system timestamps take the old form, in Sri Lanka time", () => {
  assert.equal(courierLocalTimestamp("2026-12-21T09:50:21.121503"), "2026-12-21 09:50:21");
  assert.equal(courierLocalTimestamp("2026-12-21 00:13:59"), "2026-12-21 00:13:59");
  assert.equal(courierLocalTimestamp("2026-12-21T04:20:21Z"), "2026-12-21 09:50:21");
  assert.equal(courierLocalTimestamp("2026-12-21T09:50:21+05:30"), "2026-12-21 09:50:21");
});

test("one courier event keeps one dedupe key whichever system reports it", () => {
  const fromOld = extractPublicTrackingHistory({
    data: [
      {
        key: "tracking_history",
        value: [{ status_name: "Delivered", status_created_at: "2026-12-22 14:05:00", remarks: "Delivered to customer" }],
      },
    ],
  });
  const fromNew = extractPublicTrackingHistory(
    normalizePublicTrackingPayload({
      data: {
        waybill_id: "BH515713",
        current_status: "DELIVERED",
        status_history: [{ name: "DELIVERED", remarks: "Delivered to customer", added_date: "2026-12-22T14:05:00.000431" }],
      },
    })
  );
  const [oldEvent] = normalizeCourierHistory("BH515713", fromOld);
  const [newEvent] = normalizeCourierHistory("BH515713", fromNew);
  assert.equal(oldEvent.status, "delivered");
  assert.equal(newEvent.eventKey, oldEvent.eventKey);
  assert.equal(newEvent.occurredAt, oldEvent.occurredAt);
});

test("asks the new system first", async () => {
  const { impl, calls } = fakeFetch([{ status: 200, body: NEW_SYSTEM }]);
  await fetchPublicTrackingPayload("BEE01270", { url: URL_, fetchImpl: impl });
  assert.deepEqual(calls, ["POST"]);
});

test("switches to POST when the new system refuses GET, and remembers it", async () => {
  globalThis.__txPublicTrackingMethod = "GET";
  const first = fakeFetch([
    { status: 405, body: NEW_405 },
    { status: 200, body: NEW_SYSTEM },
  ]);
  const payload = await fetchPublicTrackingPayload("BEE01270", { url: URL_, fetchImpl: first.impl });
  assert.deepEqual(first.calls, ["GET", "POST"]);
  assert.equal(extractPublicTrackingHistory(payload).length, 1);

  const second = fakeFetch([{ status: 200, body: NEW_SYSTEM }]);
  await fetchPublicTrackingPayload("BEE01271", { url: URL_, fetchImpl: second.impl });
  assert.deepEqual(second.calls, ["POST"]);
});

test("switches back to GET when the old system answers again", async () => {
  globalThis.__txPublicTrackingMethod = "POST";
  const { impl, calls } = fakeFetch([
    { status: 405, body: OLD_405 },
    { status: 200, body: OLD_SYSTEM },
  ]);
  const payload = await fetchPublicTrackingPayload("BH515713", { url: URL_, fetchImpl: impl });
  assert.deepEqual(calls, ["POST", "GET"]);
  assert.deepEqual(payload, OLD_SYSTEM);
  assert.equal(extractPublicTrackingHistory(payload)[0].status_created_at, "2026-12-21 00:13:59");
  assert.equal(globalThis.__txPublicTrackingMethod, "GET");
});

test("sends the waybill as a query on GET and as JSON on POST", async () => {
  globalThis.__txPublicTrackingMethod = "GET";
  const seen = [];
  const impl = async (url, init = {}) => {
    seen.push({ method: init.method ?? "GET", url: String(url), body: init.body ?? null });
    return seen.length === 1
      ? new Response(NEW_405, { status: 405 })
      : new Response(JSON.stringify(NEW_SYSTEM), { status: 200 });
  };
  await fetchPublicTrackingPayload("BEE01270", { url: URL_, fetchImpl: impl });
  assert.equal(seen[0].url, `${URL_}?waybill_id=BEE01270`);
  assert.equal(seen[1].url, URL_);
  assert.deepEqual(JSON.parse(seen[1].body), { waybill_id: "BEE01270" });
});

test("a waybill the courier does not have is reported as such", async () => {
  const { impl } = fakeFetch([
    {
      status: 422,
      body: { status_code: 422, message: "Invalid data provided", error: { waybill_id: ["The selected waybill id is invalid."] } },
    },
  ]);
  await assert.rejects(
    fetchPublicTrackingPayload("BEE01625", { url: URL_, fetchImpl: impl }),
    (error) => error instanceof CourierWaybillNotFoundError && /BEE01625/.test(error.message)
  );
});

test("gives up after both methods are refused", async () => {
  const { impl, calls } = fakeFetch([
    { status: 405, body: OLD_405 },
    { status: 405, body: NEW_405 },
    { status: 405, body: OLD_405 },
  ]);
  await assert.rejects(
    fetchPublicTrackingPayload("BH515713", { url: URL_, fetchImpl: impl }),
    /refused both GET and POST/
  );
  assert.deepEqual(calls, ["POST", "GET", "POST"]);
});

test("other courier errors still fail loudly", async () => {
  const { impl } = fakeFetch([{ status: 500, body: "Server Error" }]);
  await assert.rejects(fetchPublicTrackingPayload("BH515713", { url: URL_, fetchImpl: impl }), /POST 500/);
});

test("the new system's branch and re-routing statuses are not customer news", () => {
  assert.equal(normalizeDeliveryStatus("RETURN_TO_BRANCH_RESCHEDULED"), "branch_rescheduled");
  assert.equal(normalizeDeliveryStatus("Returned to Branch Rescheduled"), "branch_rescheduled");
  assert.equal(normalizeDeliveryStatus("RETURN_TO_BRANCH_FAILED"), "branch_failed");
  assert.equal(normalizeDeliveryStatus("RESCHEDULED"), "rescheduled");
  assert.equal(normalizeDeliveryStatus("RETURNED_TO_HO"), "returned_to_ho");
  for (const status of ["RETURN_TO_HO_INVALID", "RECEIVED_BY_HO_INVALID", "DIFFERENT_DESTINATION"]) {
    assert.equal(normalizeDeliveryStatus(status), null);
    assert.equal(normalizeCourierWebhookStatus(status), "in_transit");
    assert.equal(canonicalWebhookStatus({ status: normalizeCourierWebhookStatus(status), rawStatus: status }), null);
  }
});
