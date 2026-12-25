// Dates: a number of days with a format that shows one. A file has no zone, so neither has the text.

/** What a number format shows. `Elapsed` (`[h]:mm`) is a duration, not a time of the day. */
export const Shows = { Number: 0, Date: 1, DateTime: 2, Time: 3, Elapsed: 4 } as const;
export type Shows = (typeof Shows)[keyof typeof Shows];

const DAY = 86_400;
/** 31 December 9999, the last day that Excel has. */
const LAST = 253_402_214_400;

/** The formats that a file names by number alone. 27 to 36 and 50 to 58 are dates and times of Chinese, Japanese and Korean files. */
export function builtIn(id: number): Shows {
  if ((id >= 14 && id <= 17) || (id >= 27 && id <= 31) || id === 36 || (id >= 50 && id <= 58)) return Shows.Date;
  if ((id >= 18 && id <= 21) || (id >= 32 && id <= 35) || id === 45 || id === 47) return Shows.Time;
  return id === 22 ? Shows.DateTime : id === 46 ? Shows.Elapsed : Shows.Number;
}

/** By the format's first section: what it shows of a number that is not negative. */
export function showsOf(format: string): Shows {
  // Texts, escaped characters, fillers; then the brackets, all but those of an elapsed time.
  const bare = format.replace(/"[^"]*"?|[\\_*][^]/g, "").split(";")[0]!;
  if (/\[(?:h+|m+|s+)\]/i.test(bare)) return Shows.Elapsed;
  const parts = bare.replace(/\[[^\]]*\]|general|e[+-]/gi, "").toLowerCase().match(/am\/pm|a\/p|a{3,}|y+|e+|g+|b+|d+|m+|h+|s+/g) ?? [];
  let [date, time] = [false, false];
  const around = parts.filter((p) => !p.includes("/"));
  around.forEach((p, i) => {
    if (/^[hs]/.test(p) || (p.startsWith("m") && p.length < 3 && (around[i - 1]?.startsWith("h") || around[i + 1]?.startsWith("s")))) time = true;
    else date = true;
  });
  return date ? (time ? Shows.DateTime : Shows.Date) : time || parts.length ? Shows.Time : Shows.Number;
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

/** A date that the file has as text (`t="d"`, ISO 8601), in the same form; undefined: it is none. A zone in it is left out. */
export function isoDate(text: string, number: boolean, from1904: boolean): string | number | undefined {
  const [, day, time] = /^(\d{4}-\d\d-\d\d)?(?:(?:^|T)(\d\d:\d\d(?::\d\d(?:\.\d{1,9})?)?))?(?:Z|[+-]\d\d:\d\d)?$/.exec(text.trim()) ?? [];
  if (day === undefined && time === undefined) return undefined;
  const ms = Date.parse(`${day ?? "1970-01-01"}T${time ?? "00:00"}Z`);
  // (`Date.parse` takes 30 February for 2 March.)
  if (Number.isNaN(ms) || (day !== undefined && new Date(Date.parse(`${day}T00:00Z`)).toISOString().slice(0, 10) !== day)) return undefined;
  const at = Math.round(ms / 1000);
  if (number) return day === undefined ? at / DAY : (at - epoch(from1904)) / DAY - (!from1904 && at < epoch(false) + 61 * DAY ? 1 : 0);
  const iso = new Date(at * 1000).toISOString();
  return day === undefined ? iso.slice(11, 19) : iso.slice(0, time === undefined ? 10 : 19);
}
