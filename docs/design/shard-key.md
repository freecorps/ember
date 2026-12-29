# The shard key of a table (#214)

> **Status:** enforcement is implemented. So is leaving the field out of the index keys of new tables (elision, [key-format-4.md §2](key-format-4.md)); §4 says what it relies on. Existing tables get it from `ember shards upgrade`.

`defineTable({ orgId: v.string(), ... }).shard("org", "orgId")` says that a row is in the shard `org:<its orgId>`. Until now nothing checked it: a write could store organization B's row in A's shard, where B never sees it and A may.

## 1. The rule

A document of a `.shard(kind, field)` table is written only in the shard `<kind>:<String(value of field)>`. Anything else is `WrongShard`, with `data = { table, field, expected, shard }`. The value is compared the way `checkShard` compares a function's shard argument. The schema requires the field, with the validator of the shard's key; where its validation is off, a row whose field holds no string, number, int64 or boolean is refused in every shard.

| Write | What happens |
|---|---|
| `insert`, also with `{ id }`; writes of triggers, due handlers, jobs and the dashboard | refused in another shard, and in a shard of another kind (`global:main` too) |
| `patch`, `replace`, `increment` | refused when they give the field another value than the shard's key |
| `ember import`, `ember import convex` | the document is reported as invalid and left out; with `strict` the batch fails. `--dry-run` and `verify` use the same function |
| a client's optimistic write | not checked: it shows until the server refuses the mutation, as with every other check of the server |
| a table whose index keys leave the shard key out | refused unless it is that very string, also when it has the same text (`5` for `"5"`, without schema validation) |
| an engine that knows no shard name (some tests) | not checked, but for such a table |

One function decides: `misplaced` in `packages/server/src/shard-key.ts`.

## 2. Rows that were misplaced before

They stay where they are and stay readable. A write that **keeps** their value is allowed, so they can be changed, repaired (the shard's own key) and deleted. No write gives a row another wrong value. An import of an export that has such rows leaves them out: `ember import ember` names each one and exits 1 (`--allow-missing` accepts it). To bring them, repair them before the export, or import with `.shard()` off.

An app that has `.shard()` on a table and writes it in another kind of shard (usually `global:main`, because the function declares no `shard`) gets `WrongShard` on every insert after the upgrade. The error names both ways out: declare `shard` on the function, or take `.shard()` off the table. Taking it off moves no data. It changes no index in that shard; in one of the right kind, whose keys leave the shard key out, the indexes led by it are built again. There, a table of more than 100,000 rows keeps refusing another key until the operator's upgrade ([key-format-4.md §6](key-format-4.md)).

## 3. Tables without `.shard()`

- **Tables that only functions with `fromAuth` write.** Not checked: the schema does not say which field holds the key, and guessing it from a name could refuse a valid write. `.shard()` is how to say it.
- **`auth:*` copies of an organization's rows.** Not checked, and they have no `.shard()`. Only the applier writes them, and the source picks the rows of each shard. A second check here would stop a copy instead of a mistake.
- **`.replicated()` tables** and **components' tables** cannot have `.shard()`.

## 4. What elision and co-location may rely on

- No **new** row breaks the rule in a shard that knows its name. Old rows may, so a table's keys lose the field only after a scan of that shard found no misplaced row, in the transaction that records the table's new format. A table with one keeps its full keys.
- **One encoded value.** The rule compares text, so a shard may hold two key values that an index tells apart: `0` and `-0` with `v.number()` in `org:0`, `5` and `"5"` with a union in `org:5`. A table is elided only when the key's validator takes strings alone, and its scan and its writes then ask for the shard's key itself, a string (`===`, and well formed: SQLite stores half of a surrogate pair as another character). With `schemaValidation: false`, a number written to a string key passes the rule and is stored as another text (`5` as `"5.0"`): the same check refuses it.
- A table that is elided has no misplaced row to keep, so the allowance of §2 no longer applies to it.
- Taking `.shard()` off an elided table, or naming another field, needs its keys rebuilt: the planner has to treat it as a change of every index.
- `.within()` (#224) checks the parent at the same place as this rule, after the schema's validation.

## 5. Alternatives

- **A warning first, or an option to turn it off.** Two behaviours to support, and elision could rely on neither. Taking `.shard()` off is already the way out.
- **Refusing every write of a misplaced row.** An app would find rows that it can neither repair nor delete.
- **Checking when the schema is migrated.** It would read every row of every shard at the first boot after a deploy. The scan belongs to the table's own rebuild (§4).

## 6. Evidence

- `packages/server/test/shard-key.test.ts`: each kind of write, keys of each type, a caught refusal, rows from before the rule, the import. Six faults planted, each one seen.
- Runtime `test/import.test.ts` ("a .shard() table takes the rows of its own shard only"): a mutation and an import in workerd. cli `test/import-convex.test.ts`: the dry run.
- Cost: none that can be measured. 50k inserts in turns with `main` (`bench:storage`, compact 3, 14 indexes, three runs each): 38.9, 39.0 and 39.9 µs per document against 40.1, 40.2 and 40.3.
