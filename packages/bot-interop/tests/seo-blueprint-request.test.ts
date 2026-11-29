import assert from "node:assert/strict";
import test from "node:test";
import {
  availableSlotsErrors,
  CONTENT_SLOTS,
  type ContentSlot,
  canonicalSlotOrder,
  type SEOContentBlueprintRequestRoute,
  unavailableTargetSlots,
} from "../src/index.js";

test("available_slots absent is valid and leaves target slots unconstrained", () => {
  assert.deepEqual(availableSlotsErrors(undefined), []);
  assert.deepEqual(unavailableTargetSlots(["faq", "trust"], undefined), []);
});

test("available_slots accepts canonical slots, each once, including empty", () => {
  assert.deepEqual(availableSlotsErrors([]), []);
  assert.deepEqual(availableSlotsErrors([...CONTENT_SLOTS]), []);
});

test("available_slots rejects a non-array, an unknown slot and a repeat", () => {
  assert.equal(availableSlotsErrors("faq").length, 1);
  assert.deepEqual(availableSlotsErrors(["faq", "hero"]), [
    "available_slots[1] is not a content slot: hero",
  ]);
  assert.deepEqual(availableSlotsErrors(["faq", "faq"]), ["available_slots[1] repeats faq"]);
});

test("unavailable target slots are the ones the route cannot present, in request order", () => {
  const available: ContentSlot[] = ["primary_offer", "conversion"];
  assert.deepEqual(unavailableTargetSlots(["faq", "primary_offer", "trust"], available), [
    "faq",
    "trust",
  ]);
  assert.deepEqual(unavailableTargetSlots(["conversion"], available), []);
  assert.deepEqual(unavailableTargetSlots(["conversion"], []), ["conversion"]);
});

test("canonical slot order is deduplicated and follows CONTENT_SLOTS", () => {
  assert.deepEqual(canonicalSlotOrder(["conversion", "faq", "primary_offer", "faq"]), [
    "primary_offer",
    "faq",
    "conversion",
  ]);
});

test("a request route carries available slots as an optional field", () => {
  const legacy: SEOContentBlueprintRequestRoute = { route_id: "/", path: "/", purpose: "Home" };
  const current: SEOContentBlueprintRequestRoute = {
    ...legacy,
    available_slots: ["primary_offer", "conversion"],
  };
  assert.equal(legacy.available_slots, undefined);
  assert.deepEqual(availableSlotsErrors(current.available_slots), []);
});
