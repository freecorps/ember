// Dates: which formats show one, and the text of a number (docs/design/xlsx.md §4).
import { describe, expect, it } from "vitest";
import { builtIn, dateOf, isoDate, Shows, showsOf } from "../src/dates.ts";
import { row } from "./make.ts";

it.each<[string, Shows]>([
  ["yyyy-mm-dd", Shows.Date], ["dd/mm/yyyy;@", Shows.Date], ["d-mmm", Shows.Date], ["mmmm", Shows.Date], ["[$-416]d \\d\\e mmmm", Shows.Date], ["[$-F800]dddd\\,\\ mmmm\\ dd", Shows.Date], ['yyyy"年"m"月"', Shows.Date], ["[$-411]ggge", Shows.Date], ["aaa", Shows.Date],
  ["dd/mm/yyyy hh:mm", Shows.DateTime], ["m/d/yy h:mm AM/PM", Shows.DateTime], ["yyyy\\-mm\\-dd\\Thh:mm:ss.000", Shows.DateTime], ["m d h", Shows.DateTime],
  ["hh:mm", Shows.Time], ["h:mm AM/PM", Shows.Time], ["mm:ss.0", Shows.Time], ["h A/P", Shows.Time],
  ["[h]:mm", Shows.Elapsed], ["[mm]:ss", Shows.Elapsed], ["[ss].00", Shows.Elapsed],
  ["General", Shows.Number], ["0.00E+00", Shows.Number], ["#,##0.00", Shows.Number], ['0 "days"', Shows.Number], ["0\\h", Shows.Number], ["[Red]0;[Blue]-0", Shows.Number], ["[$€-407] 0", Shows.Number], ["_-* #,##0_-", Shows.Number], ["0_d", Shows.Number], ["0;dd", Shows.Number], ["@", Shows.Number], ["", Shows.Number], ["# ?/?", Shows.Number], ['0" unclosed d', Shows.Number],
])("the format %s", (format, shows) => {
  expect(showsOf(format)).toBe(shows);
});

it("the formats known by number", () => {
  const by = (shows: Shows) => Array.from({ length: 60 }, (_, i) => i).filter((i) => builtIn(i) === shows);
  expect({ date: by(Shows.Date), time: by(Shows.Time), both: by(Shows.DateTime), elapsed: by(Shows.Elapsed) }).toEqual({ date: [14, 15, 16, 17, 27, 28, 29, 30, 31, 36, 50, 51, 52, 53, 54, 55, 56, 57, 58], time: [18, 19, 20, 21, 32, 33, 34, 35, 45, 47], both: [22], elapsed: [46] });
});

describe("the text of a number", () => {
  const { Date: D, DateTime: DT, Time: T, Elapsed: E } = Shows;
  it.each<[string, number, Shows, boolean, string | number]>([
    ["a day", 46_381, D, false, "2026-12-25"],
    ["a day and a time", 46_381.4375, DT, false, "2026-12-25T10:30:00"],
    ["midnight, where the format shows a time", 46_381, DT, false, "2026-12-25T00:00:00"],
    ["a time that the format does not show", 46_381.4375, D, false, "2026-12-25T10:30:00"],
    ["a time of the day", 0.4375, T, false, "10:30:00"],
    ["with a day that the format does not show", 46_381.4375, T, false, "2026-12-25T10:30:00"],
    ["elapsed", 1.5, E, false, 1.5],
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
    expect(isoDate("1904-01-02", true, true)).toBe(1);
    for (const t of ["2026-02-30", "2026-13-01", "25/12/2026", "2026-12-25T25:00", "x"]) await expect(row(`<c r="A1" t="d"><v>${t}</v></c>`), t).rejects.toMatchObject({ code: "XlsxInvalid" });
  });
});
