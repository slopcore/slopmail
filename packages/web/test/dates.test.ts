import { describe, expect, it } from "vitest";
import { listDate } from "../src/mail/dates";

describe("listDate", () => {
  const now = new Date(2026, 11, 8, 9, 0);
  const at = (y: number, m: number, d: number, h = 12) => listDate(new Date(y, m, d, h).getTime(), now);
  const fmt = (o: Intl.DateTimeFormatOptions, d: Date) => new Intl.DateTimeFormat(undefined, o).format(d);

  it("shows the time today and the day earlier this month, even just before midnight", () => {
    expect(at(2026, 11, 8, 0)).toBe(fmt({ hour: "numeric", minute: "2-digit" }, new Date(2026, 11, 8, 0)));
    expect(at(2026, 11, 7, 23)).toBe(fmt({ month: "short", day: "numeric" }, new Date(2026, 11, 7)));
  });

  it("shows the month for earlier this year, and month with year before that", () => {
    const mar = fmt({ month: "short" }, new Date(2026, 2, 1));
    const jul = fmt({ month: "short" }, new Date(2026, 6, 1));
    expect(at(2026, 2, 8)).toBe(mar);
    expect(at(2024, 2, 8)).toBe(`${mar} '24`);
    expect(at(2025, 6, 30)).toBe(`${jul} '25`);
    expect(at(2005, 6, 30)).toBe(`${jul} '05`);
  });
});
