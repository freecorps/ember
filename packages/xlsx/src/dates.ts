// Dates: a number of days with a format that shows one. A file has no zone, so neither has the text.

/**
 * What a number format shows. `Elapsed` (`[h]:mm`) is a duration, not a time of the day. `Either`: a date in one language and a
 * time in another, and the file does not say which it was written in: the number says.
 */
export const Shows = { Number: 0, Date: 1, DateTime: 2, Time: 3, Elapsed: 4, Either: 5 } as const;
export type Shows = (typeof Shows)[keyof typeof Shows];

const DAY = 86_400;
/** 31 December 9999, the last day that Excel has. */
const LAST = 253_402_214_400;

/**
 * The formats that a file names by number alone, by ECMA-376 Part 1, 18.8.30: 14 to 22 and 45 to 47 in every language, 27 to 36
 * and 50 to 58 in Chinese, Japanese and Korean, 71 to 81 in Thai. 34, 35, 55 and 56 are times in Chinese and dates in Japanese
 * and Korean, and 52 and 53 are times in the Chinese of Taiwan and dates in the others.
 */
export function builtIn(id: number): Shows {
  if (id === 34 || id === 35 || id === 52 || id === 53 || id === 55 || id === 56) return Shows.Either;
  if ((id >= 14 && id <= 17) || (id >= 27 && id <= 31) || id === 36 || (id >= 50 && id <= 58) || (id >= 71 && id <= 74) || id === 81) return Shows.Date;
  if ((id >= 18 && id <= 21) || id === 32 || id === 33 || id === 45 || id === 47 || id === 75 || id === 76 || id === 78 || id === 80) return Shows.Time;
  return id === 22 || id === 77 ? Shows.DateTime : id === 46 || id === 79 ? Shows.Elapsed : Shows.Number;
}

/**
 * A format cut in pieces, each character in one of them, by the first of these that it starts: a text in quotes, a character
 * after `\`, `_` or `*`, brackets, "General" (in Chinese too), a half of the day, an exponent, a word, the rest.
 */
const PIECES = /"[^"]*"?|[\\_*][^]?|(\[[^\]]*\]?)|(general|g\/通用格式)|(am\/pm|a\/p)|e[+-]|((?:(?!am\/pm|a\/p)[a-z\u00c0-\u024f])+)|;|[^"\\_*[;a-z\u00c0-\u024f]+/gi;
/** A word that is made of a date's codes; `T` and `Z` may stand between them. "ppm", "days" and "Standard" are only words. */
const CODES = /^(?:[ymdhsgebtz]|aaa+(?!a))+$/;

