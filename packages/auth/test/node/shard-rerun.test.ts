/**
 * #217 c3b, the re-run wrapper (docs/design/auth-sharding.md §4.2, §18 row c3b) on two Auth shards, through Better
 * Auth's own transactions:
 *
 * - one test per Better Auth catch site (RB5): sign-up's `createUser` catch (`sign-up.mjs:226-237`, a need its app hook
 *   turned into a plain error, answered 422 inside the run) and the delete hooks' snapshot (`with-hooks.mjs:207-216`,
 *   `try { findMany } catch {}`): a need recorded, the exception swallowed, nothing committed, then the re-run commits;
 * - a new social OAuth user commits in one run (its lookups' misses reserved before the transaction opens);
 * - K needs complete in K + 1 runs; a ninth distinct need is `AUTH_BUSY`, logged, nothing committed;
 * - ids pinned per (request, transaction index, model, ordinal) (RB3-11): equal across the runs of a transaction,
 *   distinct between transactions (a seeded `unpinned` bug is caught);
 * - RC17: a send callback runs once, from the committing run, never from a run rolled back (for a re-run or for good);
 * - D-77's write-first need: a re-run whose write differs is refused, its first write logged `AuthWriteFirstKept` and
 *   left on its shard (a seeded `any-write` bug that answers it anyway is caught); a committed transaction that never
 *   reached its write again logs the same;
 * - §4.2's assertion: no Auth RPC starts inside a transaction (the directory's and the router's own calls refused);
 * - a `refAdd` need without c5a's registration is refused, naming c5a; `/update-user`'s username is reserved from the
 *   body.
 *
 * `shard-rerun-sites.test.ts` re-runs every audited transaction; `send-sites.test.ts` pins the send call sites.
 */
import { getCurrentAdapter, runWithTransaction } from "@better-auth/core/context";
import { getWithHooks } from "better-auth/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { shardOf, taggedRandom } from "../../src/routing.ts";
import { bodyKeys } from "../../src/shards/reservations.ts";
import { GOOGLE_APIS, google, interceptFetch } from "../plugins/fakes.ts";
import { cluster, pluginsConfig, ORIGIN, type Cluster, type RouterOptions } from "./directory-harness.ts";

const PASSWORD = "password-1234";
const GOOGLE_CLIENT_ID = "ember-rerun-unit.apps.googleusercontent.com";
const X = 0;
const H = 1;

/** An id whose tag places it on shard `s` of 2 (no row: a read of it is still a read on that shard). */
function idOn(s: number, i = 0): string {
  for (let v = i; ; v++) {
    const id = taggedRandom(v);
    if (shardOf(id, 2) === s) return id;
  }
}
/** The first `<prefix>-<i>@rerun.test` that `ok` accepts (drawn deterministically: the cluster's place key is fixed). */
async function emailWhere(c: Cluster, prefix: string, ok: (e: string) => Promise<boolean>): Promise<string> {
  for (let i = 0; i < 256; i++) {
    const e = `${prefix}-${i}@rerun.test`;
    if (await ok(e)) return e;
  }
  throw new Error(`shard-rerun: no ${prefix} email among 256 (check KEY and N)`);
}
const users = (c: Cluster, s: number, email: string) => c.shards[s]!.store.peek(`SELECT "id" FROM "user" WHERE "email" = ?`, email) as Array<{ id: string }>;
const remoteOps = (c: Cluster, from = 0) => c.log.slice(from).filter((l) => l.op === "remote");

/** Two shards, every transaction counted (`countRuns`), or re-run once (`forceRerun`). */
const two = (extra: Parameters<typeof pluginsConfig>[0] = {}, router: RouterOptions = {}) =>
  cluster(2, { config: pluginsConfig(extra), withReferences: false, router: { countRuns: true, refAdd: async () => undefined, ...router } });

