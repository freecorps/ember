# React

The client is made once, outside every component. Import types and `api` from `ember/_generated`, and nothing else from `ember/`:
the rest is server code.

```tsx
// src/main.tsx
import { EmberClient } from "@freecorps/ember-client";
import { EmberProvider } from "@freecorps/ember-react";
import { createRoot } from "react-dom/client";
import { Comments } from "./Comments";
import { Tasks } from "./Tasks";

// In development Vite forwards /api and /ws to `ember dev` (skill ember-setup). An app with login: skill ember-auth.
const client = new EmberClient({ url: window.location.origin, defaultShard: "global:main" });

createRoot(document.getElementById("root")!).render(
  <EmberProvider client={client}>
    <Tasks />
    <Comments taskId={null} />
  </EmberProvider>,
);
```

## Which hook

| You need | Use |
|---|---|
| A live value; `undefined` while it loads; an error goes to the error boundary | `useQuery(ref, args)` |
| The same with `status`, `data` and a typed `error`, never thrown | `useQueryState(ref, args)` |
| Not yet: an argument is missing | `"skip"` in place of the arguments |
| A list with "load more", every page live | `usePaginatedQuery(ref, args, { initialNumItems: 20 })` |
| To call a mutation in an event | `useMutation(ref)`: a function that returns a Promise. `.safe(args)` gives `{ ok, value, error }` and does not throw |
| A form or button with pending and error | `useMutationState(ref)`: `{ mutate, isPending, error, data, reset }` |
| To call an action | `useAction(ref)`, `useActionState(ref)`: `{ run, isPending, error, data }` |
| Part of a result, rendered only when that part changes | `useQuery(ref, args, { select: (rows) => rows.length })` |
| Offline or reconnecting | `useConnectionState((s) => s.connected)` |
| A function with `shard: "org"` | `useQuery(ref, args, { shard: shards.org(id) })`, `shards` from `ember/_generated/shards` |

An app that has TanStack Query already keeps it: `@freecorps/ember-react-query` makes `queryOptions` that stay live. Expo and React
Native: `@freecorps/ember-react-native`.

## Pages, optimistic updates, errors

```ts
// ember/comments.ts
import { paginationOptsValidator, v } from "@freecorps/ember-server";
import { requireMember } from "./access";
import { fromAuth, query } from "./_generated/server";

export const list = query({
  shard: { org: fromAuth("org") },
  args: { taskId: v.id("tasks"), paginationOpts: paginationOptsValidator },
  authorize: (ctx) => {
    requireMember(ctx);
  },
  handler: (ctx, { taskId, paginationOpts }) =>
    ctx.db
      .query("comments")
      .withIndex("by_task", (q) => q.eq("taskId", taskId))
      .order("desc")
      .paginate(paginationOpts),
});
```

```tsx
// src/Comments.tsx
import { isError } from "@freecorps/ember-client";
import { useMutation, usePaginatedQuery } from "@freecorps/ember-react";
import { useState } from "react";
import { api } from "../ember/_generated/api";
import type { Id } from "../ember/_generated/dataModel";

export function Comments({ taskId }: { taskId: Id<"tasks"> | null }) {
  const { results, status, loadMore } = usePaginatedQuery(api.comments.list, taskId ? { taskId } : "skip", { initialNumItems: 20 });
  const [problem, setProblem] = useState("");
  // Shown at once; the server's result takes its place, or a refusal takes it back.
  const comment = useMutation(api.tasks.comment).withOptimisticUpdate((store, args) => {
    const tasks = store.getQuery(api.tasks.list, { done: false });
    if (!tasks) return;
    store.setQuery(
      api.tasks.list,
      { done: false },
      tasks.map((task) => (task._id === args.taskId ? { ...task, comments: task.comments + 1 } : task)),
    );
  });

  async function send(body: string) {
    if (!taskId) return;
    try {
      await comment({ taskId, body });
      setProblem("");
    } catch (e) {
      // Only the errors that tasks.comment can throw are accepted here, and `data` has its type.
      if (isError(e, api.tasks.comment, "TaskNotFound")) setProblem(`Task ${e.data.taskId} is gone`);
      else throw e;
    }
  }

  return (
    <section>
      <button onClick={() => void send("Looks good")}>Looks good</button>
      {problem && <p>{problem}</p>}
      {results.map((c) => (
        <p key={c._id}>{c.body}</p>
      ))}
      {status === "CanLoadMore" && <button onClick={() => loadMore(20)}>More</button>}
    </section>
  );
}
```

## What goes wrong

- **The list is empty and there is no error.** The query declares no `shard` and read `global:main`, or the client's token has
  another organization active.
- **`no_shard`: "... and the token has no org claim".** The user has no active organization yet. Show the queries of an
  organization only when `useClaim("org").value` is set (from `@freecorps/ember-react`): the session names it a moment too early.
- **`Cannot assign to read only property`.** A result was changed in place. Copy first: `[...rows].sort()`.
- **A new client on each render.** `new EmberClient` is inside a component: every render opens a connection.
- **State copied from a query with `useEffect`.** The copy goes stale. Use the result itself, and keep only what the user types.
- **Mutations are kept while the connection is down** and sent when it is back, once. Show it with `useConnectionState`.
