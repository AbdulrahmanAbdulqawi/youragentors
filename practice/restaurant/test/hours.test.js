import assert from "node:assert/strict";
import { test } from "node:test";
import { isOpen } from "../src/hours.js";

test("bookings are taken at lunch time", () => {
  assert.equal(isOpen("13:00"), true);
});

test("no bookings after closing", () => {
  assert.equal(isOpen("23:00"), false);
});
