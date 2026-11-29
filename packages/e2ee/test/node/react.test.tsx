// @vitest-environment happy-dom
// `@freecorps/ember-e2ee/react` (PR 5): the usual Ember hooks read and write plaintext under `E2eeProvider`, the
// state hooks follow lock/unlock and the policy, `useE2eeShare` stores a grant through the app's mutation, and with
// `@freecorps/ember-react-query` a lock removes every decoded value from TanStack's cache.
import { QueryClient, QueryClientProvider, useQuery as useTanstackQuery } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { EmberProvider, useMutation, useQuery } from "@freecorps/ember-react";
import { EmberQueryClient, emberQuery } from "@freecorps/ember-react-query";
import { anyApi, type FunctionReference } from "@freecorps/ember-client";
import { afterEach, describe, expect, it } from "vitest";
import { e2eeClient, e2eeMeta } from "../../src/client-plugin.ts";
import * as react from "../../src/react.ts";
import { E2eeProvider, syncE2eeQueryCache, useE2ee, useE2eePolicy, useE2eeShare } from "../../src/react.ts";
import { deriveScopeKeys } from "../../src/keys.ts";
import { api, client, manifest, server, SHARD, world, type Msg } from "../client-world.ts";
import { signer } from "../chains.ts";

afterEach(cleanup);

const shareRef = (anyApi as unknown as { messages: { share: FunctionReference<"mutation", "public", { table: string; docId: string; grant: unknown }, string> } }).messages.share;

function setup() {
  const w = world();
  const s = server();
  const shares: unknown[] = [];
  // The app's share mutation (on the server it calls `E2ee.share(ctx, ...)`).
  s.mutations["messages:share"] = (_db, args, ctx) => (shares.push({ ...args, shard: ctx.shard }), "ok");
  const e2ee = e2eeClient({ manifest });
  w.fill(e2ee.keyring);
  e2ee.unlock({ userId: "ana", org: w.verify() });
  const c = client(s, [e2ee.plugin]);
  return { w, s, e2ee, c, shares };
}

function Inbox() {
  const msgs = useQuery(api.messages.list, { mailboxId: "mbx_1" });
  const send = useMutation(api.messages.send);
  const { locked } = useE2ee();
  const { policy } = useE2eePolicy();
  return (
    <div>
      <p data-testid="state">{`${locked ? "locked" : "unlocked"}:${policy?.enabled ?? "-"}`}</p>
      <p data-testid="list">{(msgs ?? []).map((m) => `${m.subject}${e2eeMeta(m)?.encrypted ? "🔒" : ""}`).join(",")}</p>
      <button onClick={() => void send({ mailboxId: "mbx_1", folder: "inbox", subject: "from react", body: "b" })}>send</button>
    </div>
  );
}

