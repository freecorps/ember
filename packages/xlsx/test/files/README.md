# Files made by real programs

Taken unchanged from the tests of two MIT-licensed projects, to check that `readXlsx` reads what programs write
(`test/compare.test.ts`). None holds anything about a person.

| File | Made by | From |
|---|---|---|
| `gold.xlsx`, `test-issue-988.xlsx`, `test-pr-567.xlsx` | Excel | ExcelJS |
| `google-sheets.xlsx` | Google Sheets | ExcelJS |
| `libre-calc-as-office-open-xml-spreadsheet.xlsx`, `dateIssue.xlsx` | LibreOffice | ExcelJS |
| `contains_chartsheets.xlsx`, `legacy_drawing.xlsm`, `empty_with_no_properties.xlsx` | Excel | openpyxl |

- **ExcelJS**: <https://github.com/exceljs/exceljs> at `5bed18b45e824f409b08456b59b87430ded023ab`, `spec/integration/data/`.
  MIT License, Copyright (c) 2014-2019 Guyon Roche.
- **openpyxl**: <https://foss.heptapod.net/openpyxl/openpyxl> at `52c77fdee169dceefc11aceef956aa0367e9759a`,
  `openpyxl/reader/tests/data/`. MIT License, Copyright (c) 2010 openpyxl.

Both under these terms:

> Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation
> files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy,
> modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the
> Software is furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all copies or substantial portions of the
> Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
> WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
> COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,
> ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
