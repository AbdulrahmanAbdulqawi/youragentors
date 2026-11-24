// Turns what a guest typed in the booking form into the request the
// restaurant's booking system receives.

/** "24/11/2026" (day/month/year, as the form shows it) as "2026-11-24". */
export function toIsoDate(text) {
  const [day, month, year] = text.trim().split("/");
  return `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
}

/**
 * @param {{ name: string, guests: string, date: string, time: string }} form
 *   What the guest typed. The date field shows days first: "24/11/2026".
 * @returns {{ name: string, guests: number, date: string, time: string }}
 *   The booking system expects the date as year-month-day: "2026-11-24".
 */
export function buildBooking(form) {
  return {
    name: form.name.trim(),
    guests: Number(form.guests),
    date: toIsoDate(form.date),
    time: form.time,
  };
}

/** A booking needs a name and between 1 and 12 guests. */
export function isValidBooking(booking) {
  return booking.name.length > 0 && Number.isInteger(booking.guests) && booking.guests >= 1 && booking.guests <= 12;
}
