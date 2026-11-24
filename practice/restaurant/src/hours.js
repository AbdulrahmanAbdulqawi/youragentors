// When the restaurant takes bookings: from 12:00 until 22:00.

export const OPENS = "12:00";
export const CLOSES = "22:00";

/**
 * @param {string} time What the guest typed, such as "13:30" or "9:30".
 * @returns {boolean} Whether a table can be booked at that time.
 */
export function isOpen(time) {
  return time >= OPENS && time < CLOSES;
}
