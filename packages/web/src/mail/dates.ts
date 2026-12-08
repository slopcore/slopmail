const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const day = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const month = new Intl.DateTimeFormat(undefined, { month: "short" });
const full = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

/**
 * The date on a message card, shorter the older it is: today's time, then the day within this month, then the
 * month within this year, then the month and year ("Mar '24"). By the device's own calendar.
 */
export function listDate(at: number, now = new Date()): string {
  const d = new Date(at);
  if (d.getFullYear() !== now.getFullYear()) return `${month.format(d)} '${String(d.getFullYear() % 100).padStart(2, "0")}`;
  if (d.getMonth() !== now.getMonth()) return month.format(d);
  return d.getDate() === now.getDate() ? time.format(d) : day.format(d);
}

/** The whole date and time, for the card's tooltip. */
export const fullDate = (at: number): string => full.format(new Date(at));
