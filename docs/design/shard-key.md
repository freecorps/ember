# The shard key of a table (#214)

> **Status:** enforcement is implemented. Leaving the field out of the index keys (elision) is not: it is designed with key format 4 (#212, #213), and §4 says what it may rely on.

`defineTable({ orgId: v.string(), ... }).shard("org", "orgId")` says that a row is in the shard `org:<its orgId>`. Until now nothing checked it: a write could store organization B's row in A's shard, where B never sees it and A may.

## 1. The rule

A document of a `.shard(kind, field)` table is written only in the shard `<kind>:<String(value of field)>`. Anything else is `WrongShard`, with `data = { table, field, expected, shard }`. The value is compared the way `checkShard` compares a function's shard argument.

| Write | What happens |
|---|---|
| `insert`, also with `{ id }`; writes of triggers, due handlers, jobs and the dashboard | refused in another shard, and in a shard of another kind (`global:main` too) |
| `patch`, `replace`, `increment` | refused when they give the field another value than the shard's key |
| `ember import`, `ember import convex` | the document is reported as invalid and left out; with `strict` the batch fails. `--dry-run` and `verify` use the same function |
| a client's optimistic write | not checked: it shows until the server refuses the mutation, as with every other check of the server |
| an engine that knows no shard name (some tests) | not checked |

One function decides: `misplaced` in `packages/server/src/shard-key.ts`.

## 2. Rows that were misplaced before

They stay where they are and stay readable. A write that **keeps** their value is allowed, so they can be changed, repaired (the shard's own key) and deleted. No write gives a row another wrong value. An export that has such rows does not import them: they are reported.

An app that has `.shard()` on a table and writes it in another kind of shard (usually `global:main`, because the function declares no `shard`) gets `WrongShard` on every insert after the upgrade. The error names both ways out: declare `shard` on the function, or take `.shard()` off the table. Taking it off moves no data and changes no index.

## 3. Tables without `.shard()`

- **Tables that only functions with `fromAuth` write.** Not checked: the schema does not say which field holds the key, and guessing it from a name could refuse a valid write. `.shard()` is how to say it.
- **`auth:*` copies of an organization's rows.** Not checked, and they have no `.shard()`. Only the applier writes them, and the source picks the rows of each shard. A second check here would stop a copy instead of a mistake.
- **`.replicated()` tables** and **components' tables** cannot have `.shard()`.

## 4. What elision and co-location may rely on

- No **new** row breaks the rule in a shard that knows its name. Old rows may, so a table's keys lose the field only after a scan of that shard found no misplaced row, in the transaction that records the table's new format. A table with one keeps its full keys.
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