describe("@freecorps/ember-e2ee/react", () => {
  it("exports exactly its public API", () => {
    expect(Object.keys(react).sort()).toEqual(["E2eeProvider", "purgeE2eeQueries", "syncE2eeQueryCache", "useE2ee", "useE2eeMeta", "useE2eePolicy", "useE2eeShare"]);
  });

  it("useQuery/useMutation in plaintext under E2eeProvider; a lock renders the locked fallback", async () => {
    const { s, e2ee, c } = setup();
    render(
      <EmberProvider client={c}>
        <E2eeProvider e2ee={e2ee} locked={<p data-testid="locked">unlock me</p>}>
          <Inbox />
        </E2eeProvider>
      </EmberProvider>,
    );
    expect(screen.getByTestId("state").textContent).toBe("unlocked:true");
    act(() => screen.getByText("send").click());
    await waitFor(() => expect(screen.getByTestId("list").textContent).toBe("from react🔒"));
    expect(s.rows(SHARD, "messages")[0]!.subject).toBeUndefined();
    act(() => e2ee.lock());
    expect(screen.getByTestId("locked").textContent).toBe("unlock me");
    expect(screen.queryByTestId("list")).toBeNull();
    c.close();
  });

  it("useE2eeShare wraps the DEK locally and stores the grant with the app's mutation", async () => {
    const { w, e2ee, c, shares } = setup();
    const id = await c.mutation(api.messages.send, { mailboxId: "mbx_1", folder: "inbox", subject: "to share", body: "b" });
    let share!: ReturnType<typeof useE2eeShare>;
    function Sharer() {
      share = useE2eeShare(shareRef);
      const msgs = useQuery(api.messages.list, { mailboxId: "mbx_1" });
      return <p data-testid="n">{msgs?.length ?? 0}</p>;
    }
    render(
      <EmberProvider client={c}>
        <E2eeProvider e2ee={e2ee}>
          <Sharer />
        </E2eeProvider>
      </EmberProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("n").textContent).toBe("1"));
    const doc = (await c.query(api.messages.list, { mailboxId: "mbx_1" }))[0] as Msg;
    const orgKey = deriveScopeKeys(w.secrets.get("org:acme")!, "x25519", w.ref("org:acme")).scopeKey;
    await act(async () => void (await share(doc, { to: { kind: "scope", scope: "org:acme", epoch: 1, scopeKey: orgKey }, signer: signer(w.ana.master) })));
    expect(shares).toHaveLength(1);
    expect(shares[0]).toMatchObject({ table: "messages", docId: id, shard: SHARD });
    // A document of another shard: the grant is stored there (CodeRabbit), not in the default shard.
    const other = "org:beta";
    const id2 = await c.mutation(api.messages.send, { mailboxId: "mbx_1", folder: "inbox", subject: "elsewhere", body: "b" }, { shard: other });
    const doc2 = (await c.query(api.messages.list, { mailboxId: "mbx_1" }, { shard: other }))[0] as Msg;
    await act(async () => void (await share(doc2, { to: { kind: "scope", scope: "org:acme", epoch: 1, scopeKey: orgKey }, signer: signer(w.ana.master) })));
    expect(shares[1]).toMatchObject({ docId: id2, shard: other });
    c.close();
  });

  it("hooks outside an E2eeProvider fail with an E2EE error (N6)", () => {
    function Bare() {
      useE2ee();
      return null;
    }
    const err = (() => {
      const orig = console.error;
      console.error = () => {};
      try {
        render(<Bare />);
      } catch (e) {
        return e;
      } finally {
        console.error = orig;
      }
      return undefined;
    })();
    expect(err).toMatchObject({ code: "E2eeInvalidInput", data: { what: "context", reason: "type" } });
  });

  it("a queryClient registered after a lock (no provider mounted then) is purged at once (CodeRabbit)", async () => {
    const { e2ee, c } = setup();
    const removed: unknown[] = [];
    const qc = { removeQueries: (f: unknown) => void removed.push(f) };
    e2ee.lock();
    const off = syncE2eeQueryCache(e2ee, qc);
    expect(removed).toHaveLength(1);
    off();
    c.close();
  });

  it("N4: an unlock with another identity purges TanStack too (no lock in between)", async () => {
    const { e2ee, c, w } = setup();
    const removed: unknown[] = [];
    const off = syncE2eeQueryCache(e2ee, { removeQueries: (f: unknown) => void removed.push(f) });
    e2ee.unlock({ userId: "bob", org: w.verify() });
    expect(removed).toHaveLength(1);
    off();
    c.close();
  });

  it("with @freecorps/ember-react-query: decoded values in TanStack's cache are removed on lock", async () => {
    const { e2ee, c } = setup();
    await c.mutation(api.messages.send, { mailboxId: "mbx_1", folder: "inbox", subject: "cached", body: "b" });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    new EmberQueryClient(c).connect(queryClient);
    function List() {
      const { data } = useTanstackQuery(emberQuery(api.messages.list, { mailboxId: "mbx_1" }));
      return <p data-testid="tq">{(data ?? []).map((m) => m.subject).join(",")}</p>;
    }
    render(
      <QueryClientProvider client={queryClient}>
        <E2eeProvider e2ee={e2ee} queryClient={queryClient}>
          <List />
        </E2eeProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("tq").textContent).toBe("cached"));
    const plaintextInCache = () => JSON.stringify(queryClient.getQueryCache().getAll().map((q) => q.state.data ?? null)).includes("cached");
    expect(plaintextInCache()).toBe(true);
    act(() => e2ee.lock());
    expect(plaintextInCache()).toBe(false);
    c.close();
  });
});
