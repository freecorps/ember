// Dates: which formats show one, and the text of a number (docs/design/xlsx.md §4).
import { describe, expect, it } from "vitest";
import { builtIn, dateOf, isoDate, parseIso, Shows, showsOf } from "../src/dates.ts";
import { row } from "./make.ts";

const DAY = 86_400_000;

it.each<[string, Shows]>([
  ["yyyy-mm-dd", Shows.Date], ["dd/mm/yyyy;@", Shows.Date], ["d-mmm", Shows.Date], ["mmmm", Shows.Date], ["[$-416]d \\d\\e mmmm", Shows.Date], ["[$-F800]dddd\\,\\ mmmm\\ dd", Shows.Date], ['yyyy"年"m"月"', Shows.Date], ["[$-411]ggge", Shows.Date], ["aaa", Shows.Date],
  ["dd/mm/yyyy hh:mm", Shows.DateTime], ["m/d/yy h:mm AM/PM", Shows.DateTime], ["yyyy\\-mm\\-dd\\Thh:mm:ss.000", Shows.DateTime], ["m d h", Shows.DateTime],
  ["hh:mm", Shows.Time], ["h:mm AM/PM", Shows.Time], ["mm:ss.0", Shows.Time], ["h A/P", Shows.Time],
  ["[h]:mm", Shows.Elapsed], ["[mm]:ss", Shows.Elapsed], ["[ss].00", Shows.Elapsed],
  ["General", Shows.Number], ["0.00E+00", Shows.Number], ["#,##0.00", Shows.Number], ['0 "days"', Shows.Number], ["0\\h", Shows.Number], ["[Red]0;[Blue]-0", Shows.Number], ["[$€-407] 0", Shows.Number], ["_-* #,##0_-", Shows.Number], ["0_d", Shows.Number], ["0;dd", Shows.Number], ["@", Shows.Number], ["", Shows.Number], ["# ?/?", Shows.Number], ['0" unclosed d', Shows.Number],
  // Letters that are not a date's, or beside a digit's place.
  ["G/通用格式", Shows.Number], ["0 ppm", Shows.Number], ["0 m", Shows.Number], ["#,##0 days", Shows.Number], ["Standard", Shows.Number], ["General m", Shows.Number], ["#,##0.00 USD", Shows.Number], ["[m", Shows.Number], ["0[h", Shows.Number],
  ["yyyy年m月d日", Shows.Date], ["yyyy-mm-ddThh:mm:ssZ", Shows.DateTime], ["yyyymmdd", Shows.Date], ["d mmm yyyy г.", Shows.Date], ["hh:mm Uhr", Shows.Time], ["ss\\.000", Shows.Time], ["hhAM/PM", Shows.Time], ["ge.m.d", Shows.Date], ["上午/下午h時mm分", Shows.Time], ["aaaa", Shows.Date], ["aa", Shows.Number],
])("the format %s", (format, shows) => {
  expect(showsOf(format)).toBe(shows);
});

it("the formats known by number", () => {
  const by = (shows: Shows) => Array.from({ length: 200 }, (_, i) => i).filter((i) => builtIn(i) === shows);
  expect({ date: by(Shows.Date), time: by(Shows.Time), both: by(Shows.DateTime), elapsed: by(Shows.Elapsed), either: by(Shows.Either) }).toEqual({ date: [14, 15, 16, 17, 27, 28, 29, 30, 31, 36, 50, 51, 54, 57, 58, 71, 72, 73, 74, 81], time: [18, 19, 20, 21, 32, 33, 45, 47, 75, 76, 78, 80], both: [22, 77], elapsed: [46, 79], either: [34, 35, 52, 53, 55, 56] });
});

