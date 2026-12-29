# Rows that stay with their parent: `.within(parent, field)` (#224)

> **Status:** the declaration, the engine's rules, the planner of cuts and the import's routing are implemented. Still to come in #224: the codemod's suggestions.

```ts
orders: defineTable({ orgId: v.string(), total: v.number() }).shard("org", "orgId"),
orderLines: defineTable({ orgId: v.string(), orderId: v.id("orders"), qty: v.number() })
  .shard("org", "orgId")
  .within("orders", "orderId", { onDelete: "cascade" }),
```

An order and its lines are a **group**. When a tenant is split over several objects (#225), a group is never cut, so a mutation of one order and its lines stays in one object. Rows are archived by whole groups too (#222). Without `.within`, nothing changes for a table.

## 1. The declaration

`defineSchema` refuses, each with its own message: a parent that is no table; a field that is not a required, top-level `v.id(parent)` (in every variant of a union table); an encrypted field; two parents; a cycle; more than 4 parents above a row; a `.replicated()` table on either side; a parent in another kind of shard, or with `.shard()` on one side only.

It needs a db index led by the field that is not sparse. It uses the one the table has, or adds `by_<field>`. When that name is taken by another index (in any case: `by_orderid` takes `by_orderId`), is `by_id` or `by_creation_time`, or cannot be an index's name, the schema is refused too: declare one. An added index is not in the table's types: declare it to query by it. The manifest has `within: { table, field, index, onDelete? }`, and a schema without `.within` keeps its hash. Changing `onDelete` changes no table and no index.

## 2. The rules

| | |
|---|---|
| Insert | The parent must be in this shard, or it is `ParentNotFound`. It may have been inserted earlier in the same mutation, but not be in the middle of it: a child written in the callback of its parent's own `insert(table, (id) => doc)` comes too early. |
| `patch`, `replace` | The field keeps its value (`ValidationError`). |
| Delete of the parent, `onDelete: "none"` (default) | The children stay, with an id of nothing. This is what Convex does. |
| `"restrict"` | `ChildrenExist` while there is a child. |
| `"cascade"` | Every child is deleted first, level by level, in the same transaction. A refusal anywhere, the transaction's limits included, leaves every row, even when the handler catches it. |

- **Children go before their parent**, so a trigger on a line can still read or change its order. If the triggers delete the parent themselves, the delete is done. If they insert children, those are deleted or refuse the delete like the others.
- **Except when a trigger starts the cascade** (a trigger on customers deletes the orders). What a trigger writes has its own triggers run after it, as everywhere, so the lines' triggers find no order: they must check that it is there.
- **A row whose parent is gone** (`"none"`, or from before `.within`) can be read, changed and deleted, and given a parent that is there. It cannot be given another that is not.
- **While the index is being filled** after a schema change, a delete that needs it is `IndexNotReady`. It could miss children otherwise.
- **Not checked:** a client's optimistic write, as with every check of the server; and the shard's import, because an export may rightly hold rows whose parent was deleted, and a restore must not lose them.
- The check is in the same place as [the shard key's](shard-key.md) (`checkDoc` in `engine.ts`), after the schema's validation.

## 3. What splits, archives and imports may rely on

`packages/server/src/groups.ts`, pure functions:

- `groupRoot(manifest, table, doc, get)`: the id of the top row of the group, as the rows are now. A row whose parent is gone has the missing id as its root, so siblings stay together.
- `groupToken(root)`: 16 bits from a hash of the root. Every row of a group has the same one.
- `planCuts(weights, parts)`: `weights` has `[token, weight]` pairs (bytes, or 1 for each row), and a token may come up again. Where to cut a shard into ranges of about the same weight. A cut falls between two tokens, so rows with one token are never separated. A group heavier than a range has about one for itself: light neighbours may share it.
- `rangeOf(cuts, token)`: the range that holds a token.

**A row is found by the token it was given, not by one worked out again.** It gets its parent's token when it is inserted, or its own when it has no parent. The root as the rows are now can change later:

| What happens | The root worked out now | What the token must do |
|---|---|---|
| A row in the middle is deleted (`onDelete: "none"`) | The rows below it get the missing id as their root | Nothing: they stay in their range |
| A row whose parent is gone is given one that is there | The new parent's | The row takes the parent's token, and so do the rows below it, in the same transaction |
| A missing row in the middle comes back, by `insert(..., { id })` or an import | The one of the row that came back | As above, for the rows below it. Those that are already in another object stay without a parent |
| A missing row at the top comes back | The same | Nothing |

- **#225** has to store the token (in the id, or beside the row) before the first cut. For the rows that are there by then it works out the root once.
- **#222** archives a group by its root of now. The rows left by a deleted middle row are then a group of their own, which may go to R2 before or after the rest.

**`ember import convex`** sends a row `.within` a parent to the parent's shard, as `via: { child: field }` in `import.config.ts` did. `via` is deprecated: an entry overrides the schema, and `undefined` sends the table to `route`. A row whose parent was skipped or is not in the snapshot is left out and counted, as before. In delta mode, a parent whose `route` changes moves without its children, which follow when they are changed themselves: finish such moves before a split.

## 4. Alternatives

- **Checking the parent when the schema is migrated.** It reads every row at the first boot after a deploy. Rows without a parent are allowed anyway.
- **A parent that can change.** The group would move between objects inside a patch. Deleting and inserting says what happens.
- **Storing the root in every child.** It saves the walk up (at most 4 reads by id) and costs a field in every row. #225 can put it in the id instead.

## 5. Evidence

- `packages/server/test/within.test.ts`, with 27 faults planted, each one seen. The planner's test builds 60 random forests, with large groups and missing parents.
- Runtime `test/admin-data.test.ts` ("away from its parent"): the rules and a cascade in workerd, through the dashboard's data API. That API also answered 500 to the `WrongShard` of #214, and says 400 now.
- `bench/megatenant` declares its order lines `.within` their orders: created in workerd by its smoke test.
- **Cost**, engine on `node:sqlite`, 13 runs of each in turns, medians, 3 indexes per line:

| | Without | With | |
|---|---:|---:|---:|
| A mutation that writes an order and 5 lines | 51.1 µs | 51.5 µs | +1.0% |
| A mutation that adds one line to an older order | 15.0 µs | 16.8 µs | +12.7% |

The parent just written is known without a read. An older one costs one read by id (1.8 µs, one billed row). That is over the 5% aim of #224 for a mutation that does nothing else, measured without the Worker, the commit and the network around it.
