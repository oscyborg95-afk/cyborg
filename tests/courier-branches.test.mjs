import assert from "node:assert/strict";
import test from "node:test";

const {
  branchDisplayName,
  branchHue,
  findCourierBranch,
  formatPhone,
  phoneHref,
} = await import("../lib/courier-branches.ts");
const { extractPublicTrackingBranch } = await import("../lib/delivery-events.ts");

test("matches the courier's spellings to the branch directory", () => {
  assert.equal(findCourierBranch("MATARA")?.name, "Matara");
  assert.equal(findCourierBranch("Colombo Metro")?.name, "Colombo Metro");
  assert.equal(findCourierBranch("Kurunagala")?.name, "Kurunegala");
  assert.equal(findCourierBranch("Waththala")?.name, "Wattala");
  assert.equal(findCourierBranch("Ja Ela")?.name, "Ja-Ela");
  assert.equal(findCourierBranch("Nowhere"), null);
  assert.equal(findCourierBranch(""), null);
});

test("tidies published phone numbers", () => {
  assert.equal(formatPhone("760954717"), "076 095 4717");
  assert.equal(formatPhone("0760954786"), "076 095 4786");
  assert.equal(formatPhone("076 095 4721"), "076 095 4721");
  assert.deepEqual(findCourierBranch("Homagama")?.phones, ["076 095 4716", "076 296 5303"]);
  assert.equal(phoneHref("076 095 4721"), "tel:+94760954721");
});

test("gives each branch a stable display name and colour", () => {
  assert.equal(branchDisplayName("KEGALLE"), "Kegalle");
  assert.equal(branchDisplayName("NEW BRANCH"), "New Branch");
  assert.equal(branchHue("MATARA"), branchHue("Matara"));
  assert.notEqual(branchHue("Matara"), branchHue("Galle"));
});

test("reads branch_name from the public tracking response", () => {
  assert.equal(
    extractPublicTrackingBranch({
      data: [
        { key: "order_details", value: [{ branch_name: " Wennappuwa ", current_status: "Out for Delivery" }] },
        { key: "tracking_history", value: [] },
      ],
    }),
    "Wennappuwa"
  );
  assert.equal(extractPublicTrackingBranch({ data: [{ key: "order_details", value: [{ branch_name: null }] }] }), null);
  assert.equal(extractPublicTrackingBranch({ data: null }), null);
});
