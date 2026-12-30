# Presence, typing, cursors; feature flags

One app with both. Install only what you use.

<!-- app: components-realtime -->

```ts
// ember/ember.config.ts
import { flags } from "@freecorps/ember-flags";
import { presenceChannel } from "@freecorps/ember-presence";
import { defineApp, v } from "@freecorps/ember-server";

export default defineApp({
  channels: {
    // The room `room:<id>`, joined on the shard of the same name, by signed-in users.
    "room:*": presenceChannel({
      authorize: (identity, { param, shard }) => identity !== null && shard === `room:${param}`,
      state: v.object({ name: v.string(), color: v.string() }),
      cursor: v.object({ x: v.number(), y: v.number() }),
    }),
  },
}).use(flags);
```

```ts
// ember/schema.ts
import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  shards: { room: defineShard({ key: v.string() }) },
  tables: { messages: defineTable({ roomId: v.string(), body: v.string() }).shard("room", "roomId") },
});
```

## Presence

Rooms are **channels** (`channels` above), not a component: nothing is stored, a message goes in memory from one socket to the others of the room.
So a query cannot read who is online, and nothing costs a write.

```tsx
// src/Room.tsx
import { useCursors, usePresence, useTyping } from "@freecorps/ember-presence/react";

type Me = { name: string; color: string };

export function Room({ id, me }: { id: string; me: Me }) {
  const room = `room:${id}`;
  const { members } = usePresence<Me>(room, { shard: room, state: me });
  const { typing, setTyping } = useTyping(room, { shard: room });
  const { cursors, moveCursor } = useCursors<{ x: number; y: number }>(room, { shard: room });
  return (
    <div onPointerMove={(e) => moveCursor({ x: e.clientX, y: e.clientY })} onPointerLeave={() => moveCursor(null)}>
      <p>{members.map((m) => m.state?.name).join(", ")}</p>
      <input onInput={() => setTyping(true)} onBlur={() => setTyping(false)} />
      {typing.length > 0 && <p>{typing.length} typing</p>}
      {cursors.map((c) => (
        <i key={`${c.member}:${c.key}`} style={{ position: "fixed", left: c.at.x, top: c.at.y }} />
      ))}
    </div>
  );
}
```

- `authorize` is synchronous and has no `ctx`: it cannot read the database. Decide by the identity (`identity.claims`), the room
  and the shard. For an org's rooms: `shard === ("org:" + identity.claims.org)`, with the check that both exist.
- Pass `shard` in every hook. Without it the room is in the client's `defaultShard`.
- The hooks need `<EmberProvider>` above them.
- A member is a socket: one user with two browsers is there twice. Group by `member.user`.
- Per socket: 8 channels, 4096 characters a message, 20 messages a second. State: 512 characters.
- "Last seen" is a field in a table that you write now and then; presence does not keep it.
- `emberTest` does not run channels. Try it with `ember dev` and two windows.

## Feature flags

Flags are written in `global:main` and copied to every shard. Reading one in any query or mutation is a local, synchronous read.

```ts
// ember/flags.ts
import { FeatureFlags } from "@freecorps/ember-flags";
import { v } from "@freecorps/ember-server";
import { components, internalMutation, query } from "./_generated/server";

/** `default` is what a flag that nobody created yet answers. */
export const ff = new FeatureFlags(components.flags, {
  newCheckout: { type: "boolean", default: false },
});

/** What the browser may know: only flags with `clientVisible: true`. The user comes from the token, not from an argument. */
export const forClient = query({
  handler: (ctx) => {
    const user = ctx.auth.getUserIdentity();
    return ff.forClient(ctx, user ? { unitId: user.subject } : {});
  },
});

/** Creates the flag and gives it to `percent` of the users. Writes work only in global:main. */
export const rollOut = internalMutation({
  args: { percent: v.number() },
  handler: (ctx, { percent }) => {
    ff.set(ctx, { key: "newCheckout", type: "boolean", defaultValue: false, clientVisible: true });
    ff.setRollout(ctx, "newCheckout", percent);
  },
});
```

```ts
// ember/checkout.ts
import { mutation } from "./_generated/server";
import { ff } from "./flags";

export const start = mutation({
  handler: (ctx) => {
    const { subject } = ctx.auth.require();
    return ff.evaluate(ctx, "newCheckout", { unitId: subject }) ? "new" : "old";
  },
});
```

```tsx
// src/Checkout.tsx
import { FlagsProvider, useFlag } from "@freecorps/ember-flags/react";
import { api } from "../ember/_generated/api";

function Button() {
  // The second argument is the answer while it loads, and when the flag does not exist.
  return <button>{useFlag("newCheckout", false) ? "Pay now" : "Continue"}</button>;
}

export const Checkout = () => (
  <FlagsProvider query={api.flags.forClient} args={{}}>
    <Button />
  </FlagsProvider>
);
```

```ts
// test/flags.test.ts
import { emberTest } from "@freecorps/ember-testing";
import { expect, test } from "vitest";
import { api, internal } from "../ember/_generated/api";
import * as checkout from "../ember/checkout";
import app from "../ember/ember.config";
import * as flags from "../ember/flags";
import schema from "../ember/schema";

test("a flag set in global:main reaches another shard", async () => {
  const t = emberTest({ schema, app, modules: { checkout, flags } });
  const ana = t.withIdentity({ subject: "ana" });
  expect(await ana.mutation(api.checkout.start)).toBe("old");
  await t.mutation(internal.flags.rollOut, { percent: 100 });
  await t.syncReplicas();
  expect(await ana.mutation(api.checkout.start)).toBe("new");
  expect(await ana.query(api.flags.forClient, {})).toEqual({ newCheckout: true });
});
```

- A change reaches the other shards in up to about 33 seconds. It is not an emergency stop: for that, a row that an action reads.
- `ff.set(...)`, `setRollout`, `setRules`, `toggle` in another shard than `global:main` fail with `ReadOnlyTable`.
- A rollout needs `unitId`; without it everyone gets `defaultValue`. The same user always falls on the same side.
- A flag hides a button. It is no permission: check access in the function.
