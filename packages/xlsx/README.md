# @freecorps/ember-xlsx

Reads an XLSX in an [Ember](https://github.com/freecorps/ember) action, in batches of rows:

- **every limit is checked before the first row**, so a file that is refused has written nothing;
- **memory does not grow with the rows**, only with the file's table of shared texts, which has a limit;
- dates come as text, and every value is one that a mutation takes.

It reads `.xlsx` and `.xlsm`. It does not write files, and does not read `.xls`, `.xlsb`, `.ods` or a file with a password.

```sh
npm install @freecorps/ember-xlsx
```

## Import a file

```ts
import { readXlsx, xlsxRow } from "@freecorps/ember-xlsx";

export const importCustomers = internalAction({
  args: { file: v.file() },
  handler: async (ctx, { file }) => {
    const source = await ctx.storage.open(file);
    if (!source) return;
    for await (const sheet of readXlsx(source, { sheets: (s) => s.name === "Customers" })) {
      for await (const rows of sheet.batches(500)) await ctx.runMutation(internal.customers.insertRows, { rows });
    }
  },
});

export const insertRows = internalMutation({
  args: { rows: v.array(xlsxRow) },
  handler: (ctx, { rows }) => {
    for (const { row, cells } of rows) {
      const [name, since] = cells;
      if (typeof name !== "string" || typeof since !== "string") throw errors.BadRow({ row });
      ctx.db.insert("customers", { name, since });
    }
  },
});
```

- **The source** is what `ctx.storage.open(id)` answers, a `Uint8Array`, a `Blob`, or anything with `size` and
  `read(offset, length)`. A stream is not one: the index of the file is at its end. A source of your own must not change while it is
  read: each part is read twice, and a change may be seen only after some rows were delivered.
- **A sheet** has `name`, `index`, `hidden` and `rowCount`. It is read in its turn, before the loop goes on to the next.
- **A row** is `{ row: 17, cells: [...] }`, with the number that the spreadsheet shows. Rows without a value are left out.
- **It is not one transaction.** Each batch commits by itself. To go on after a failure, save the last `row` and pass it:
  `sheet.batches({ rows: 500, after: 12_000 })`.
- It needs `nodejs_compat`, Ember's default, and runs in `emberTest` and `convexTest` too.

## What a cell becomes

| In the file | Value |
|---|---|
| Text | `string`, without its formatting |
| Number, boolean | `number`, `boolean` |
| Number shown as a date | `"2026-12-25"`, `"2026-12-25T10:30:00"` or `"10:30:00"`; no zone, since the file has none |
| Elapsed time (`[h]:mm`) | the `number` of days |
| Formula | its saved result; `{ error: "NoValue" }` when the file has none |
| `#N/A` and the others | `{ error: "#N/A" }` |
| Empty | `null`; nothing after the last value of the row |

**Dates follow the cell's format.** One that shows a day gives the day, one with a time gives both, one of a time alone gives the time;
a time that the number has is never dropped. A date that the file has as text (strict Open XML) follows the format too:
`2026-12-25T00:00:00` in a cell formatted `dd/mm/yyyy` is `"2026-12-25"`, and without a date's format it stays as it is.

- A date that does not exist (Excel's 29 February 1900), a negative one and one after the year 9999 stay the `number` they are in the
  file. `dates: "number"` leaves all of them so.
- Some of Excel's built-in formats are a date in one language and a time in another, and the file does not say which. There a whole
  number is a day, and one below 1 a time.
- A format with a digit's place is a number, whatever letters it has beside it: `0 ppm`, `0 m`.

## Limits

```ts
readXlsx(source, { limits: { rowsPerSheet: 30_000 } });
```

| Limit | Default | |
|---|---|---|
| `unpackedBytes` | 300 MiB | the parts that are read, unpacked |
| `tags` | 18,000,000 | tags, comments and entities (`&amp;`) in those parts; also texts with a carriage return, and with half of an escaped pair |
| `rowsPerSheet` | 250,000 | rows with a value |
| `columns` | 1,000 | |
| `rowBytes` | 2 MiB | a row's texts in UTF-8, and 8 bytes for each cell |
| `totalRowBytes` | 1 GiB | the same, over all rows of the sheets that are read |
| `sharedStringsBytes` | 64 MiB | the table of texts, as held in memory |
| `numberFormats` | 4,096 | those that the file declares (Excel has about 250) |
| `parts` | 5,000 | files in the zip, and tabs of the workbook |

**Files from strangers.** The defaults are for files that people make. A hostile file of less than 1 MB may take 15 to 25 s of CPU at the
defaults (the worst that was found, ISO dates with text between their tags, measured in Node on a loaded laptop; how fast production is next to it is not known). So read such files in an action or a
job of a queue, never in the request, and lower `unpackedBytes`, not `tags`: at 50 MiB, which is still about 70,000 rows of 20 columns,
such files took 5 s or less.

**Files that are larger by nature.** `tags` leaves an action some of its 30 s: 200,000 rows of 20 columns with 2,000,000 different texts
need 14 million. If your own files need more, set it yourself.

A sheet that `sheets` leaves out is not read and counts for nothing. The error of a limit names the option that raises it. The errors are application errors (`xlsxErrors`), and none
has the content of a cell:

| Error | Data | |
|---|---|---|
| `XlsxTooLarge` (413) | `limit`, `max`, `sheet` | |
| `XlsxUnsupported` (415) | `format` | another format, or a password |
| `XlsxInvalid` (422) | `part`, `reason` | not a spreadsheet, or a damaged one |

**How large a file fits.** 200,000 rows of 20 columns were read in workerd with a heap of 128 MB: 2.6 s of CPU with 20,000 texts
that repeat, and 5.2 s with 2,000,000 texts, none twice. The second needs `sharedStringsBytes` raised, since its table takes
70 MiB. That table is outside of the JavaScript heap, and whether Cloudflare counts it toward the 128 MB of an isolate is not
known, so raise the limit with care. An action has 30 s of CPU by default.

How it works, and why it is not ExcelJS: [docs/design/xlsx.md](https://github.com/freecorps/ember/blob/main/docs/design/xlsx.md).
