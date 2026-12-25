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
| Added to the Worker's bundle | 1,919 KiB | 22 KB (8.7 KB in gzip) |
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
  their size does not count.
- **A sheet is read in its turn.** Once the loop goes on, or ends, reading an earlier one is an error that says so.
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

A date is a number of days with a format that shows one. The text says what the format shows and never drops what it does not:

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
the next day, and no second is ever 60. A date that the file has as ISO text (`t="d"`, strict Open XML) follows the same rule,
without its zone if it has one; one that does not exist (30 February) is `XlsxInvalid`.

## 5. Limits

| Limit | Default | Checked |
|---|---|---|
| `unpackedBytes`: the XML parts that will be read | 300 MiB | by the declared sizes first, then by counting |
| `parts`: files in the zip | 5,000 | in the zip's index |
| `rowsPerSheet` | 250,000 | counted in the checking pass |
| `columns` | 1,000 | checking pass, by the cell's reference |
| `rowBytes`: a row's texts in UTF-8, and 8 bytes for each cell | 2 MiB | checking pass, by the strings' lengths |
| `sharedStringsBytes`: as held in memory, 4 bytes per string included | 64 MiB | while they are read |

- **Order:** the zip's index, then the shared strings and styles, then the checking pass over each chosen sheet, then the
  first row. The checking pass runs the same code as the delivery, and builds no string. It costs about as much CPU as the
  delivery does.
- **`rowBytes` is there because a string can be named many times:** 1,000 cells that point at one text of 32,767 characters are
  32 MB in one row, from a file of a few KB. The default is as much as a document takes. A row that passes it could not be
  written as one.
- **`rowsPerSheet` counts rows with a value.** A sheet formatted to its last row has a million that are empty; they cost CPU, and
  count toward `unpackedBytes`.
- **`columns` is there because of one trick:** a single cell in column XFD makes a row of 16,384 values.
- **Fixed and not configurable:** a text of more than 32,767 characters (Excel's own maximum); an XML tag, or a text between
  two, of more than 1 MiB; the zip's index, 8 MiB; 65,536 formats of cells and as many of numbers (Excel: about 65,490).
  A sheet has a part of its own, so there are never more sheets than `parts`; its name has at most 255 characters.
- **No limit on merged cells, unlike the issue.** They cost memory in ExcelJS because it builds them. This reader never
  does, so the limit would protect nothing.
- **CPU has no limit of its own.** An action has 30 s by default. 200,000 rows of 20 columns took 4 to 6 s of it, before what
  the app does with the rows.

### Memory

| What | At most |
|---|---|
| Shared strings, in UTF-8 blocks of 1 MiB | 64 MiB (`sharedStringsBytes`), and one block |
| What each cell format shows | one small number each, 65,536 at most |
| List of sheets | 5,000 (`parts`), with names of up to 255 characters |
| Part of the file being read | 4 MiB |
| Inflated and not yet read | 64 KiB |
| XML token being read | 1 MiB |
| The current batch | 1 MiB by default, plus one row (`rowBytes`) |

Bytes here are UTF-8; a string in V8 takes one byte a character, or two.

**A loop that stops in the middle** (`break`, `return`, a throw) frees the inflater and the strings. While the app works on a
batch, nothing more of the file is read or inflated.

Measured in workerd with V8's heap held to 128 MB, 200,000 rows of 20 columns, in batches of 500 (`bun run bench` in the
package):

| File | Limits | Shared strings | CPU | The process grew by |
|---|---|---|---|---|
| 21.2 MB, 20,000 texts that repeat | the defaults | 0.7 MiB | 4.1 s | 155 MB |
| 26.1 MB, 2,000,000 texts, none twice | the defaults | refused, `sharedStringsBytes` | 2.2 s | 97 MB |
| the same | `sharedStringsBytes: 128 MiB` | 69.5 MiB | 5.7 s | 145 MB |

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

## 7. What it refuses

Three errors, made with `defineErrors`. No message or data carries the content of a cell.

| Error | Data | When |
|---|---|---|
| `XlsxTooLarge` (413) | `{ limit, max, sheet? }` | any limit in §5 |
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
- **Files of real programs** (`files/`): Excel, LibreOffice and Google Sheets, from the tests of ExcelJS and openpyxl, with their
  source and licence.
- **In workerd over a real local R2**, through `ctx.storage.open`, and the same action in an `emberTest`.
- **Bench** (§5, "Memory").
