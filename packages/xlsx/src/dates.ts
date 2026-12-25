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
  if (n < 1 && shows !== Shows.Date && (shows === Shows.Time || !from1904)) return new Date((seconds % DAY) * 1000).toISOString().slice(11, 19);
  const day = Math.floor(seconds / DAY);
  if (!from1904 && (day === 0 || day === 60)) return n;
  // Excel's 1900 is a leap year, which it was not: the days before its 29 February are one off.
  const at = seconds + epoch(from1904) + (!from1904 && day < 60 ? DAY : 0);
  if (!(at < LAST + DAY)) return n;
  return new Date(at * 1000).toISOString().slice(0, shows === Shows.Date && seconds % DAY === 0 ? 10 : 19);
}

/**
 * A date that the file has as text (`t="d"`, ISO 8601), as the same date in a number would be, by the cell's format; undefined:
 * it is none. Where that has no date for it (before 1900), or the cell has no format of one, the text itself, in the same form.
 * A zone in it is left out.
 */
export function isoDate(text: string, shows: Shows, from1904: boolean, dates: "text" | "number"): string | number | undefined {
  const [, day, time] = /^(\d{4}-\d\d-\d\d)?(?:(?:^|T)(\d\d:\d\d(?::\d\d(?:\.\d{1,9})?)?))?(?:Z|[+-]\d\d:\d\d)?$/.exec(text.trim()) ?? [];
  if (day === undefined && time === undefined) return undefined;
  const ms = Date.parse(`${day ?? "1970-01-01"}T${time ?? "00:00"}Z`);
  // (`Date.parse` takes 30 February for 2 March.)
  if (Number.isNaN(ms) || (day !== undefined && new Date(Date.parse(`${day}T00:00Z`)).toISOString().slice(0, 10) !== day)) return undefined;
  // (Nothing is rounded to after the last day.)
  const at = Math.min(Math.round(ms / 1000), LAST + DAY - 1);
  const n = day === undefined ? at / DAY : (at - epoch(from1904)) / DAY - (!from1904 && at < epoch(false) + 61 * DAY ? 1 : 0);
  if (dates === "number" || shows === Shows.Elapsed) return n;
  const shown = shows === Shows.Number ? n : dateOf(n, shows, from1904);
  if (typeof shown === "string") return shown;
  const iso = new Date(at * 1000).toISOString();
  return day === undefined ? iso.slice(11, 19) : iso.slice(0, time === undefined ? 10 : 19);
}