describe("the text of a number", () => {
  const { Date: D, DateTime: DT, Time: T, Elapsed: E, Either: X } = Shows;
  it.each<[string, number, Shows, boolean, string | number]>([
    ["a day", 46_381, D, false, "2026-12-25"],
    ["a day and a time", 46_381.4375, DT, false, "2026-12-25T10:30:00"],
    ["midnight, where the format shows a time", 46_381, DT, false, "2026-12-25T00:00:00"],
    ["a time that the format does not show", 46_381.4375, D, false, "2026-12-25T10:30:00"],
    ["a time of the day", 0.4375, T, false, "10:30:00"],
    ["with a day that the format does not show", 46_381.4375, T, false, "2026-12-25T10:30:00"],
    ["elapsed", 1.5, E, false, 1.5],
    ["a day, by a format that is a date or a time", 46_381, X, false, "2026-12-25"],
    ["a time by the same one", 0.4375, X, false, "10:30:00"],
    ["both by it", 46_381.4375, X, false, "2026-12-25T10:30:00"],
    ["midnight by it", 0, X, false, "00:00:00"],
    ["a time by it, from 1904", 0.4375, X, true, "10:30:00"],
    ["the first day of 1900", 1, D, false, "1900-01-01"],
    ["28 February 1900", 59, D, false, "1900-02-28"],
    ["Excel's 29 February 1900, which was not", 60, D, false, 60],
    ["any time of it", 60.5, DT, false, 60.5],
    ["1 March 1900", 61, D, false, "1900-03-01"],
    ["the day 0 of 1900", 0, D, false, 0],
    ["no day, and a time that is shown", 0.4375, DT, false, "10:30:00"],
    ["no day, and a time that is not", 0.4375, D, false, 0.4375],
    ["a negative one", -1, D, false, -1],
    ["the last day", 2_958_465, D, false, "9999-12-31"],
    ["its last second", 2_958_465 + 86_399 / 86_400, DT, false, "9999-12-31T23:59:59"],
    ["after it", 2_958_466, D, false, 2_958_466],
    ["rounded to after it", 2_958_465.999999, DT, false, 2_958_465.999999],
    ["far after it", 1e300, D, false, 1e300],
    ["the first day of 1904", 0, D, true, "1904-01-01"],
    ["and its time", 0.4375, DT, true, "1904-01-01T10:30:00"],
    ["a time alone, from 1904", 0.4375, T, true, "10:30:00"],
    ["the day 60 of 1904", 60, D, true, "1904-03-01"],
    ["the same day in a file from 1904", 44_919, D, true, "2026-12-25"],
    ["the last day, from 1904", 2_957_003, D, true, "9999-12-31"],
    ["after it, from 1904", 2_957_004, D, true, 2_957_004],
  ])("%s", (_, n, shows, from1904, is) => {
    expect(dateOf(n, shows, from1904)).toBe(is);
  });

  it("to the nearest second, and never a second 60", () => {
    const at = (h: number, m: number, s: number) => (h * 3600 + m * 60 + s) / 86_400;
    expect([dateOf(46_381 + at(10, 29, 59.7), DT, false), dateOf(46_381 + at(10, 29, 59.4), DT, false), dateOf(46_381 + at(23, 59, 59.6), DT, false), dateOf(46_381 + at(23, 59, 59.6), D, false), dateOf(at(23, 59, 59.6), T, false)]).toEqual(["2026-12-25T10:30:00", "2026-12-25T10:29:59", "2026-12-26T00:00:00", "2026-12-26", "00:00:00"]);
    // Every second of a day, as a program computes it.
    for (let s = 0; s < 86_400; s++) {
      const text = [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((x) => String(x).padStart(2, "0")).join(":");
      if (dateOf(46_381 + s / 86_400, DT, false) !== `2026-12-25T${text}` || dateOf(s / 86_400, T, false) !== text) throw new Error(`${s}: ${dateOf(46_381 + s / 86_400, DT, false)}`);
    }
  });
});

describe("in a file", () => {
  const cells = `<c r="A1" s="0"><v>46381</v></c><c r="B1" s="1"><v>46381.4375</v></c><c r="C1" s="2"><v>0.4375</v></c><c r="D1" s="3"><v>1.5</v></c><c r="E1" s="4"><v>1.5</v></c><c r="F1" s="99"><v>1.5</v></c><c r="G1" s="0" t="str"><f>x</f><v>46381</v></c><c r="H1"><v>46381</v></c>`;
  const formats = [14, "dd/mm/yyyy hh:mm", "hh:mm", "[h]:mm", 0];
  it("by the cell's format, or as the file has them", async () => {
    expect(await row(cells, { formats })).toEqual(["2026-12-25", "2026-12-25T10:30:00", "10:30:00", 1.5, 1.5, 1.5, "46381", 46_381]);
    expect(await row(cells, { formats }, { dates: "number" })).toEqual([46_381, 46_381.4375, 0.4375, 1.5, 1.5, 1.5, "46381", 46_381]);
    expect((await row(cells, { formats, date1904: true }))![0]).toBe("2030-12-26");
  });

  it("a date that is text in the file (`t=\"d\"`)", async () => {
    const texts = ["2026-12-25", "2026-12-25T10:30", "2026-12-25T10:29:59.7", "2026-12-25T10:30:00Z", "10:30:00", "1850-02-03", "1900-02-28", "1900-03-01"];
    const iso = texts.map((t, i) => `<c r="${String.fromCharCode(65 + i)}1" t="d"><v>${t}</v></c>`).join("");
    expect(await row(iso)).toEqual(["2026-12-25", "2026-12-25T10:30:00", "2026-12-25T10:30:00", "2026-12-25T10:30:00", "10:30:00", "1850-02-03", "1900-02-28", "1900-03-01"]);
    expect((await row(iso, {}, { dates: "number" }))!.toSpliced(5, 1)).toEqual([46_381, 46_381.4375, 46_381.4375, 46_381.4375, 0.4375, 59, 61]);
    expect(isoDate(parseIso("1904-01-02")!, Shows.Number, true, "number")).toBe(1);
    for (const t of ["2026-02-30", "2026-02-29", "1900-02-29", "2026-04-31", "2026-13-01", "2026-00-10", "2026-01-00", "25/12/2026", "2026-12-25T25:00", "2026-12-25T24:01", "2026-12-25T10:60", "10:30:60", "2026-12-25T", "2026-12-25 10:30", "Z", "x"]) await expect(row(`<c r="A1" t="d"><v>${t}</v></c>`), t).rejects.toMatchObject({ code: "XlsxInvalid" });
  });

  it.each<[string, Shows, string | number]>([
    ["2026-12-25T00:00:00", Shows.Date, "2026-12-25"],
    ["2026-12-25", Shows.DateTime, "2026-12-25T00:00:00"],
    ["2026-12-25T10:30", Shows.Date, "2026-12-25T10:30:00"],
    ["1899-12-31T10:30:00", Shows.Time, "10:30:00"],
    ["10:30", Shows.Time, "10:30:00"],
    ["2026-12-25T00:00:00", Shows.Either, "2026-12-25"],
    ["1900-01-01T12:00:00", Shows.Elapsed, 1.5],
    // No number is one of these days, or shows it: the text stays.
    ["1850-02-03", Shows.DateTime, "1850-02-03"],
    ["10:30", Shows.Date, "10:30:00"],
    ["2026-12-25T00:00:00", Shows.Number, "2026-12-25T00:00:00"],
    // The last second there is.
    ["9999-12-31T23:59:59.7", Shows.Number, "9999-12-31T23:59:59"],
    ["9999-12-31T23:59:59.7", Shows.DateTime, "9999-12-31T23:59:59"],
  ])("%s by the cell's format (%s) as the same date in a number", (text, shows, is) => {
    expect(isoDate(parseIso(text)!, shows, false, "text")).toBe(is);
  });

  it("the calendar is `Date`'s: each day from 1896 to 2110, each seventh of the years 0 to 9999, and each second of a day", () => {
    const [first, last] = [Date.UTC(2000, 0, 1) / DAY - 730_485, Date.UTC(9999, 11, 31) / DAY];
    let wrong = 0;
    for (let d = first; d <= last; d += d > Date.UTC(1896, 0, 1) / DAY && d < Date.UTC(2110, 0, 1) / DAY ? 1 : 7) {
      const at = new Date(d * DAY + (Math.abs(d * 7_919) % 86_400) * 1000).toISOString().slice(0, 19);
      const iso = parseIso(at);
      if (!iso || iso.at !== Date.parse(`${at}Z`) / 1000 || isoDate(iso, Shows.Number, false, "text") !== at) wrong++;
      // (Of the numbers: from 1 March 1900, when the days of both agree.)
      if (d > -25_508 && dateOf(d + 25_569, Shows.Date, false) !== at.slice(0, 10)) wrong++;
    }
    expect(new Date(first * DAY).toISOString().slice(0, 10)).toBe("0000-01-01");
    expect(wrong).toBe(0);
  });

  it.each([["2026-12-25T24:00", "2026-12-26T00:00:00"], ["2026-12-25T10:29:59.4999", "2026-12-25T10:29:59"], ["2026-12-31T23:59:59.5", "2027-01-01T00:00:00"], ["1969-12-31T23:59:58.5", "1969-12-31T23:59:59"], ["2000-02-29", "2000-02-29"], [" 2026-12-25 ", "2026-12-25"], ["2026-12-25T10:30:00+03:00", "2026-12-25T10:30:00"]])("%s is %s", (text, is) => {
    expect(isoDate(parseIso(text)!, Shows.Number, false, "text")).toBe(is);
  });

  it("the formats of cells are those in `<numFmts>`, not those of conditional formatting", async () => {
    const book = (own: string, id: number, dxf: string) => ({ stylesXml: `<styleSheet><numFmts>${own}</numFmts><cellXfs><xf numFmtId="${id}"/></cellXfs><dxfs><dxf><numFmt numFmtId="${id}" formatCode="${dxf}"/></dxf></dxfs></styleSheet>` });
    const of = async (value: number, ...b: Parameters<typeof book>) => (await row(`<c r="A1" s="0"><v>${value}</v></c>`, book(...b)))![0];
    // Both number theirs from 164.
    expect(await of(46_381, `<numFmt numFmtId="164" formatCode="dd/mm/yyyy"/>`, 164, "0.00%")).toBe("2026-12-25");
    expect(await of(12.5, `<numFmt numFmtId="164" formatCode="0.00"/>`, 164, "dd/mm/yyyy")).toBe(12.5);
    expect([await of(46_381, "", 14, "0.00"), await of(0.4375, "", 20, "0.00"), await of(0.4375, "", 19, "0.00")]).toEqual(["2026-12-25", "10:30:00", "10:30:00"]);
  });
});
