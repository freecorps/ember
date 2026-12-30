# Offline, XLSX, encryption, Expo, lint

These are libraries, or need a design first. Read the README in `node_modules/@freecorps/ember-<name>/` before you write code with one.

| Need | Package | Know before you start |
|---|---|---|
| The app works without a network | `ember-offline` | An option of `EmberClient` (`storage`), below. Mutations wait and are sent later, once each; they do not run on the device unless you ask |
| Read an XLSX | `ember-xlsx` | Below. Only reads `.xlsx` and `.xlsm`; CSV is a parser of your choice in an action |
| Content that the server cannot read | `ember-e2ee` | A project, not an option: keys, devices, recovery. The server cannot search, sort or show such fields. A lost key is lost data. Ask the user whether they need that |
| Push whose text Apple and Google cannot read | `ember-expo-push` with `ember-push` | Needs native tokens, an EAS or local build (not Expo Go), iOS 17 to decrypt |
| Update an Expo app without the store | `ember-expo-updates` | `defineApp().use(expoUpdates)`, `"resources": { "files": true }`, then `ember expo publish`, which reaches real users: ask first |
| Ember in Expo or React Native | `ember-react-native` | Provider and hooks come from it too, with sign-in in SecureStore |
| Queries in TanStack Query's cache | `ember-react-query` | Only if the app already uses TanStack Query; else `ember-react` |
| Lint rules for agents and people | `eslint-plugin-ember` | `import ember from "@freecorps/eslint-plugin-ember"`, `export default [ember.configs.recommended]` |
| A page of yours in the Ember Dashboard | `ember-dashboard-sdk` | For authors of components |

## Offline in a browser

<!-- app: components-more -->

```ts
// ember/schema.ts
import { defineSchema, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  tables: {
    todos: defineTable({ text: v.string(), done: v.boolean() }),
    customers: defineTable({ name: v.string(), since: v.string() }), // for the XLSX below
  },
});
```

```ts
// ember/todos.ts
import { query } from "./_generated/server";

export const list = query({ handler: (ctx) => ctx.db.query("todos").order("desc").take(100) });
```

```ts
// src/ember.ts
import { EmberClient } from "@freecorps/ember-client";
import { coordinateTabs } from "@freecorps/ember-offline";
import { indexedDbStorage } from "@freecorps/ember-offline/indexeddb";
import schema from "../ember/schema";
import * as todos from "../ember/todos";

// coordinateTabs: without it, tabs of one browser overwrite each other's data. Never change the name later.
const storage = coordinateTabs({
  name: "my-app",
  open: () => indexedDbStorage({ name: "my-app", schema, queries: { "todos:list": todos.list } }),
});

export const client = new EmberClient({ url: window.location.origin, defaultShard: "global:main", storage });
```

The queries named there run on the device when there is no network, over the rows that it has seen. Their code is then in the
page: no secrets in those modules. Call `storage.clear()` at sign-out on a shared device.

## Import an XLSX

Needs `"resources": { "files": true }` and an upload first (skill `ember`).

```ts
// ember/errors.ts
import { defineErrors, v } from "@freecorps/ember-server";

export const errors = defineErrors({ BadRow: { data: v.object({ row: v.number() }) } });
```

```ts
// ember/customers.ts
import { v } from "@freecorps/ember-server";
import { readXlsx, xlsxRow } from "@freecorps/ember-xlsx";
import { internal } from "./_generated/api";
import { internalAction, internalMutation } from "./_generated/server";
import { errors } from "./errors";

export const importFile = internalAction({
  args: { file: v.file() },
  handler: async (ctx, { file }) => {
    const source = await ctx.storage.open(file);
    if (!source) return;
    for await (const sheet of readXlsx(source, { sheets: (s) => s.index === 0 })) {
      for await (const rows of sheet.batches(500)) await ctx.runMutation(internal.customers.insertRows, { rows });
    }
  },
});

/** Each batch commits alone: an error in the fifth leaves four in the table. */
export const insertRows = internalMutation({
  args: { rows: v.array(xlsxRow) },
  handler: (ctx, { rows }) => {
    for (const { row, cells } of rows) {
      if (row === 1) continue; // the titles
      const [name, since] = cells;
      if (typeof name !== "string" || typeof since !== "string") throw errors.BadRow({ row });
      ctx.db.insert("customers", { name, since });
    }
  },
});
```
