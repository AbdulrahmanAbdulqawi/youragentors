// The price of a takeaway order.

/**
 * @param {{ name: string, price: number, quantity: number }[]} items
 * @returns {number} The total to pay, in rials.
 */
export function orderTotal(items) {
  return items.reduce((sum, item) => sum + item.price * item.quantity, 0);
}

/** Delivery is free from 10,000 rials; under that it costs 1,000. */
export function deliveryFee(total) {
  return total >= 10000 ? 0 : 1000;
}
