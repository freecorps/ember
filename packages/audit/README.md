# @freecorps/ember-audit

A transactional audit log for [Ember](https://github.com/freecorps/ember) apps: who changed what, written by triggers
**in the same transaction as the change** (a mutation that fails leaves no audit row), with only the changed fields,
redaction and a size cap. Old rows move to R2 as gzip NDJSON on a daily cron.

```ts
// ember/ember.config.ts
import { defineApp } from "@freecorps/ember-server";
import { audit } from "@freecorps/ember-audit";
export default defineApp().use(audit, { config: { retainDays: 90 } });

// ember/triggers.ts
import { auditTriggers } from "@freecorps/ember-audit";
import { components, defineTriggers } from "./_generated/server";
export default defineTriggers({
  ...auditTriggers(components.audit, {
    tables: {
      users: { redact: ["passwordHash"], ignore: ["lastSeenAt"] },
      invoices: { fields: ["status", "amount"], ops: ["update", "delete"] },
      projects: true,
    },
  }),
});

// ember/invoices.ts: app-level events, in the mutation's transaction
import { Audit } from "@freecorps/ember-audit";
const auditLog = new Audit(components.audit);
export const send = mutation({
  args: { id: v.id("invoices") },
  handler: (ctx, a) => {
    ctx.db.patch(a.id, { status: "sent" });
    auditLog.log(ctx, { action: "invoice.sent", target: a.id, data: { channel: "email" } });
  },
});
```

## Rows

`{ table, docId, op: "insert" | "update" | "delete" | "log", actor, at, diff?, action?, data?, truncated?, omitted? }`

- `operator`: `<claim>=<value>` when an operator of `fromAuth(claim, { operator })` made the change, who is no member of the shard; absent otherwise.
  **Going back:** once a shard has a row with it, a version of this component without the field refuses that shard when it starts
  (its schema does not know what is stored). Before a rollback past the version that brought operators, know that such rows
  stop it; a deploy of the newer version opens the shard again, and nothing is lost.
- `actor`: the identity subject of the mutation, or `"system"` (jobs, crons, the dashboard). `at`: the mutation's
  `ctx.now`.
- `diff`: `{ <field>: { from?, to? } }` with only the audited fields that changed (an insert has every field as `to`,
  a delete as `from`). An update that changes no audited field writes no row. `fields` limits what is audited,
  `ignore` leaves fields out, `redact` keeps the change but stores `"[redacted]"` instead of the values.
- Size cap: 4 KiB per diff by default (`maxDiffBytes`, up to 64 KiB). Past it, whole changes are kept while they fit,
  the rest show `"[truncated]"` (`truncated: true`), and fields that do not fit even so are counted in `omitted`.
- Cost: **one audit row per audited write** (plus its index entries: `by_at`, `by_table_doc`, `by_actor`), in the
  shard of the mutation. To keep other triggers on an audited table: `users: [auditTriggers(...).users, mine]`.

## E2EE tables

`_e2ee` is never stored: a row keeps its summary `{ __e2ee: 1, scope, epoch, wkm, bytes, kc }` (`kc`: the first 8 bytes
of the key commitment, so a re-seal shows as a change), and blind indexes (`_bi_*`) are `"[redacted]"`. An `.e2ee()`
table is redacted **by default**: `auditTriggers` reads its encrypted fields from the schema's manifest (the engine
hands it the table's entry) and applies `e2eeAuditRedactor` itself, so the encrypted fields of a plaintext document of a
mixed (`optional`) table are `"[redacted]"` and an envelope nested in any value is summarized. `e2eeAuditRedactor` stays
for a table that is not `.e2ee()` but holds envelopes or secrets of its own:

```ts
auditTriggers(components.audit, { tables: { messages: true, outbox: e2eeAuditRedactor({ redact: ["payload"] }) } });
```

> **History from before sealing stays.** Rows written before a table was declared `.e2ee()`, before its documents were
> sealed (PR 7's migration seals documents that were in clear) or before this version keep the plaintext values they
> recorded, in the shard **and in the R2 archives** (gzip NDJSON, kept as long as your bucket keeps them). Redaction
> applies to new rows only. Purge them when the table is encrypted:
> `ember e2ee migrate --direction encrypt --purge-audit redact|delete` (give `E2eeMigrations` the log:
> `new E2eeMigrations(components.e2ee, { ..., audit: components.audit.lib })`), or from your own action:
>
> ```ts
> // In each shard that holds the table's history (this call purges the shard it runs on):
> await new Audit(components.audit).purgeTable(ctx, { table: "messages", mode: "redact", fields: ["subject", "body"] });
> // Then once, only after that call succeeded on EVERY shard (the archives hold every shard's history):
> await new Audit(components.audit).purgeTable(ctx, { table: "messages", mode: "redact", fields: ["subject", "body"], archives: true });
> ```
>
> `"redact"` replaces `fields` and every `_bi_*` with `"[redacted]"` and keeps envelopes only as their summary;
> `"delete"` removes the table's rows. It runs on the shard you call it on (`lib.redactTable`, batches of up to 1500,
> then `lib.settlePending`: the shard's pending archive batch is written again from the purged rows), then, with
> `archives: true`, over the install's R2 archives (`lib.scrubArchives`: each archive holding the table's rows is
> rewritten, or removed when it is left empty and the bucket has `delete`: emptied into a tombstone, which `archives`
> does not list and a scrub a day later deletes). Purge every shard before the archives:
> `archives: true` belongs only in the call made once every shard's purge succeeded (a shard still holding plaintext
> rows would archive them later, after the scrub).
>
> **A shard that you missed** writes none of it back. The scrub first marks the table in one small object of the bucket,
> `audit-scrubbed/<prefix>.json`, and every shard's archiver reads it: a row that still has what the scrub took out (one
> of `fields`, a `_bi_*` or an envelope, recorded before the scrub or within an hour of it; after a `"delete"` without
> `fields`, every row recorded before it) stays in the shard's log. The other rows are archived as ever. The dashboard shows
> how many rows are held back and of which tables, and the run logs it. Give that shard the same purge: its next archive run
> writes the rows that are left. After a `"delete"` without `fields`, a shard that was purged holds the rows that it recorded
> between its purge and the scrub too, until it gets that purge once more. Do not delete the marks object; a lifecycle rule
> for `audit/` does not reach it. When it cannot be read, nothing is archived until the next run.
>
> The mark of a field never expires. If the table's encrypted fields change, old rows that hold a field of an earlier
> scrub stay held until a purge that names it too: `purgeTable` with the old fields and the new ones. A value stored as
> `"[truncated]"` in a marked field counts as plaintext, so such a row is held as well when it was recorded up to an hour
> after the scrub, also in a shard that was purged: purge it again.
>
> Purges and archiving run safely side by side: an archive written from rows read before a purge of its shard is
> written again from the purged rows before they are deleted (the purge generation, `purgeGen` in the object's
> metadata), and two purges of different tables over one archive take turns (a lease per archive, and R2's
> conditional `put` on the etag read, so neither brings back what the other removed). Every archive write has its own
> bytes (a nonce in the gzip header), so an etag names one write even for the same rows. A removed archive stays a
> tombstone for a day, and an archive run writes its batch only within 10 minutes of starting: a run that read rows
> before a removal can never create the key again, even if it stops right after its write. A purge also writes the
> shard's pending batch again from the purged rows (`lib.settlePending`) before the archives are scrubbed. An archive
> written before this release names no shard: the scrub looks for its batch in this shard, the cron's and every shard
> of `shardKinds`, and writes the shard it finds back; one it cannot find is still scrubbed, marked and counted
> in `unreconciled` by every later scrub (a tombstone among them kept) until one finds its batch (add its shard kind
> to `shardKinds`, or run the scrub on that shard). A batch row is updated before its archive is rewritten (and removed once its tombstone is written; the next scrub of a
> tombstone removes it again), so a failed update leaves the archive for the next run. Every scrub also compares the batch row of each archive it
> visits with the archive (one read in the shard that archived it) and brings it up to date when they differ; an
> archive that names no shard gets the shard it was found in written on it before its batch row is touched.

