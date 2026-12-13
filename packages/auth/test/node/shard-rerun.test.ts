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
 * - a `refAdd` need (#217 c5a1) is registered between the runs and the re-run commits; `/update-user`'s username is
 *   reserved from the body.
 *
 * `shard-rerun-sites.test.ts` re-runs every audited transaction; `send-sites.test.ts` pins the send call sites.
 */
import { getCurrentAdapter, runWithTransaction } from "@better-auth/core/context";
import { getWithHooks } from "better-auth/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bucketOfTag, shardOf, taggedRandom } from "../../src/routing.ts";
import { authBusy, bodyKeys } from "../../src/shards/reservations.ts";
import { GOOGLE_APIS, google, interceptFetch } from "../plugins/fakes.ts";
import { cluster, pluginsConfig, ORIGIN, type Cluster, type RouterOptions } from "./directory-harness.ts";

const PASSWORD = "password-1234";
const GOOGLE_CLIENT_ID = "ember-rerun-unit.apps.googleusercontent.com";
const X = 0;
const H = 1;

/** An id whose tag places it on shard `s` of 2 (no row: a read of it is still a read on that shard). */
function idOn(s: number, i = 0): string {
  // A tag's shard is its bucket mod N: two consecutive buckets always cover both shards; the bound turns a change in
  // `routing.ts` into a failure instead of a hang.
  for (let v = i; v < i + 64; v++) {
    const id = taggedRandom(v);
    if (shardOf(id, 2) === s) return id;
  }
  throw new Error(`shard-rerun: no id on shard ${s} among buckets ${i} to ${i + 63}`);
}
/** The first `<prefix>-<i>@rerun.test` that `ok` accepts (deterministic: every cluster imports the harness's fixed `KEY`). */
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

  it("an invitation's redrawn id is pinned by its own ordinal: a run that draws other models' ids first does not move it (review on #376)", async () => {
    const c = await two({}, { forceRerun: true });
    const ctx = await c.shards[X]!.auth.$context;
    const org = idOn(X);
    // A real inviter homed on X (c5a1: an invitation naming a user that does not exist is refused, §6.2).
    const inviter = (await c.call(X, "signUpEmail", { body: { email: "inviter@rerun.test", password: PASSWORD, name: "Inviter" } })).user.id;
    expect(shardOf(inviter, 2)).toBe(X);
    const ids: string[] = [];
    let runs = 0;
    const out = await c.shards[X]!.router!.inRequest(() =>
      ctx.adapter.transaction(async (tx) => {
        runs++;
        // Only the first run draws a verification id before the invitation: ordinals are per model.
        if (runs === 1) await tx.create({ model: "verification", data: { identifier: "inv-first", value: "v", expiresAt: new Date(Date.now() + 60_000) } });
        // An invitation created with an id of its own outside its organization's bucket is redrawn (`withId`).
        const inv = (await tx.create({
          model: "invitation",
          data: { id: "legacy-invitation-id", organizationId: org, email: "invitee@rerun.test", role: "member", status: "pending", expiresAt: new Date(Date.now() + 60_000), inviterId: inviter, createdAt: new Date() },
          forceAllowId: true,
        })) as { id: string };
        ids.push(inv.id);
      }),
    );
    expect(out.failure).toBeNull();
    expect(runs).toBe(2);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[0]).not.toBe("legacy-invitation-id");
    expect(shardOf(ids[0], 2)).toBe(X);
    expect(c.shards[X]!.store.peek(`SELECT "id" FROM "invitation"`)).toEqual([{ id: ids[0] }]);
    expect(c.shards[X]!.store.peek(`SELECT 1 FROM "verification" WHERE "identifier" = 'inv-first'`)).toEqual([]);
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

  type Homed = { other: string; ids: readonly [string, string] };
  /** D-77's write-first site: an account link to a user homed on H, inside a transaction on X; `write(run)` decides it. */
  async function writeFirst(write: (run: number, homed: Homed) => Record<string, unknown> | null, seeded?: RouterOptions["seeded"], ready?: (c: Cluster) => void) {
    const c = await two({}, seeded ? { seeded } : {});
    const h = await c.call(H, "signUpEmail", { body: { email: "wf-home@rerun.test", password: PASSWORD, name: "Home" } });
    // A second user homed on H, for a re-run that links another user (review A7 on #376).
    const other = (await c.call(H, "signUpEmail", { body: { email: "wf-other@rerun.test", password: PASSWORD, name: "Other" } })).user.id as string;
    // Two ids in the user's bucket, for a re-run whose pinned id differs (an id outside it is refused before the site).
    const ids = [taggedRandom(bucketOfTag(h.user.id)!), taggedRandom(bucketOfTag(h.user.id)!)] as const;
    ready?.(c);
    const ctx = await c.shards[X]!.auth.$context;
    let runs = 0;
    const at = c.log.length;
    const out = await c.shards[X]!.router!.inRequest(
      () =>
        ctx.adapter.transaction(async (tx) => {
          runs++;
          await tx.create({ model: "verification", data: { identifier: "wf", value: "v", expiresAt: new Date(Date.now() + 60_000) } });
          const data = write(runs, { other, ids });
          return data ? tx.create({ model: "account", data: { userId: h.user.id, providerId: "github", createdAt: new Date(), updatedAt: new Date(), ...data }, ...(data.id ? { forceAllowId: true } : {}) }) : null;
        }),
      { flow: "POST /test/write-first" },
    );
    const accounts = c.shards[H]!.store.peek(`SELECT "accountId", "scope" FROM "account" WHERE "providerId" = 'github'`);
    const owners = c.shards[H]!.store.peek(`SELECT "id", "userId" FROM "account" WHERE "providerId" = 'github'`) as Array<{ id: string; userId: string }>;
    const local = c.shards[X]!.store.peek(`SELECT 1 FROM "verification" WHERE "identifier" = 'wf'`).length;
    return { c, h, other, ids, out, runs, accounts, owners, local, creates: remoteOps(c, at).filter((l) => (l.arg as { op: string }).op === "create").length };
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

  for (const [what, vary] of [
    ["its user (another user homed on H)", (run: number, homed: Homed) => ({ accountId: "gh-wf", ...(run === 1 ? {} : { userId: homed.other }) })],
    ["its pinned id (an id drawn again in the same bucket)", (run: number, homed: Homed) => ({ accountId: "gh-wf", id: homed.ids[run === 1 ? 0 : 1] })],
  ] as const) {
    it(`D-77: a re-run whose write-first write differs in ${what} is refused, the kept answer never returned (review A7 on #376)`, async () => {
      const before = logged("AuthWriteFirstKept").length;
      const r = await writeFirst(vary);
      expect(r.out.failure).toMatchObject({ name: "AuthNotRoutable", message: expect.stringContaining("the re-run wrote a different account on Auth shard 1 at its write-first site") });
      expect("value" in r.out).toBe(false);
      expect(r.runs).toBe(2);
      expect(r.creates).toBe(1);
      // The first run's write alone, on H: its user and id; nothing committed on X.
      expect(r.owners).toEqual([{ id: what.startsWith("its pinned") ? r.ids[0] : expect.any(String), userId: r.h.user.id }]);
      expect(r.local).toBe(0);
      expect(logged("AuthWriteFirstKept").slice(before)).toEqual([expect.stringContaining("stays committed: its transaction failed")]);
    });
  }

  it("D-77: a write-first call whose answer is lost fails the request, and its write, possibly committed on H, is logged AuthWriteFirstKept with its id (review A5 on #376)", async () => {
    const before = logged("AuthWriteFirstKept").length;
    const lose = (c: Cluster) => {
      c.fault = (call) => (call.op === "remote" && (call.arg as { op: string; args: { model: string } }).op === "create" && (call.arg as { args: { model: string } }).args.model === "account" ? "lose-answer" : undefined);
    };
    const r = await writeFirst(() => ({ accountId: "gh-lost" }), undefined, lose);
    expect(r.out.failure).toMatchObject({ name: "AuthRemoteUnavailable" });
    expect(r.runs).toBe(1);
    // H ran the create and committed it; only its answer was lost. Nothing committed on X.
    expect(r.owners).toEqual([{ id: expect.any(String), userId: r.h.user.id }]);
    expect(r.local).toBe(0);
    expect(logged("AuthWriteFirstKept").slice(before)).toEqual([`ember: auth AuthWriteFirstKept: the account ${r.owners[0]!.id} written first on Auth shard 1 for POST /test/write-first on shard 0 is possibly committed: its answer was lost (AuthRemoteUnavailable: create account on Auth shard 1: the answer was lost)`]);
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

  it("read-your-writes in a run: a read, and a later deferred update's answer, after a deferred update of the same row on another shard see it, as at N = 1 (review A4 on #376)", async () => {
    const outs: unknown[] = [];
    for (const n of [1, 2]) {
      const c = n === 1 ? await cluster(1, { config: pluginsConfig() }) : await two();
      const home = n - 1;
      const { user } = await c.call(home, "signUpEmail", { body: { email: `a4-${n}@rerun.test`, password: PASSWORD, name: "Before" } });
      const ctx = await c.shards[X]!.auth.$context;
      const body = () =>
        runWithTransaction(ctx.adapter, async () => {
          const u1 = (await ctx.internalAdapter.updateUser(user.id, { name: "After" })) as { name: string } | null;
          const u2 = (await ctx.internalAdapter.updateUser(user.id, { image: "https://img.test/a.png" })) as { name: string; image: string | null } | null;
          const read = (await ctx.internalAdapter.findUserById(user.id)) as { name: string; image: string | null } | null;
          return { u1: u1?.name, u2: u2 && { name: u2.name, image: u2.image }, read: read && { name: read.name, image: read.image } };
        });
      if (n === 1) outs.push(await body());
      else {
        const o = await c.shards[X]!.router!.inRequest(body);
        expect(o.failure).toBeNull();
        outs.push((o as { value: unknown }).value);
        // The updates reached H after the commit.
        expect(c.shards[home]!.store.peek(`SELECT "name", "image" FROM "user" WHERE "id" = ?`, user.id)).toEqual([{ name: "After", image: "https://img.test/a.png" }]);
      }
    }
    const want = { u1: "After", u2: { name: "After", image: "https://img.test/a.png" }, read: { name: "After", image: "https://img.test/a.png" } };
    expect(outs).toEqual([want, want]);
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

  it("a refAdd need inside a transaction (§6.2, #217 c5a1): recorded, rolled back, registered with the user's home between the runs, committed on the re-run", async () => {
    const c = await cluster(2, { config: pluginsConfig(), withReferences: false, router: { countRuns: true } });
    const u = (await c.call(H, "signUpEmail", { body: { email: "ref-need@rerun.test", password: PASSWORD, name: "Ref" } })).user.id;
    expect(shardOf(u, 2)).toBe(H);
    const ctx = await c.shards[X]!.auth.$context;
    const at = c.transactions.length;
    const out = await c.shards[X]!.router!.inRequest(() =>
      ctx.adapter.transaction(async (tx) => {
        await tx.create({ model: "verification", data: { identifier: "ref", value: "v", expiresAt: new Date(Date.now() + 60_000) } });
        await c.shards[X]!.router!.refAdd(u);
      }),
    );
    expect(out.failure).toBeNull();
    expect(c.transactions.slice(at).map((t) => t.runs)).toEqual([2]);
    expect(c.shards[X]!.store.peek(`SELECT 1 FROM "verification" WHERE "identifier" = 'ref'`)).toHaveLength(1);
    expect(c.shards[X]!.store.peek(`SELECT "home" FROM "_ember_auth_ref_pending" WHERE "userId" = ?`, u)).toEqual([{ home: H }]);
    expect(c.shards[H]!.store.peek(`SELECT "shard", "live" FROM "_ember_auth_refs" WHERE "userId" = ?`, u)).toEqual([{ shard: X, live: 1 }]);
    expect(c.inTx).toEqual([]);
  });

  /**
   * #407's one exception to "every AUTH_BUSY is the request's" (re-check B m-2): one built in a transaction run is that
   * run's. A library swallows it (`authBusy`, the builder every site uses); the run also reads a user on H (a need) in
   * `needs` runs, then answers. Re-run for a need, the AUTH_BUSY is dropped with the run; ended without one, recorded.
   */
  const swallowedInRun = async (needs: number) => {
    const c = await two();
    const ctx = await c.shards[X]!.auth.$context;
    const id = `busy-${needs}`;
    let runs = 0;
    const out = await c.shards[X]!.router!.inRequest(() =>
      runWithTransaction(ctx.adapter, async () => {
        const a = await getCurrentAdapter(ctx.adapter);
        await a.create({ model: "verification", data: { identifier: id, value: "v", expiresAt: new Date(Date.now() + 60_000) } });
        if (++runs === 1)
          try {
            throw authBusy("test: a library's AUTH_BUSY, swallowed in the run");
          } catch {}
        if (runs <= needs) await a.findOne({ model: "user", where: [{ field: "id", value: idOn(H) }] }).catch(() => null);
        return runs;
      }),
    );
    const failure = out.failure as { statusCode?: number; body?: { code?: string } } | null;
    return { runs, value: "value" in out ? out.value : null, failure: failure && [failure.statusCode, failure.body?.code], committed: c.shards[X]!.store.peek(`SELECT 1 FROM "verification" WHERE "identifier" = ?`, id).length };
  };

  it("#407: an AUTH_BUSY swallowed in a run re-run for a need is dropped with that run: the re-run commits, the request succeeds", async () => {
    expect(await swallowedInRun(1)).toEqual({ runs: 2, value: 2, failure: null, committed: 1 });
  });

  it("#407: an AUTH_BUSY swallowed in a run that ends without a need is the request's: 503 AUTH_BUSY, nothing committed", async () => {
    expect(await swallowedInRun(0)).toEqual({ runs: 1, value: null, failure: [503, "AUTH_BUSY"], committed: 0 });
  });

  it("/update-user's username is reserved from the body, as sign-up's", () => {
    expect(bodyKeys("/update-user", { username: "New_Name" })).toEqual([{ kind: "username", key: "new_name" }]);
    expect(bodyKeys("/update-user", { name: "no key" })).toEqual([]);
  });
});
