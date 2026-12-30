# Moving the data

`ember import convex` loads a Convex snapshot and keeps `_id`, `_creationTime` and storage ids as they are, so ids that
other systems hold stay good. New documents get Ember ids (`books_01KB3V9QZT8MWXE5R7C2HJNPDF`): a table then has both forms.

## Steps

1. **Ask the user for a snapshot**, or for permission to make one: it holds their production data.
   `npx convex export --prod --path snapshot.zip --include-file-storage` (without `--prod` it is the dev deployment). Keep the ZIP and `.ember/` out of git.
2. **Write `ember/import.config.ts`** (below). Without it: `ember import needs ember/import.config.ts`.
3. **Dry run.** Reads, routes and checks every document on this machine, and sends nothing:

   ```sh
   npx ember import convex snapshot.zip --dry-run
   ```
   ```text
   warning: table drafts of the snapshot is not in ember/schema.ts: not imported (add it, or list it in skip)
   Dry run (nothing uploaded): 1 shard(s)
     clubs                            1 read         1 valid       0 invalid       0 skipped  1 shard(s)
     notes                            2 read         1 valid       1 invalid       0 skipped  1 shard(s)
     invalid notes jh7081040g2081040g2081040g209hs3 (global:main): body: Missing required field
   ```
   **With invalid documents it exits 1**, and an import would leave them out (0.13.4 and older exit 0: read the columns). `skipped`
   ones do not change the exit code. Go on when both columns are 0, or when the user accepted what is missing (`--allow-missing`).
4. **Load it into the local runtime.** Both commands need the same admin token. Any text does for a local one:

   ```sh
   EMBER_ADMIN_TOKEN=local-only npx ember dev
   EMBER_ADMIN_TOKEN=local-only npx ember import convex snapshot.zip
   EMBER_ADMIN_TOKEN=local-only npx ember import verify convex snapshot.zip
   ```
   Good: `ok: 4 (table, shard) pairs match`. Verify compares a hash of every document, but does not count the invalid
   ones that the import left out: step 3 is the check for those.
5. **A deployed environment: ask the user first**, each time. `--env <name>` writes to it. An import closes every
   open socket of the shards that it writes, and clients see partial data until it ends.

The same command goes on after a stop, and does not send a document twice.

## Fixing invalid documents

- The schema is stricter than the data: make the field `v.optional()`, or give a value in `transform`.
- A table is gone on purpose: `skip`.
- After a change of `route`, the next run stops, since documents would have another shard. `--fresh` sends **all**
  documents again, over what the app changed since, and leaves the copies in the old shards. Locally, stop `ember dev`
  and delete `.ember/state` and `.ember/import` instead. In a deployed environment ask the user.

## One shard for all

What the codemod's output expects: functions with no `shard` run in `global:main`.

```ts
// ember/import.config.ts
import { defineImport } from "@freecorps/ember-server";

export default defineImport({
  route: () => "global:main",
  skip: ["drafts"],
});
```

## A shard for each tenant

Only after the schema and the functions were moved to shards. `route` gives the shard of a document, or `null` to leave
it out. A child table that has no field for the tenant follows its parent by `via`: tasks to the shard of their project,
comments to the shard of their task.

<!-- app: import-by-tenant -->

```ts
// ember/schema.ts
import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    projects: defineTable({ orgId: v.string(), name: v.string() }).shard("org", "orgId").index("by_name", ["name"]),
    tasks: defineTable({ projectId: v.id("projects"), title: v.string() }).index("by_project", ["projectId"]),
    comments: defineTable({ taskId: v.id("tasks"), body: v.string() }).index("by_task", ["taskId"]),
    plans: defineTable({ code: v.string(), seats: v.number() }).index("by_code", ["code"]).replicated(),
  },
});
```

```ts
// ember/import.config.ts
import { defineImport } from "@freecorps/ember-server";

export default defineImport<string>({
  route: (table, doc) => {
    if (table === "projects") return `org:${doc.orgId}`;
    if (table === "plans") return "global:main";
    return null;
  },
  via: { tasks: "projectId", comments: "taskId" },
  skip: ["sessions"],
  transform: (table, doc) => (table === "projects" && doc.name === undefined ? { ...doc, name: "Untitled" } : doc),
});
```

- `<string>`: without it TypeScript takes the names of the tables from `skip` alone, and refuses the others.
- A `.replicated()` table goes to `global:main`, which sends the copies. Any other shard stops the import.
- A document in another shard than its `.shard()` field says is invalid.
- `route` is asked for the table `"_storage"` too: files that no `v.file()` field names. `null` leaves them out.

## What a snapshot does not bring

| Not there | What to do |
|---|---|
| Tables of components (`_components/`) | install the Ember component; its state starts empty |
| Scheduled functions that wait | schedule them again, with a mutation of the app |
| Users, accounts, sessions | they belong to auth: see `components-and-auth.md` |
| Environment variables | `ember env set NAME --env prod` for each (the user has the values) |
| Files, when the export had no `--include-file-storage` | the import exits 1 and names them; import again with a ZIP that has them |

## The switch

Plan it with the user, who decides the moment. In short: import and verify in an environment that nobody uses, test
the app there, stop the writes in Convex, take a last snapshot, import it into an empty environment, verify, and point
the clients at Ember. On a paid Convex plan `ember import convex --from-deployment <url> --deploy-key-env CONVEX_DEPLOY_KEY --watch`
goes on taking changes until the switch (documents only, no files). Leave the Convex deployment as it is until the user says that it can go.
