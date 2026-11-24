import assert from "node:assert/strict";
import { test } from "node:test";
import { deliveryFee, orderTotal } from "../src/order.js";

test("one of each dish adds up", () => {
  const items = [
    { name: "Saltah", price: 3500, quantity: 1 },
    { name: "Bint al-Sahn", price: 2500, quantity: 1 },
  ];
  assert.equal(orderTotal(items), 6000);
});

test("two of a dish cost twice as much", () => {
  const items = [{ name: "Saltah", price: 3500, quantity: 2 }];
  assert.equal(orderTotal(items), 7000);
});

test("delivery is free from 10,000 rials", () => {
  assert.equal(deliveryFee(10000), 0);
  assert.equal(deliveryFee(9999), 1000);
});
