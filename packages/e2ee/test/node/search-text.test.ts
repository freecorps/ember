// N3 (review of #200): the JS re-check / highlight (`text.ts`) agrees with FTS5's own tokenizers, measured against
// the official sqlite-wasm build:
// - every code point of the long-assigned blocks tokenizes as FTS5 tokenizes it (`unicode61 remove_diacritics 2`
//   through `fts5vocab`, and `trigram`'s case folding);
// - the probe's cases (P9: İ on trigram, ς / σ, ligatures, fullwidth, ǅ) and a seeded property test: for random texts
//   and queries over a tricky alphabet, `matchesQuery` says what `MATCH` says, on both tokenizers.
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { beforeAll, describe, expect, it } from "vitest";
import { compileQuery, fts5Tokens, highlight, matchesQuery } from "../../src/search/text.ts";

type Db = { exec(o: unknown): unknown };
let db: Db;
const rows = (sql: string, bind: unknown[] = []) => db.exec({ sql, bind, returnValue: "resultRows", rowMode: "array" }) as unknown[][];

beforeAll(async () => {
  const mod = await sqlite3InitModule();
  db = new mod.oo1.DB(":memory:", "c") as unknown as Db;
  db.exec({ sql: "CREATE VIRTUAL TABLE u USING fts5(text, tokenize='unicode61 remove_diacritics 2')" });
  db.exec({ sql: "CREATE VIRTUAL TABLE uv USING fts5vocab(u, 'instance')" });
  db.exec({ sql: "CREATE VIRTUAL TABLE g USING fts5(text, tokenize='trigram')" });
  db.exec({ sql: "CREATE VIRTUAL TABLE gv USING fts5vocab(g, 'instance')" });
});

/** Blocks assigned long before SQLite's Unicode tables (no character added since). */
const BLOCKS: [number, number][] = [
  [0x20, 0x24f], // ASCII, Latin-1, Latin Extended-A/B
  [0x250, 0x36f], // IPA, spacing modifiers, combining diacritics
  [0x370, 0x377], [0x37a, 0x37e], [0x384, 0x3ff], // Greek (but U+037F)
  [0x400, 0x527], // Cyrillic (but the 2012+ letters)
  [0x531, 0x556], [0x561, 0x587], // Armenian
  [0x5d0, 0x5ea], [0x620, 0x64a], [0x660, 0x669], // Hebrew, Arabic letters and digits
  [0x1e00, 0x1eff], [0x1f00, 0x1ffe], // Latin Extended Additional, Greek Extended
  [0x2000, 0x2064], [0x2070, 0x209c], [0x2100, 0x2189], // punctuation, super/subscripts, letterlike, number forms
  [0x3041, 0x3096], [0x4e00, 0x4fff], [0xac00, 0xad00], // kana, CJK, Hangul (samples)
  [0xfb00, 0xfb06], [0xff01, 0xff5e], // ligatures, fullwidth ASCII
];