describe("the re-run (#217 c3b, §4.2)", () => {
  let errors: { mock: { calls: unknown[][] }; mockRestore(): void };
  beforeAll(() => {
    interceptFetch(GOOGLE_APIS, (r) => google.handle(r));
    errors = vi.spyOn(console, "error");
  });
  afterAll(() => errors.mockRestore());
  const logged = (code: string) => errors.mock.calls.map((a: unknown[]) => String(a[0])).filter((m: string) => m.includes(code));

  it("catch site, sign-up's createUser: a need the app's hook turned into a plain error (Better Auth's 422 inside the run) commits nothing; the re-run commits", async () => {
    const remote = idOn(H);
    const seen: string[] = [];
    const c = await two({
      databaseHooks: {
        user: {
          create: {
            before: async (_user, ctx) => {
              try {
                await (await getCurrentAdapter(ctx!.context.adapter)).findOne({ model: "user", where: [{ field: "id", value: remote }] });
              } catch {
                // The app's own catch: Better Auth's `createUser` catch sees a non-APIError and answers 422.
                seen.push("swallowed");
                throw new Error("the app's lookup failed");
              }
              seen.push("read");
            },
          },
        },
      },
    });
    const email = await emailWhere(c, "catch-signup", async (e) => (await c.dirOf("email", e)) === X);
    const out = await c.call(X, "signUpEmail", { body: { email, password: PASSWORD, name: "Catch" } });
    expect(out.user.email).toBe(email);
    expect(seen).toEqual(["swallowed", "read"]);
    expect(c.transactions.map((t) => t.runs)).toEqual([2]);
    expect(users(c, X, email)).toHaveLength(1);
    expect(c.shards[X]!.store.peek(`SELECT 1 FROM "account" WHERE "providerId" = 'credential'`)).toHaveLength(1);
    expect(c.inTx).toEqual([]);
  });

  it("catch site, the delete hooks' snapshot (with-hooks.mjs:207-216): its swallowed need skipped the delete.before hook in a run that rolled back; the re-run runs the hook with the row and commits", async () => {
    const c = await two();
    const owner = await c.call(H, "signUpEmail", { body: { email: "snapshot-owner@rerun.test", password: PASSWORD, name: "Owner" } });
    const ctx = await c.shards[X]!.auth.$context;
    const snapshots: unknown[] = [];
    const { consumeOneWithHooks } = getWithHooks(ctx.adapter, {
      options: ctx.options,
      hooks: [{ source: "app", hooks: { user: { delete: { before: async (row: unknown) => void snapshots.push(row) } } } }],
    });
    const consumed: number[] = [];
    let runs = 0;
    // Better Auth's own transaction (its ALS adapter: what `getCurrentAdapter` answers inside it).
    const out = await c.shards[X]!.router!.inRequest(() =>
      runWithTransaction(ctx.adapter, async () => {
        runs++;
        // A local write in the run, then the snapshot of a user on H (a read on another shard: a need).
        await (await getCurrentAdapter(ctx.adapter)).create({ model: "verification", data: { identifier: "snap", value: "v", expiresAt: new Date(Date.now() + 60_000) } });
        return consumeOneWithHooks("user", [{ field: "id", value: owner.user.id }], async () => {
          consumed.push(runs);
          return { id: owner.user.id };
        });
      }),
    );
    expect(out).toMatchObject({ failure: null, value: { id: owner.user.id } });
    // Run 1: the read's signal swallowed, no hook, the consume ran, then the run rolled back. Run 2: the kept row.
    expect(runs).toBe(2);
    expect(consumed).toEqual([1, 2]);
    expect(snapshots).toEqual([expect.objectContaining({ id: owner.user.id, email: "snapshot-owner@rerun.test" })]);
    expect(c.shards[X]!.store.peek(`SELECT 1 FROM "verification" WHERE "identifier" = 'snap'`)).toHaveLength(1);
  });

  it("a new social OAuth user (an ID token, its email and account keys directory-held on the other shard) commits in one run", async () => {
    const c = await two({ socialProviders: { google: { clientId: GOOGLE_CLIENT_ID, clientSecret: "google-secret" } } });
    const email = await emailWhere(c, "social-one", async (e) => (await c.dirOf("email", e)) === H);
    let sub = "";
    for (let i = 0; i < 256 && !sub; i++) if ((await c.dirOf("account", `google\u001fg-one-${i}`)) === H) sub = `g-one-${i}`;
    expect(sub).not.toBe("");
    const idToken = await google.idToken({ aud: GOOGLE_CLIENT_ID, sub, email, name: "Social" });
    const res = await c.handle(X, new Request(`${ORIGIN}/api/auth/sign-in/social`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ provider: "google", idToken: { token: idToken } }) }));
    expect(res.status, await res.text()).toBe(200);
    expect(c.transactions.map((t) => t.runs)).toEqual([1]);
    expect(users(c, X, email)).toHaveLength(1);
    expect(c.shards[X]!.store.peek(`SELECT "accountId" FROM "account" WHERE "providerId" = 'google'`)).toEqual([{ accountId: sub }]);
    c.invariants();
  });

  /** A sign-up whose app hook reads `k` distinct rows of shard H inside the transaction: K = k needs. */
  async function signUpReading(k: number) {
    const ids = Array.from({ length: k }, (_, i) => idOn(H, i * 7));
    const c = await two({
      databaseHooks: {
        user: {
          create: {
            before: async (_user, ctx) => {
              const a = await getCurrentAdapter(ctx!.context.adapter);
              for (const id of ids) await a.findOne({ model: "user", where: [{ field: "id", value: id }] });
            },
          },
        },
      },
    });
    const email = await emailWhere(c, `k${k}`, async (e) => (await c.dirOf("email", e)) === X);
    return { c, email, go: () => c.call(X, "signUpEmail", { body: { email, password: PASSWORD, name: "K" } }) };
  }

  it("K needs complete in K + 1 runs (K = 3, and K = 8, the ceiling)", async () => {
    for (const k of [3, 8]) {
      const { c, email, go } = await signUpReading(k);
      await go();
      expect(c.transactions.map((t) => t.runs)).toEqual([k + 1]);
      expect(users(c, X, email)).toHaveLength(1);
    }
  });

  it("a ninth distinct need stops the re-run: AUTH_BUSY, logged with its flow, nothing committed", async () => {
    const { c, email, go } = await signUpReading(9);
    const before = logged("AUTH_BUSY").length;
    await expect(go()).rejects.toMatchObject({ body: { code: "AUTH_BUSY" } });
    expect(c.transactions.map((t) => t.runs)).toEqual([9]);
    expect(logged("AUTH_BUSY").slice(before)).toEqual([expect.stringContaining("more than 8 distinct needs")]);
    expect(users(c, X, email)).toEqual([]);
  });

  it("without a pre-reservation, sign-up's own needs (the email's lookup, then its reservation) complete in 3 runs", async () => {
    const c = await two();
    const email = await emailWhere(c, "no-pre", async (e) => (await c.dirOf("email", e)) === H);
    const signUp = c.shards[X]!.api.signUpEmail!;
    // Not through `call` (it reserves the body's email first): the endpoint as is, in a request scope of its own.
    await c.inRequest(X, [], () => signUp({ body: { email, password: PASSWORD, name: "No pre" } }));
    expect(c.transactions.map((t) => t.runs)).toEqual([3]);
    expect(users(c, X, email)).toHaveLength(1);
    expect(c.inTx).toEqual([]);
    c.invariants();
  });

  /** One request on X with two transactions, each re-run once (`forceRerun`), each creating two verification rows. */
  async function twoTransactions(seeded?: RouterOptions["seeded"]) {
    const c = await two({}, { forceRerun: true, ...(seeded ? { seeded } : {}) });
    const ctx = await c.shards[X]!.auth.$context;
    const ids: string[][][] = [[], []];
    await c.shards[X]!.router!.inRequest(async () => {
      for (const t of [0, 1]) {
        await ctx.adapter.transaction(async (tx) => {
          const run: string[] = [];
          ids[t]!.push(run);
          for (const i of [0, 1]) run.push(((await tx.create({ model: "verification", data: { identifier: `pin-${t}-${i}`, value: "v", expiresAt: new Date(Date.now() + 60_000) } })) as { id: string }).id);
        });
      }
    });
    return { c, ids };
  }

  it("ids are pinned per (request, transaction index, model, ordinal): equal across a transaction's runs, distinct between its transactions (RB3-11)", async () => {
    const { c, ids } = await twoTransactions();
    expect(c.transactions.map((t) => t.runs)).toEqual([2, 2]);
    const [[a1, a2], [b1, b2]] = ids as [[string[], string[]], [string[], string[]]];
    expect(a2).toEqual(a1);
    expect(b2).toEqual(b1);
    expect(new Set([...a1, ...b1]).size).toBe(4);
    expect(c.shards[X]!.store.peek(`SELECT "id" FROM "verification" WHERE "identifier" LIKE 'pin-%' ORDER BY "identifier"`)).toEqual([...a1, ...b1].map((id) => ({ id })));
  });

  it("seeded bug (unpinned: every run draws its ids afresh): a re-run's ids differ from its first run's, caught", async () => {
    const { ids } = await twoTransactions("unpinned");
    expect(ids[0]![1]).not.toEqual(ids[0]![0]);
  });

  it("a real flow's ids: sign-up re-run once creates its user, account, session and session token under the first run's ids", async () => {
    const c = await two({}, { forceRerun: true });
    const router = c.shards[X]!.router!;
    const pinned: Record<string, string[]> = {};
    const real = router.pin.bind(router);
    vi.spyOn(router, "pin").mockImplementation((model, v, draw) => {
      const id = real(model, v, draw);
      (pinned[model] ??= []).push(id);
      return id;
    });
    const out = await c.call(X, "signUpEmail", { body: { email: "pinned-flow@rerun.test", password: PASSWORD, name: "Pinned" } });
    expect(c.transactions.map((t) => t.runs)).toEqual([2]);
    // Each id drawn twice (once per run), the same both times, and the committed rows carry it.
    for (const model of ["user", "account", "session", "session.token"]) expect(pinned[model], model).toEqual([pinned[model]![0], pinned[model]![0]]);
    expect(out.user.id).toBe(pinned.user![0]);
    expect(out.token).toBe(pinned["session.token"]![0]);
    expect(c.shards[X]!.store.peek(`SELECT "id" FROM "session"`)).toEqual([{ id: pinned.session![0] }]);
    expect(c.shards[X]!.store.peek(`SELECT "id" FROM "account"`)).toEqual([{ id: pinned.account![0] }]);
  });

  /** A transaction on X that calls the app's verification send once per run (`fail`: its last run throws). */
  async function sendIn(o: { fail?: boolean; router?: RouterOptions } = {}) {
    const sent: number[] = [];
    let runs = 0;
    const c = await two({ emailVerification: { sendVerificationEmail: async () => void sent.push(runs) } }, { forceRerun: true, ...o.router });
    const ctx = await c.shards[X]!.auth.$context;
    const send = ctx.options.emailVerification!.sendVerificationEmail!;
    const out = await c.shards[X]!.router!.inRequest(() =>
      ctx.adapter.transaction(async (tx) => {
        runs++;
        await tx.create({ model: "verification", data: { identifier: "send", value: "v", expiresAt: new Date(Date.now() + 60_000) } });
        await send({ user: { id: idOn(X), email: "send@rerun.test" } as never, url: `${ORIGIN}/verify`, token: "t" });
        if (o.fail && runs === 2) throw new Error("the endpoint failed after its send");
      }),
    );
    return { c, out, sent, runs: () => runs };
  }

  it("RC17: a send callback inside a re-run transaction runs once, after the run that commits; none from a run rolled back", async () => {
    const ok = await sendIn();
    expect(ok.out.failure).toBeNull();
    expect(ok.runs()).toBe(2);
    expect(ok.sent).toEqual([2]);
    // Rolled back for good in its last run: nothing sent at all.
    const failed = await sendIn({ fail: true });
    expect(failed.runs()).toBe(2);
    expect("error" in failed.out && (failed.out.error as Error).message).toBe("the endpoint failed after its send");
    expect(failed.sent).toEqual([]);
    expect(failed.c.shards[X]!.store.peek(`SELECT 1 FROM "verification" WHERE "identifier" = 'send'`)).toEqual([]);
  });

  it("seeded bug (eager-sends): the callback runs in every run, the rolled-back one included, caught", async () => {
    const eager = await sendIn({ router: { seeded: "eager-sends" } });
    expect(eager.sent).toEqual([1, 2]);
  });

  /** D-77's write-first site: an account link to a user homed on H, inside a transaction on X; `write(run)` decides it. */
  async function writeFirst(write: (run: number) => Record<string, unknown> | null, seeded?: RouterOptions["seeded"]) {
    const c = await two({}, seeded ? { seeded } : {});
    const h = await c.call(H, "signUpEmail", { body: { email: "wf-home@rerun.test", password: PASSWORD, name: "Home" } });
    const ctx = await c.shards[X]!.auth.$context;
    let runs = 0;
    const at = c.log.length;
    const out = await c.shards[X]!.router!.inRequest(
      () =>
        ctx.adapter.transaction(async (tx) => {
          runs++;
          await tx.create({ model: "verification", data: { identifier: "wf", value: "v", expiresAt: new Date(Date.now() + 60_000) } });
          const data = write(runs);
          return data ? tx.create({ model: "account", data: { userId: h.user.id, providerId: "github", createdAt: new Date(), updatedAt: new Date(), ...data } }) : null;
        }),
      { flow: "POST /test/write-first" },
    );
    const accounts = c.shards[H]!.store.peek(`SELECT "accountId", "scope" FROM "account" WHERE "providerId" = 'github'`);
    const local = c.shards[X]!.store.peek(`SELECT 1 FROM "verification" WHERE "identifier" = 'wf'`).length;
    return { c, out, runs, accounts, local, creates: remoteOps(c, at).filter((l) => (l.arg as { op: string }).op === "create").length };
  }

  it("D-77: a re-run whose write-first write differs is refused, and the first write, left on H, is logged AuthWriteFirstKept", async () => {
    const before = logged("AuthWriteFirstKept").length;
    const r = await writeFirst((run) => ({ accountId: "gh-wf", scope: run === 1 ? "read" : "read write" }));
    expect(r.out.failure).toMatchObject({ name: "AuthNotRoutable", message: expect.stringContaining("the re-run wrote a different account on Auth shard 1 at its write-first site") });
    expect(r.runs).toBe(2);
    expect(r.creates).toBe(1);
    // Operator notes: the account written first stays on H; the transaction on X rolled back.
    expect(r.accounts).toEqual([{ accountId: "gh-wf", scope: "read" }]);
    expect(r.local).toBe(0);
    expect(logged("AuthWriteFirstKept").slice(before)).toEqual([expect.stringMatching(/the account written first on Auth shard 1 for POST \/test\/write-first on shard 0 stays committed: its transaction failed/)]);
  });

  it("seeded bug (any-write: the kept answer returned for a different write): the mismatched re-run commits on the first write's answer, caught", async () => {
    const r = await writeFirst((run) => ({ accountId: "gh-wf", scope: run === 1 ? "read" : "read write" }), "any-write");
    expect(r.out.failure).toBeNull();
    // What the match check prevents: X committed believing the account has the second run's scope; H has the first's.
    expect((r.out as unknown as { value: { scope: string } }).value.scope).toBe("read");
    expect(r.accounts).toEqual([{ accountId: "gh-wf", scope: "read" }]);
    expect(r.local).toBe(1);
  });

  it("D-77: a transaction that commits without reaching its write-first site again logs the write it left on H", async () => {
    const before = logged("AuthWriteFirstKept").length;
    const r = await writeFirst((run) => (run === 1 ? { accountId: "gh-gone" } : null));
    expect(r.out.failure).toBeNull();
    expect(r.runs).toBe(2);
    expect(r.accounts).toEqual([{ accountId: "gh-gone", scope: null }]);
    expect(logged("AuthWriteFirstKept").slice(before)).toEqual([expect.stringContaining("the transaction committed without reaching its write-first site again")]);
  });

  it("§4.2: no Auth RPC starts inside a transaction (the directory's reserve and the router's remote read refused before they are sent)", async () => {
    const c = await two();
    const ctx = await c.shards[X]!.auth.$context;
    const email = await emailWhere(c, "no-rpc", async (e) => (await c.dirOf("email", e)) === H);
    const at = c.log.length;
    const viaDirectory = await c.shards[X]!.router!.inRequest(() => ctx.adapter.transaction(() => c.shards[X]!.dir.withKeys([{ kind: "email", key: email, owner: null }], async () => "reserved")));
    expect("error" in viaDirectory && viaDirectory.error).toMatchObject({ name: "AuthNotRoutable", message: expect.stringContaining("a reserve of a email to Auth shard 1 started inside a transaction on Auth shard 0") });
    const viaRouter = await c.shards[X]!.router!.inRequest(() => ctx.adapter.transaction(async () => c.shards[X]!.router!.assertNoTx("a test's call")));
    expect(viaRouter.failure).toMatchObject({ name: "AuthNotRoutable", message: expect.stringContaining("a test's call started inside a transaction on Auth shard 0") });
    // The base adapter (not the transaction's) read inside Better Auth's transaction: its remote read is refused too.
    const viaBase = await c.shards[X]!.router!.inRequest(() => runWithTransaction(ctx.adapter, () => ctx.adapter.findOne({ model: "user", where: [{ field: "id", value: idOn(H) }] })));
    expect(viaBase.failure).toMatchObject({ name: "AuthNotRoutable", message: expect.stringContaining("a remote findOne of user to Auth shard 1 started inside a transaction on Auth shard 0") });
    expect(c.log.slice(at)).toEqual([]);
    expect(c.inTx).toEqual([]);
  });

  it("a refAdd need without c5a's registration is refused, naming c5a; nothing commits", async () => {
    const c = await cluster(2, { config: pluginsConfig(), withReferences: false, router: {} });
    const ctx = await c.shards[X]!.auth.$context;
    const out = await c.shards[X]!.router!.inRequest(() =>
      ctx.adapter.transaction(async (tx) => {
        await tx.create({ model: "verification", data: { identifier: "ref", value: "v", expiresAt: new Date(Date.now() + 60_000) } });
        await c.shards[X]!.router!.refAdd(idOn(H));
      }),
    );
    expect(out.failure).toMatchObject({ name: "AuthNotRoutable", message: expect.stringContaining("which this shard cannot make yet (#217 c5a)") });
    expect(c.shards[X]!.store.peek(`SELECT 1 FROM "verification" WHERE "identifier" = 'ref'`)).toEqual([]);
  });

  it("/update-user's username is reserved from the body, as sign-up's", () => {
    expect(bodyKeys("/update-user", { username: "New_Name" })).toEqual([{ kind: "username", key: "new_name" }]);
    expect(bodyKeys("/update-user", { name: "no key" })).toEqual([]);
  });
});
