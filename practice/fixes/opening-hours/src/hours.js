// When the restaurant takes bookings: from 12:00 until 22:00.

export const OPENS = "12:00";
export const CLOSES = "22:00";

/** "9:30" or "09:30" as minutes after midnight: 570. */
function minutes(time) {
  const [hours, mins] = time.trim().split(":").map(Number);
  return hours * 60 + mins;
}

/**
 * @param {string} time What the guest typed, such as "13:30" or "9:30".
 * @returns {boolean} Whether a table can be booked at that time.
 */
export function isOpen(time) {
  const at = minutes(time);
  return at >= minutes(OPENS) && at < minutes(CLOSES);
}