describe("N3: text.ts tokenizes as FTS5 does", () => {
  it("unicode61 remove_diacritics 2: every code point of the long-assigned blocks, between two letters", () => {
    const cps: number[] = [];
    for (const [a, b] of BLOCKS) for (let cp = a; cp <= b; cp++) cps.push(cp);
    db.exec({ sql: "DELETE FROM u" });
    db.exec({ sql: "BEGIN" });
    for (const cp of cps) db.exec({ sql: "INSERT INTO u(rowid, text) VALUES (?, ?)", bind: [cp, `a${String.fromCodePoint(cp)}a`] });
    db.exec({ sql: "COMMIT" });
    const fts = new Map<number, string[]>();
    for (const [doc, term] of rows("SELECT doc, term FROM uv ORDER BY doc, offset")) {
      const d = doc as number;
      fts.set(d, [...(fts.get(d) ?? []), term as string]);
    }
    const wrong: string[] = [];
    for (const cp of cps) {
      const got = fts5Tokens(`a${String.fromCodePoint(cp)}a`);
      const want = fts.get(cp) ?? [];
      if (JSON.stringify(got) !== JSON.stringify(want)) wrong.push(`U+${cp.toString(16)} fts=${JSON.stringify(want)} js=${JSON.stringify(got)}`);
    }
    expect(wrong).toEqual([]);
    expect(cps.length).toBeGreaterThan(3000);
  });

  it("trigram: the same code points, case-folded as FTS5 folds them", () => {
    const cps: number[] = [];
    for (const [a, b] of BLOCKS) for (let cp = a; cp <= b; cp++) cps.push(cp);
    db.exec({ sql: "DELETE FROM g" });
    db.exec({ sql: "BEGIN" });
    for (const cp of cps) db.exec({ sql: "INSERT INTO g(rowid, text) VALUES (?, ?)", bind: [cp, `a${String.fromCodePoint(cp)}a`] });
    db.exec({ sql: "COMMIT" });
    const fts = new Map<number, string>();
    for (const [doc, term] of rows("SELECT doc, term FROM gv")) fts.set(doc as number, term as string);
    const wrong = cps.filter((cp) => fts5Tokens(`a${String.fromCodePoint(cp)}a`, "trigram")[0] !== fts.get(cp)).map((cp) => `U+${cp.toString(16)}`);
    expect(wrong).toEqual([]);
  });

  const agrees = (tokenizer: "unicode61" | "trigram", q: string, text: string) => {
    const c = compileQuery(q, tokenizer);
    if (!c.terms.length) return null;
    const t = tokenizer === "trigram" ? "g" : "u";
    db.exec({ sql: `DELETE FROM ${t}` });
    db.exec({ sql: `INSERT INTO ${t}(text) VALUES (?)`, bind: [text] });
    const fts = (rows(`SELECT count(*) FROM ${t} WHERE ${t} MATCH ?`, [c.match])[0]![0] as number) > 0;
    return { fts, js: matchesQuery(text, c) };
  };

  it("the probe's cases (P9) agree", () => {
    const uni: [string, string][] = [
      ["file", "the ﬁle is here"], ["strasse", "Straße"], ["straße", "STRASSE"], ["istanbul", "İstanbul"], ["Istanbul", "İSTANBUL trip"],
      ["don", "don't"], ["c", "C++ code"], ["foo", "foo_bar"], ["bar", "foo_bar"], ["x", "x²"], ["2", "x²"], ["ab", "ａｂ fullwidth"],
      ["ǆ", "ǅungla"], ["σ", "ΣΑΣ"], ["ς", "σ"], ["e", "é"], ["oe", "œuvre"], ["ae", "æsir"], ["123", "١٢٣ arabic digits"], ["a", "a​b"], ["ab", "a­b"],
      ["café", "café"], ["ı", "ISTANBUL ılık"], ["µ", "μικρό"], ["ſ", "s"],
    ];
    const tri: [string, string][] = [["İst", "İstanbul"], ["STR", "straße"], ["bul", "İSTANBUL"], ["file", "ﬁle"], ["ẞee", "straẞee"], ["ΣΑΣ", "σας"], ["𝒜bc", "x𝒜bcx"]];
    const wrong: string[] = [];
    for (const [q, t] of uni) {
      const r = agrees("unicode61", q, t);
      if (r && r.fts !== r.js) wrong.push(`unicode61 ${q} / ${t}: fts=${r.fts}`);
    }
    for (const [q, t] of tri) {
      const r = agrees("trigram", q, t);
      if (r && r.fts !== r.js) wrong.push(`trigram ${q} / ${t}: fts=${r.fts}`);
    }
    expect(wrong).toEqual([]);
  });

  it("property: random texts and queries over a tricky alphabet, matchesQuery === MATCH (seeded)", () => {
    const ALPHA = [..."aeiostrnAEIOSTRN Σσςİıiß ẞéèEÉ ﬁﬂ ǅǆDZ ＡａµμſsÆæŒœØø0123²³ ½١٢ _-'.,·̧́̈​­"];
    let seed = 0x9e3779b9;
    const rnd = (n: number) => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) % n;
    };
    const str = (min: number, max: number) => Array.from({ length: min + rnd(max - min + 1) }, () => ALPHA[rnd(ALPHA.length)]).join("");
    const wrong: string[] = [];
    let checked = 0;
    for (let i = 0; i < 1500; i++) {
      const text = str(4, 24);
      // A query: a piece of the text (a likely match) or random.
      const at = rnd(text.length);
      const q = rnd(2) ? text.slice(at, at + 1 + rnd(6)) : str(1, 6);
      for (const tok of ["unicode61", "trigram"] as const) {
        const r = agrees(tok, q, text);
        if (!r) continue;
        checked++;
        if (r.fts !== r.js && wrong.length < 20) wrong.push(`${tok} q=${JSON.stringify(q)} text=${JSON.stringify(text)} fts=${r.fts}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(checked).toBeGreaterThan(1500);
  });

  it("highlight marks the matching FTS5 token only, not the whole word around it (Mira)", () => {
    const parts = highlight("see foo_bar now", compileQuery("foo"));
    expect(parts).toEqual([
      { text: "see ", match: false },
      { text: "foo", match: true },
      { text: "_bar now", match: false },
    ]);
  });
});
