import { AuthLoading, Authenticated, Unauthenticated, useAction, useConvex, useConvexAuth, useConvexConnectionState, useMutation, usePaginatedQuery, useQueries, useQuery } from "convex/react";
import { getFunctionName, type FunctionArgs, type FunctionReturnType } from "convex/server";
import { ConvexError } from "convex/values";
import { useMemo, useState } from "react";
import { api } from "../../../packages/backend/convex/_generated/api";
import type { Doc, Id } from "../../../packages/backend/convex/_generated/dataModel";
import { MAX_LENGTH } from "../../../packages/backend/convex/limits";

type Note = FunctionReturnType<typeof api.notes.list>[number];
type NewNote = FunctionArgs<typeof api.notes.add>;
const text = (note: Note | Doc<"notes">): string => note.text;

export function Board({ lists }: { lists: string[] }) {
  const convex = useConvex();
  const { isAuthenticated, isLoading } = useConvexAuth();
  const { isWebSocketConnected } = useConvexConnectionState();
  const [skipped, setSkipped] = useState(true);
  const [said, say] = useState("");
  const [added, setAdded] = useState<Id<"notes">>();

  const inbox = useQuery(api.notes.list, { list: "inbox" });
  const late = useQuery(api.notes.list, skipped ? "skip" : { list: "inbox" });
  const { results, status, loadMore } = usePaginatedQuery(api.notes.page, { list: "inbox" }, { initialNumItems: 2 });
  const each = useQueries(useMemo(() => Object.fromEntries(lists.map((list) => [list, { query: api.notes.list, args: { list } }])), [lists]));
  const shout = useAction(api.notes.shout);
  const add = useMutation(api.notes.add).withOptimisticUpdate((store, args) => {
    const now = store.getQuery(api.notes.list, { list: args.list });
    if (now) store.setQuery(api.notes.list, { list: args.list }, [...now, { _id: "new" as Id<"notes">, _creationTime: 0, at: 0n, ...args }]);
  });

  const send = async (note: NewNote) => {
    try {
      setAdded(await add(note));
    } catch (e) {
      if (!(e instanceof ConvexError)) throw e;
      const { code, max } = e.data as { code: string; max: number };
      say(`${code} ${max === MAX_LENGTH}`);
    }
  };
  return (
    <main>
      <AuthLoading>…</AuthLoading>
      <Authenticated>in</Authenticated>
      <Unauthenticated>
        <i data-testid="out">{String(isAuthenticated || isLoading)}</i>
      </Unauthenticated>
      <p data-testid="inbox">{inbox === undefined ? "loading" : inbox.map(text).join(",")}</p>
      <p data-testid="late">{late === undefined ? "none" : late.length}</p>
      <p data-testid="page">{`${status} ${results.map(text).join(",")}`}</p>
      <p data-testid="each">{lists.map((l) => `${l}:${each[l] instanceof Error ? "error" : (each[l]?.length ?? "…")}`).join(" ")}</p>
      <p data-testid="said">{said}</p>
      <p data-testid="added">{added ? "yes" : "no"}</p>
      <p data-testid="name">{getFunctionName(api.notes.list)}</p>
      <p data-testid="connected">{String(isWebSocketConnected)}</p>
      <button type="button" onClick={() => void send({ list: "inbox", text: "fourth", rank: 4 })}>
        add
      </button>
      <button type="button" onClick={() => void send({ list: "inbox", text: "x".repeat(MAX_LENGTH + 1), rank: 5 })}>
        long
      </button>
      <button type="button" onClick={() => loadMore(2)}>
        more
      </button>
      <button type="button" onClick={() => setSkipped(false)}>
        late
      </button>
      <button type="button" onClick={() => void shout({ text: "hey" }).then(say)}>
        shout
      </button>
      <button type="button" onClick={() => void convex.query(api.notes.list, { list: "empty" }).then((r) => say(`${r.length} found`))}>
        once
      </button>
    </main>
  );
}
