# Reading an XLSX as a stream: `@freecorps/ember-xlsx` (#237)

Status: **as built**. "Measured" means run locally, on a laptop with other work on it: CPU figures are usable, wall-clock
ones are not. Nothing here ran on Cloudflare.

## 1. Summary

```ts
import { readXlsx, xlsxRow } from "@freecorps/ember-xlsx";

export const importFile = internalAction({
  args: { file: v.file() },
  handler: async (ctx, { file }) => {
    const source = await ctx.storage.open(file); // new, §3
    if (!source) throw errors.FileNotFound();
    for await (const sheet of readXlsx(source, { limits: { rowsPerSheet: 30_000 } })) {
      if (sheet.name !== "Customers") continue;
      for await (const rows of sheet.batches(500)) await ctx.runMutation(internal.imports.apply, { rows });
    }
  },
});

export const apply = internalMutation({ args: { rows: v.array(xlsxRow) }, handler: (ctx, { rows }) => { /* … */ } });
```

1. **For actions only**, and only for reading `.xlsx` and `.xlsm`.
2. **Every limit is checked before the first row is delivered.** A checking pass reads the file once without building
   anything.
3. **Memory does not grow with the rows.** It grows with the shared strings (the file's table of distinct texts), and
   that table has a limit.
4. **A small reader of our own, not ExcelJS**, and **`ctx.storage.open(id)`**, which reads parts of a stored file.

### Where it leaves the issue's proposal

| The issue | Here | Why |
|---|---|---|
| ExcelJS's streaming reader, with the zip's parts reordered | our own reader | ExcelJS makes every shared string before our code sees one, so a limit on them cannot be held (§2) |
| `readXlsx(stream)` | `readXlsx(source)`, which reads parts | a zip's index is at its end, and the shared strings come after the sheets: a stream would start again for each part (§3) |
| a limit on merged cells | none | they cost memory in ExcelJS, which builds them; this reader never does (§5) |
| dates | text without a zone | the file has none, and milliseconds would claim UTC (§4) |

## 2. ExcelJS or a reader of our own

| | ExcelJS 4.4.0, sheets reordered (the spike) | This reader |
|---|---|---|
| Limit on the shared strings | none: they are JS strings in the heap | counted while they are read |
| Where it stopped, with a heap of 128 MB | out of memory at about 390,000 rows | not looked for |
| Added to the Worker's bundle | 1,919 KiB | 23 KB (9.5 KB in gzip) |
| Dependencies | 9, last release in October 2023 | none |

The main reason is the first line. The cost is that we maintain a reader of zip and XML, about 1,000 lines. The tests hold it
against two that others wrote: ExcelJS for whole workbooks and `saxes` for the XML (§8).

A cell, and a shared string, that is written the way most programs write it is matched whole; any other goes tag by tag, with
the same result. That halved the CPU (14.7 s to 7.4 s in Node, on the file with 2,000,000 distinct texts).

## 3. Which runtime it needs

- **An Ember action**, in workerd with `nodejs_compat`, which is Ember's default. An app that turned the flag off gets an
  error at import. It also runs in Node, so in `emberTest` and `convexTest`. It does not run in a browser.
- **`node:zlib` for inflating, not `DecompressionStream`.** Measured in workerd: with nobody reading the output,
  `DecompressionStream` accepted a whole bomb of 260 KB and held its 256 MB in memory, even when fed 16 KB at a time.
  `zlib.createInflateRaw()` stopped after 64 KB and the same bomb cost 59 MB of process memory in all. A mutation in the
  middle of the loop is exactly a moment when nobody reads.
- **Reading parts of the file.** A zip's index is at its end, and Excel writes the sheets before the shared strings they
  need. `ctx.storage.get(id)` gives one stream from the start. So:

```ts
/** Opens a stored file to read parts of it. Null when unknown or not uploaded yet, as `get`. */
open(id: string): Promise<{
  storageId: string; size: number; sha256: string | null; contentType: string | null;
  read(offset: number, length: number): Promise<Uint8Array>;
} | null>;
```

  It asks the shard once and then reads from R2, one operation per `read`. Each read requires the ETag seen at the
  opening, so a file replaced or deleted in the middle is an error and never a mix of two files.
- `readXlsx` takes any `{ size, read }`, a `Uint8Array` or a `Blob`. **It does not take a stream.** An error of the source
  (`FileChanged`) is what the app gets, not one of ours.
- The reader asks for 4 MB at a time and keeps no R2 stream open while a mutation runs. A file of 21 MB took 19 reads.

## 4. The API

- `readXlsx(source, { limits?, sheets?, dates? })` is iterated with `for await`. Each `sheet` has `name`, `index`, `hidden` and
  `rowCount` (the rows with a value). `index` is its place among the tabs, from 0. Hidden sheets are delivered and marked; chart sheets are skipped.
- `sheets: (s: { name, index, hidden }) => boolean` leaves sheets out before the check, so that they cost nothing and
  their size does not count. A tab without a part of its own that can be read is refused only if it is chosen.
- **A sheet is read in its turn.** Once the loop goes on, or ends, reading an earlier one is an error that says so, and what it
  held is freed, also if the app left it in the middle.
- `sheet.batches(500)`, or `sheet.batches({ rows: 500, bytes, after })`. A batch closes at the number of rows or at
  `bytes` (default 1 MiB, against the 16 MiB a mutation may write by default), whichever comes first. Bytes are the row's
  texts in UTF-8 and 8 for each cell.
- A row is `{ row: 17, cells: [...] }`. `row` is the number Excel shows, for error messages. Empty rows are not delivered.
- **It is not one transaction.** Each batch commits by itself. After a failure, an app that saved the last `row` goes on
  with `after`. The file is read again from the start of the sheet, but nothing before that row is delivered.

What a cell becomes, always a value a mutation accepts:

| In the file | Value |
|---|---|
| Text, rich text, inline text | `string`, without formatting or phonetic hints; the spaces around it stay, with or without `xml:space`, as in ExcelJS and openpyxl |
| Number, boolean | `number`, `boolean` |
| Number with a date format | `"2026-12-25"` or `"2026-12-25T10:30:00"`, without a zone, because the file has none |
| Time only; elapsed time (`[h]:mm`) | `"10:30:00"`; the `number` as stored |
| A date that does not exist, or does not fit | the `number` as stored (below) |
| Formula | its saved result |
| Formula without a saved result | `{ error: "NoValue" }`, never `null` |
| `#N/A` and the others | `{ error: "#N/A" }` |
| Empty | `null`; the cells after the last one in the row are left out |

`dates: "number"` gives the stored number instead. Of merged cells, only the first has a value, as in the file. `_x000D_` in
a text is the character it stands for, and a formula's saved `0` is `0`.

### Dates

A date is a number of days with a format that shows one. The cells' formats are those of `<numFmts>` alone: a `<dxf>`
(conditional formatting, tables) has numbers of its own, and some programs start both at 164. The text says what the format shows and never drops what it does not:

- A format with a time gives a time, `T00:00:00` too. One without gives the day alone, unless the number has a time.
- A format of a time alone gives `"10:30:00"` for a number below 1. For a larger one, which has a day too, it gives both.
- **Both systems, 1900 and 1904**, as the workbook says.

| The number | Gives |
|---|---|
| 60 in the 1900 system (Excel's 29 February 1900, which was not), at any time of it | the number |
| below 1 in the 1900 system (Excel's day 0) | the time, if the format shows one; else the number |
| negative | the number |
| after 31 December 9999, before or after rounding | the number |

So a date is a `string`, and an app that wants one can refuse a `number`.

**Seconds are rounded once, on the number as a whole**, to the nearest: 10:29:59.7 is `10:30:00`, 23:59:59.6 is `00:00:00` of
the next day, and no second is ever 60.

**A date that the file has as ISO text** (`t="d"`, strict Open XML) follows the cell's format as the same date in a number does:
`2026-12-25T00:00:00` with the format 14 is `"2026-12-25"`. Without a date's format, or where no number stands for it (before
1900), it is the text itself, in the same form. A zone is left out, and one that does not exist (30 February) is `XlsxInvalid`.

**A format known by its number alone** is one of the lists of ECMA-376 Part 1, 18.8.30, which differ by language: 14 to 22 and 45
to 47 are in all, 27 to 36 and 50 to 58 in Chinese, Japanese and Korean, 71 to 81 in Thai. Six of them are a date in one language
and a time in another (34, 35, 52, 53, 55 and 56), and the file does not say its language. **There the number decides:** below 1 it
is a time, a whole number is a day, and any other has both. Nothing is lost, but a whole number that its program showed as a time
(midnight of a day) comes out as that day.

**A format written out** is a date by its codes (`y`, `m`, `d`, `h`, `s`, `e`, `g`, `b`, `aaa`) outside of quotes and brackets, up to the
first `;`. Two things make it a number instead, since some programs do not quote their units: a digit's place (`0`, `#`, `?`) that is
not a second's fraction, so `0 ppm` and `0 m` are numbers, and `General`, also as Chinese programs write it (`G/通用格式`). A word
with any other letter (`Standard`, `Uhr`) is only a word.

## 5. Limits

| Limit | Default | Checked |
|---|---|---|
| `unpackedBytes`: the XML parts that will be read | 300 MiB | by the declared sizes first, then by counting |
| `tags`: their tags that open, comments, `CDATA`s and entities (`&amp;`), and what else takes as long as one ("CPU") | 18,000,000 | while they are read, before the first row |
| `numberFormats`: those that the file declares | 4,096 | while they are read |
| `parts`: files in the zip; also tabs, and relationships of a part | 5,000 | in the zip's index; while they are read |
| `rowsPerSheet` | 250,000 | counted in the checking pass |
| `columns` | 1,000 | checking pass, by the cell's reference |
| `rowBytes`: a row's texts in UTF-8, and 8 bytes for each cell | 2 MiB | checking pass, by the strings' lengths |
| `totalRowBytes`: the same, over all rows of all chosen sheets | 1 GiB | checking pass, so before the first row |
| `sharedStringsBytes`: as held in memory, 4 bytes per string included | 64 MiB | while they are read |

- **Order:** the zip's index, then the shared strings and styles, then the checking pass over each chosen sheet, then the
  first row. The checking pass runs the same code as the delivery, and builds no string. It costs about as much CPU as the
  delivery does.
- **`rowBytes` is there because a string can be named many times:** 1,000 cells that point at one text of 32,767 characters are
  32 MB in one row, from a file of a few KB. The default is as much as a document takes. A row that passes it could not be
  written as one.
- **`totalRowBytes` is there for the same reason, for the file as a whole:** each row can be within `rowBytes` and the rows together
  still be 250,000 times 2 MiB. The file of 200,000 rows of 20 columns is about 88 MiB of it. At 1 GiB, texts of 32,767 characters that
  are named again and again cost 0.4 s, far below the worst of "CPU", so no text that repeats is kept decoded.
- **`rowsPerSheet` counts rows with a value.** A sheet formatted to its last row has a million that are empty; they cost CPU, and
  count toward `unpackedBytes`.
- **`columns` is there because of one trick:** a single cell in column XFD makes a row of 16,384 values.
- **Fixed and not configurable:** a text of more than 32,767 characters (Excel's own maximum); an XML tag, or a text between
  two, of more than 1 MiB; a tag's name of more than 255 characters, and tags nested deeper than 256; the zip's index, 8 MiB;
  65,536 formats of cells (Excel: about 65,490); a number format of more than 1,024 characters (Excel: 255). The name of a tab has at
  most 255 characters.
- **No limit on merged cells, unlike the issue.** They cost memory in ExcelJS because it builds them. This reader never
  does, so the limit would protect nothing.
- **The error of a limit names the option that raises it**, where there is one.

### CPU

An action has 30 s by default. 200,000 rows of 20 columns took 3 to 5 s of it, before what the app does with the rows. Nothing can
stop the reader after so many seconds (a Worker's clock does not advance while it computes), so the limits on what it reads hold
the CPU too: `unpackedBytes`, and `tags`, because a byte of a small tag costs several times one of a long text.

| File | Tags, comments, entities | Unpacked bytes for each | Packed by |
|---|---|---|---|
| nine of real programs (`test/files`), all small | 69 to 298 | 35 to 74 | 2 to 4 |
| 200,000 rows of 20, texts that repeat | 8.2 M | 17 | 7 |
| 200,000 rows of 20, 2,000,000 texts | 14.2 M | 18 | 10 |
| 250,000 rows of 20 empty cells with a format | 5.2 M | 22 | 12 |

A file with 17.5 bytes for each meets both limits at once. The largest file made here needs 14.2 M, and what is known of large files
rests on these. **A file that is larger by its nature sets `tags` itself**, with `unpackedBytes` where it needs that too: the default
is there to leave an action some of its 30 s.

Two things in a text have a scan of their own, which takes as long as a tag, so each such text counts as one: a carriage return in it
(an attribute's value too), and an escape of half of a pair (`_xD800_`). Text between tags that is nobody's is not counted: a space
there costs what a letter does, and files that are written with indents are full of it.

**What a hostile file costs, by kind of cell** (`bun run bench:cells` in the package): a sheet of nothing but one kind, filled up to the
first limit that it meets, in both passes. A file of 50 to 800 KB is enough. An element is read whole when it has the usual form and
lies in one piece of the file, and by its tags otherwise; the file chooses which. No number means that the kind is always read by
its tags. **Node, on a laptop with other work on it:** 1/32 of each file was read, and the time is for all of it, the fastest of three
runs.

| Cell | Read whole: ns | At the defaults | At 50 MiB | By tags: ns | At the defaults | At 50 MiB |
|---|---|---|---|---|---|---|
| an ISO date with a format, and text between its tags | | | | 2026 | 16.3 s | 2.7 s |
| an ISO date with a format | 1096 | 7.5 s | 1.2 s | 1709 | 14.9 s | 2.5 s |
| an ISO date with time, zone and format | 1509 | 7.9 s | 1.3 s | 2258 | 14.2 s | 2.4 s |
| a number shown as a date and a time | 993 | 7.8 s | 1.3 s | 1464 | 13.2 s | 2.6 s |
| an ISO date | 946 | 7.4 s | 1.2 s | 1455 | 13.1 s | 2.5 s |
| an empty cell | 756 | 11.9 s | 2.0 s | 228 | 4.1 s | 3.0 s |
| an ISO time | 822 | 7.4 s | 1.2 s | 1245 | 11.2 s | 2.6 s |
| a formula's text, half of a pair | | | | 1842 | 11.1 s | 3.3 s |
| a number shown as either (format 34) | 727 | 6.5 s | 1.1 s | 1216 | 10.9 s | 2.5 s |
| a number of 17 digits | 655 | 4.8 s | 0.8 s | 1202 | 10.8 s | 1.9 s |
| a number shown as a date | 705 | 6.3 s | 1.1 s | 1148 | 10.3 s | 2.4 s |
| a number shown as a time | 603 | 5.3 s | 0.9 s | 1128 | 10.2 s | 2.3 s |
| an inline text | 1664 | 10.0 s | 1.8 s | 969 | 5.8 s | 2.1 s |
| a formula's text of 1,000 carriage returns | | | | 29854 | 9.2 s | 1.5 s |
| an error, an escape | 540 | 4.6 s | 0.8 s | 1010 | 9.1 s | 2.0 s |
| a formula's text of 16 | 691 | 4.5 s | 0.8 s | 1090 | 9.0 s | 1.5 s |
| a number shown as an elapsed time | 512 | 4.6 s | 0.8 s | 999 | 9.0 s | 2.3 s |
| a formula's text | 425 | 3.8 s | 0.7 s | 985 | 8.9 s | 2.2 s |
| a shared text of two bytes | 489 | 4.4 s | 0.8 s | 990 | 8.9 s | 2.5 s |
| a shared text of 77 | 515 | 4.6 s | 0.9 s | 986 | 8.9 s | 2.5 s |
| a number, a row for each | | | | 982 | 8.8 s | 3.4 s |
| a formula's text, an escape | 543 | 4.4 s | 0.7 s | 982 | 8.8 s | 1.8 s |
| a formula's text of two bytes | 471 | 4.2 s | 0.7 s | 971 | 8.7 s | 2.1 s |
| a formula with its value | 1361 | 8.2 s | 2.1 s | 890 | 5.3 s | 2.5 s |
| a shared text, short | 521 | 4.7 s | 0.9 s | 900 | 8.1 s | 2.2 s |
| an inline text with `xml:space` | | | | 1292 | 7.8 s | 1.4 s |
| an error | 490 | 4.4 s | 0.8 s | 859 | 7.7 s | 1.9 s |
| an empty cell of two attributes | | | | 424 | 7.6 s | 1.6 s |
| a formula's text, an entity | | | | 1264 | 7.6 s | 2.5 s |
| a shared text, empty | 385 | 3.5 s | 0.7 s | 803 | 7.2 s | 2.0 s |
| a number of 46 digits | 1071 | 4.8 s | 0.8 s | 1375 | 7.2 s | 1.2 s |
| true or false | 371 | 3.3 s | 0.6 s | 791 | 7.1 s | 2.0 s |
| a number, tags with a prefix | | | | 793 | 7.1 s | 1.8 s |
| carriage returns wherever they go, and half of a pair | | | | 3055 | 6.9 s | 4.0 s |
| an inline text, an escape | | | | 1075 | 6.5 s | 1.9 s |
| a formula's text, a carriage return | | | | 1033 | 6.2 s | 2.4 s |
| a number | 375 | 3.4 s | 0.8 s | 665 | 6.0 s | 2.3 s |
| a formula's text and a comment | | | | 984 | 5.9 s | 1.7 s |
| an inline text, rich | | | | 2485 | 5.6 s | 2.1 s |
| a formula's text in `CDATA` | | | | 929 | 5.6 s | 1.4 s |
| a formula without one | | | | 561 | 5.0 s | 2.7 s |
| a formula's text in `CDATA`, a carriage return | | | | 1078 | 4.9 s | 1.6 s |
| an inline text of nothing | | | | 544 | 4.9 s | 2.4 s |
| a formula's text of 1,000 halves | | | | 101526 | 4.5 s | 0.8 s |
| a formula's text of 1,000 entities | | | | 243923 | 4.4 s | 3.2 s |
| a text of the table, rich | | | | 713 | 4.3 s | 1.6 s |
| a formula's text of 1,000 escapes | | | | 96691 | 4.3 s | 0.7 s |
| a text of the table, a carriage return and half of a pair | | | | 909 | 4.1 s | 2.0 s |
| a row with nothing | | | | 222 | 4.0 s | 1.9 s |
| a text of the table, an escape | | | | 411 | 3.7 s | 0.9 s |
| a text of the table, an entity | | | | 580 | 3.5 s | 1.5 s |
| a text of the table | | | | 373 | 3.4 s | 1.1 s |
| a text of the table, empty | | | | 121 | 2.0 s | 1.3 s |
| a number in column 1,000, a row for each | | | | 5971 | 0.8 s | 0.8 s |
| a shared text of 32,767, two bytes each | 17736 | 0.3 s | 0.3 s | 18553 | 0.3 s | 0.3 s |
| a shared text of 32,767 | 2471 | 0.1 s | 0.1 s | 2890 | 0.1 s | 0.1 s |

**The worst at the defaults is an ISO date with text between its tags, 16.3 s; at 50 MiB, carriage returns wherever they go, 4.0 s.** In
one run alone the worst was 16 to 24 s, and 4.5 s, by what else the laptop did. For what it takes of the limits, no kind costs more than
3.5 times a number (`test/work.test.ts`). What a date shows is worked out in integers, without a `Date`.

So the defaults are for files that people make, and a hostile one may take 15 to 25 s of an action's 30. An app that takes files from
strangers lowers `unpackedBytes`, not `tags`: 50 MiB are still about 70,000 rows of 20 columns. **Open:** how fast production's CPU is
next to that laptop. If it is slower, the worst file may pass 30 s at the defaults.

A limit on the packing ratio would not do: a hostile file of a few MB, at a ratio of 100, costs the same.

### Memory

| What | At most |
|---|---|
| Shared strings, in UTF-8 blocks of 1 MiB | 64 MiB (`sharedStringsBytes`), and one block |
| What each cell format shows | one small number each, 65,536 at most |
| List of sheets | 5,000 (`parts`), with names of up to 255 characters |
| Part of the file being read | 4 MiB, and as much again in the inflater, which has the block before |
| Inflated and not yet read | 64 KiB, or 4 MiB of a part that is not packed |
| XML token being read | 1 MiB of text, and where its attributes are (6 MiB, if it has 200,000) |
| Tags that are open | 256, with names of up to 255 characters |
| The current batch | 1 MiB by default, plus one row (`rowBytes`) |

Bytes here are UTF-8; a string in V8 takes one byte a character, or two.

**No text keeps the piece it was cut from.** To V8, a piece of 13 characters or more is a view of the whole string, so one name of a
sheet could keep 1 MiB alive. What leaves the tokenizer is a copy, and that is decided in one place (the header of `src/xml.ts`).

**A loop that stops in the middle** (`break`, `return`, a throw) frees the inflater and the strings. While the app works on a
batch, nothing more of the file is read or inflated.

Measured in workerd with V8's heap held to 128 MB, 200,000 rows of 20 columns, in batches of 500 (`bun run bench` in the
package):

| File | Limits | Shared strings | CPU | The process grew by |
|---|---|---|---|---|
| 21.2 MB, 20,000 texts that repeat | the defaults | 0.7 MiB | 2.6 s | 94 MB |
| 26.1 MB, 2,000,000 texts, none twice | the defaults | refused, `sharedStringsBytes` | 1.6 s | 96 MB |
| the same | `sharedStringsBytes: 128 MiB` | 69.5 MiB | 5.2 s | 167 MB |

- **What this proves:** V8's heap stays under 128 MB. Its limit does not count what is outside of the heap: the strings' blocks
  and zlib's buffers.
- **What it does not:** the process's growth includes garbage that V8 had not collected, so it is not what the reader holds.
- **Open:** whether production counts those blocks toward the 128 MB (PLAN R17). The default of 64 MiB assumes that it does.

## 6. Zip bombs and hostile files

- **The ratio is not a sign.** The shared strings of my legitimate file compress 20 to 1. Only the total counts.
- **Declared sizes can lie.** A part that inflates to more than it declares is refused there, within 64 KB. So is one
  whose length or CRC does not match at the end of the checking pass.
- **Entries that overlap** (many entries over the same bytes), repeated names, and an index with more or fewer entries than it
  says are refused.
- **Nothing is written by name.** Only the parts that the workbook points to are read, by their names. Links to outside the
  file are never followed. Macros, pictures and embedded files are never opened.
- **XML:** a `DOCTYPE` is refused, so there are no entities of the file's own, internal or external.
- **The source must not change while it is read.** Each part is read twice, to check it and for its rows. The second time only its
  length and checksum are held, at its end. What `ctx.storage.open` answers fails if its file is replaced; an app's own source has to
  see to it.

### Scans

A scan inside of a scan turns 1 KB into seconds. So this is every regular expression and every scan of the package, and why its cost
follows what it reads. `test/work.test.ts` has a hostile form for each that has no fixed bound, and compares its CPU at two sizes.

| Where | What it looks at | Why it is linear |
|---|---|---|
| `xml.ts`, `token`: the next `<`, a tag's `>`, the end of a comment or `CDATA` | the buffer | each goes on from where it stopped (`seek`) when the token was cut |
| `write`: joins what is left to the next piece | what is left | a token of 1 MiB at most, in pieces of 64 KiB or more: each character is copied 16 times at most |
| `token`: the tag's name, `trimEnd`, `/\S/`, `trim` | one token | one pass, no second start |
| `Attrs.look`: names, `=`, quotes | one tag | one index that only goes up, once for each tag, however many are asked for |
| `Attrs.get` | the list of its attributes | one pass for each name that is asked for, 4 at most |
| `lines`: `\r\n?`; `decode`: entities | a text or a value | an entity is 10 characters at most, and one that is none ends it |
| `/^<\?xml\s/`, the encoding | 6 characters; one value | anchored, with one way to match |
| `strings.ts`, `WHOLE` | from a `<si>` to the next `<` | `[^<]*` cannot pass that `<`, and gives up one character at a time without another scan |
| `unescape`: `_x0041_` | a text | one loop from `_x` to `_x`, 7 characters at most from each. Half of a pair that is escaped has the text checked once more, at its end |
| `append`: joins the pieces of a text | nothing | V8 joins them once, when the text is read; 229,369 characters at most |
| `sheet.ts`, `WHOLE` | about 110 characters | each part has a maximum |
| `NUMBER` | a value | one way to match each text: a run of digits can only be all of one part. (`\d+\.?\d*` had as many ways as digits) |
| `at`: a cell's place; `true` and `false` | 11 characters; anchored words | fixed |
| `finish`: fills a row up to the cell | the columns between | `columns`, for each row that has a value. The checking pass only counts |
| `dates.ts`, `PIECES` | a number format, 1,024 characters at most | each character is in one piece; no piece starts again inside of another |
| `CODES`, and the codes of a word | a word of it | a run of `a` has one way to match (`(?!a)`) |
| `parseIso` | a value | anchored, and each part has a maximum. What it shows is worked out from the numbers it found |
| `workbook.ts`, `relations`: the kind's end, `resolve`, `.bin` | an attribute; a target of 1,024 characters | 7 kinds are compared; one pass each |
| `only`: the strings' and the styles' relationship | the relationships | twice in all, and there are no more than `parts` |
| `zip.ts`, `index`: the end record | the last 64 KiB | each place is looked at once, in 6 bytes |
| `list`: names, extra fields | the index, 8 MiB at most | each field starts where the one before ends |
| `old`: the names of streams | 4 KiB | fixed |

## 7. What it refuses

Three errors, made with `defineErrors`. No message or data carries the content of a cell.

| Error | Data | When |
|---|---|---|
| `XlsxTooLarge` (413) | `{ limit, max, sheet? }` | any limit in §5 but those of the XML's form |
| `XlsxUnsupported` (415) | `{ format }` | `.xls`, a file with a password, `.xlsb`, `.ods`, a zip method other than stored or deflate, a zip in several disks, XML that is not UTF-8 |
| `XlsxInvalid` (422) | `{ part?, reason }` | not a zip (a CSV or HTML named `.xlsx`), cut short, damaged, missing parts, rows or cells out of order, a value that its type cannot have, §6 |

A file with a password and an old `.xls` start with the same bytes; the reader looks further to name the right one. Read
and not refused, because common programs write them: zip64, tags with a prefix (`<x:row>`), and strict Open XML.

Out of scope: writing files, `.xls`, formatting, comments, formulas as text. For a file over the limits the way out is
still a container (PLAN L13), which does not exist yet.

## 8. Tests

- **Files made by the tests**, one per row of §4 to §7 (`cells`, `dates`, `limits`, `hostile`). Each limit is tried at its value
  and one past it, and no sheet may be given before the refusal. A good file is cut at every seventh byte, and has each of its
  bytes changed in turn: always an error with a name, or the same rows.
- **Against others:** 60 random workbooks written by ExcelJS give the same values in both (`compare`). 400 random documents give
  the same tags, attributes and text as `saxes` (`xml`): entities, `CDATA`, comments, attributes in any order and quotes.
- **In pieces of 1 byte, 7 bytes and 4 MB:** the same rows, so a tag or a character that is cut between two reads is whole.
- **The two ways to read an element agree** (`pieces`): 150 random documents, half of them damaged (tags that cross, that come after
  the root, too deep), give the same rows or the same error in pieces of 1 byte, of 60 and in one. In pieces of 1 byte nothing is
  ever read whole.
- **Hostile forms** (`work`): the CPU of 40 of them grows with their size, and eight in which a hundred short texts could each keep a
  piece of 1 MB are read in a heap of 48 MB. No kind of cell costs more than 3.5 times a number, for what it takes of the limits. No test
  holds a number of seconds.
- **In workerd with a heap of 64 MB** (`heap`): short texts of one and of two bytes a character, each beside 1 MB that is not kept.
- **Dates against `Date`:** each day from 1896 to 2110, and each seventh of the years 0 to 9999.
- **Files of real programs** (`files/`): Excel, LibreOffice and Google Sheets, from the tests of ExcelJS and openpyxl, with their
  source and licence.
- **In workerd over a real local R2**, through `ctx.storage.open`, and the same action in an `emberTest`.
- **Bench** (§5, "Memory").
