import assert from "node:assert/strict";
import { test } from "node:test";
import { buildBooking, isValidBooking } from "../src/booking.js";

test("the guest's name is kept without spaces around it", () => {
  const booking = buildBooking({ name: "  Salem ", guests: "4", date: "24/11/2026", time: "19:00" });
  assert.equal(booking.name, "Salem");
});

test("the number of guests is a number", () => {
  const booking = buildBooking({ name: "Salem", guests: "4", date: "24/11/2026", time: "19:00" });
  assert.equal(booking.guests, 4);
});

test("the date is sent as year-month-day", () => {
  const booking = buildBooking({ name: "Salem", guests: "4", date: "24/11/2026", time: "19:00" });
  assert.equal(booking.date, "2026-11-24");
});

test("a booking for 13 guests is refused", () => {
  assert.equal(isValidBooking({ name: "Salem", guests: 13, date: "2026-11-24", time: "19:00" }), false);
});