## Reading

- `auditLog.list(ctx, { table?, docId?, actor?, op?, from?, to?, paginationOpts })`: newest first, through one index
  range (table + document, actor, table alone, or time), reactive in queries.
- `auditLog.archives(ctx)` (an action): the archive objects in R2. `readArchive(bucket, key)`: one archive's rows,
  for an app action that checks who may read it; `lib.readArchive` (internal) serves the dashboard.

## Retention and archive

A daily component cron (03:00 UTC, `hour`) on `global:main` (`shard`) archives the rows older than `retainDays`
(default 30) in batches of `batchSize` (default 1000, at most 1500):

1. a mutation claims the batch (the oldest rows past the cutoff, their ids, and the R2 key, all in a `pending` row);
2. an action reads the scrub marks (above; two reads for each batch) and writes the rows to R2 as `audit/<install>/YYYY/MM/DD/<batch>.ndjson.gz` (gzip NDJSON in Ember's tagged JSON),
   unless that object is already there;
3. a mutation deletes exactly those rows, marks the batch `archived` and, if old rows remain, schedules the next job.

A crash between 2 and 3 re-runs the same batch: the object is found and only the delete is done. Rows are deleted only
after their object exists, and each row goes to one object (two runs at once share the batch and its key): nothing is
lost or duplicated. Rows live in
the shard of each mutation: list the other shard kinds in `shardKinds` and the cron starts the archive on each of
their shards too. `archive: false` deletes old rows without writing them. The bucket is the files bucket
(`EMBER_FILES`) unless `bucket` names another binding; the orphan sweep of files never touches these keys.

## Dashboard

An "Audit log" screen per shard: the rows with filters (table, actor, op, document) and the diff in the detail, the
archive batches, the rows held back until the shard is purged, and "Archive one batch now".