/** By the format's first section: what it shows of a number that is not negative. */
export function showsOf(format: string): Shows {
  const codes: string[] = [];
  let [half, seconds] = [false, false];
  for (const [piece, bracket, general, ampm, word] of format.matchAll(PIECES)) {
    if (piece === ";") break;
    if (bracket !== undefined) {
      if (/^\[(?:h+|m+|s+)\]$/i.test(piece)) return Shows.Elapsed;
    } else if (ampm) half = true;
    else if (word) {
      const lower = word.toLowerCase();
      if (CODES.test(lower)) for (const code of lower.match(/([ymdhsgeb])\1*|aaa+/g) ?? []) {
        codes.push(code);
        seconds ||= code.startsWith("s");
      }
    } else if (general) return Shows.Number;
    // A digit's place, unless it is of a second's fraction (`ss.000`): "0 m" is metres.
    else if (!seconds && !/^["\\_*]/.test(piece) && /[0#?]/.test(piece)) return Shows.Number;
  }
  let [date, time] = [false, half];
  codes.forEach((c, i) => {
    if (/^[hs]/.test(c) || (c.startsWith("m") && c.length < 3 && (codes[i - 1]?.startsWith("h") || codes[i + 1]?.startsWith("s")))) time = true;
    else date = true;
  });
  return date ? (time ? Shows.DateTime : Shows.Date) : time ? Shows.Time : Shows.Number;
}

/** Seconds since 1970 of the day 0. */
const epoch = (from1904: boolean) => (from1904 ? -24_107 : -25_569) * DAY;

// Of the calendar, in whole numbers: a cell's date costs more than the cell when it goes through `Date` and `toISOString`.
// Both count years from March, so that a leap day is a year's last, in the 400 years after which the calendar repeats.
/** Days since 1970. */
function dayOf(year: number, month: number, day: number): number {
  const y = month < 3 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const of = y - era * 400;
  return era * 146_097 + of * 365 + Math.floor(of / 4) - Math.floor(of / 100) + Math.floor((153 * (month < 3 ? month + 9 : month - 3) + 2) / 5) + day - 1 - 719_468;
}
const TWO = Array.from({ length: 100 }, (_, i) => String(i).padStart(2, "0"));
/** `2026-12-25`, of the years 0 to 9999. */
function dayText(days: number): string {
  const z = days + 719_468;
  const era = Math.floor(z / 146_097);
  const of = z - era * 146_097;
  const y = Math.floor((of - Math.floor(of / 1_460) + Math.floor(of / 36_524) - Math.floor(of / 146_096)) / 365);
  const d = of - (365 * y + Math.floor(y / 4) - Math.floor(y / 100));
  const m = Math.floor((5 * d + 2) / 153);
  const year = y + era * 400 + (m > 9 ? 1 : 0);
  return `${TWO[Math.floor(year / 100)]}${TWO[year % 100]}-${TWO[m > 9 ? m - 9 : m + 3]}-${TWO[d - Math.floor((153 * m + 2) / 5) + 1]}`;
}
/** `10:30:00`, of the seconds of a day. */
const timeText = (s: number) => `${TWO[Math.floor(s / 3600)]}:${TWO[Math.floor(s / 60) % 60]}:${TWO[s % 60]}`;
/** `at`: seconds since 1970. */
function textOf(at: number, withTime: boolean): string {
  const day = Math.floor(at / DAY);
  return withTime ? `${dayText(day)}T${timeText(at - day * DAY)}` : dayText(day);
}

/**
 * The text of a cell's number, or the number itself where there is no such date: a negative one, one after the year 9999,
 * and with the dates from 1900 the day 0 and the day 60, Excel's 29 February 1900. To the nearest second, once, for the
 * number as a whole: 10:29:59.7 is 10:30:00.
 */
export function dateOf(n: number, shows: Shows, from1904: boolean): string | number {
  if (shows === Shows.Number || shows === Shows.Elapsed || n < 0) return n;
  if (shows === Shows.Either) shows = n < 1 ? Shows.Time : Shows.Date;
  const seconds = Math.round(n * DAY);
  // A time of the day alone, or on no day.
  if (n < 1 && shows !== Shows.Date && (shows === Shows.Time || !from1904)) return timeText(seconds % DAY);
  const day = Math.floor(seconds / DAY);
  if (!from1904 && (day === 0 || day === 60)) return n;
  // Excel's 1900 is a leap year, which it was not: the days before its 29 February are one off.
  const at = seconds + epoch(from1904) + (!from1904 && day < 60 ? DAY : 0);
  if (!(at < LAST + DAY)) return n;
  return textOf(at, shows !== Shows.Date || seconds % DAY !== 0);
}

const ISO = /^(?:(\d{4})-(\d\d)-(\d\d))?(?:(?:^|T)(\d\d):(\d\d)(?::(\d\d)(?:\.(\d{1,9}))?)?)?(?:Z|[+-]\d\d:\d\d)?$/;
const MONTHS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** A date that the file has as text. */
export interface IsoDate {
  /** To the nearest second since 1970; of a time alone, since midnight. */
  readonly at: number;
  readonly day: boolean;
  readonly time: boolean;
}
/** Of `t="d"`, ISO 8601; undefined: it is none. A zone in it is left out. */
export function parseIso(text: string): IsoDate | undefined {
  const m = ISO.exec(text.trim());
  if (!m) return undefined;
  const [day, time] = [m[1] !== undefined, m[4] !== undefined];
  if (!day && !time) return undefined;
  let at = 0;
  if (day) {
    const [year, month, date] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const leap = month === 2 && year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 1 : 0;
    if (month < 1 || month > 12 || date < 1 || date > MONTHS[month - 1]! + leap) return undefined;
    at = dayOf(year, month, date) * DAY;
  }
  if (time) {
    const [hour, minute, second] = [Number(m[4]), Number(m[5]), Number(m[6] ?? 0)];
    // (24:00 is the end of the day, and there is nothing after it.)
    if (hour > 24 || minute > 59 || second > 59 || (hour === 24 && (minute || second || Number(m[7] ?? 0)))) return undefined;
    at += hour * 3600 + minute * 60 + second + (m[7] !== undefined && m[7].charCodeAt(0) >= 53 ? 1 : 0);
  }
  // (Nothing is rounded to after the last day.)
  return { at: Math.min(at, LAST + DAY - 1), day, time };
}

/**
 * As the same date in a number would be, by the cell's format. Where that has no date for it (before 1900), or the cell has no
 * format of one, the text itself, in the same form.
 */
export function isoDate({ at, day, time }: IsoDate, shows: Shows, from1904: boolean, dates: "text" | "number"): string | number {
  const n = day ? (at - epoch(from1904)) / DAY - (!from1904 && at < epoch(false) + 61 * DAY ? 1 : 0) : at / DAY;
  if (dates === "number" || shows === Shows.Elapsed) return n;
  const shown = shows === Shows.Number ? n : dateOf(n, shows, from1904);
  if (typeof shown === "string") return shown;
  return day ? textOf(at, time) : timeText(at % DAY);
}
