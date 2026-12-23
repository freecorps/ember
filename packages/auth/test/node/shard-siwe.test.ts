/**
 * #406 (docs/design/auth-sharding.md §5.1, D-100): Sign-In with Ethereum at N > 1. The `wallet` key is the address
 * alone, owned by the user (one row per chain), so siwe's lookups (the address on this chain, then on any chain) are
 * the key's: a read at its directory shard D, then at the home. Real Better Auth on Ember's adapter and router
 * (`directory-harness.ts`), a true N = 1 (`plain`) against N = 4. The reserve's retry waits yield a turn instead of
 * sleeping (`DirectoryHost.sleep`), so no test waits on real time:
 *
 * - a new wallet: a new user homed where it signed in, D's entry naming it (owner: the user id), bodies as at N = 1;
 * - the same address on another chain, its nonce on another shard: the same user, the new rows and the session on H;
 * - the known wallet: that user; a user delete releases the address, and its next sign-in makes a new user;
 * - two concurrent first sign-ins of one address on two chains (the departure, D-100, D-102): N > 1 refuses the second
 *   with 422 `KEY_ALREADY_EXISTS` in both configurations (with the default placeholder email N = 1 signs both in as one
 *   user; with `anonymous: false` and two emails N = 1 makes two users), and a sign-in restarted from `/siwe/nonce`
 *   signs in as the winner's user;
 * - D's check (`queryKey`) answers held while any row of the owner holds the address, free after the last;
 * - the seeds `wallet-row-owner` and `wallet-release-early` (`mutateTrigger`), each caught.
 */
import { siwe } from "better-auth/plugins";
import { describe, expect, it } from "vitest";
import { shardOf } from "../../src/routing.ts";
import { Wallet } from "../plugins/fakes.ts";
import { cluster, ORIGIN, pluginsConfig, type Cluster } from "./directory-harness.ts";

const DOMAIN = "app.example";
const N = 4;
/** Where the verifies wait (a barrier between two racers), when a test sets it. */
let gate: (() => Promise<void>) | undefined;
/** The same past the lookups of a wallet that nobody has: before anything of its new user is written. */
let missed: (() => Promise<void>) | undefined;

const config = (anonymous = true) => {
  const base = pluginsConfig();
  return pluginsConfig({
    user: { deleteUser: { enabled: true } },
    plugins: [
      ...(base.plugins ?? []).filter((p) => p.id !== "siwe"),
      siwe({
        domain: DOMAIN,
        anonymous,
        getNonce: async () => crypto.randomUUID().replaceAll("-", ""),
        verifyMessage: async (a) => {
          await gate?.();
          return Wallet.verify(a);
        },
        // (What siwe itself writes without one: siwe asks it between its lookups and the new user.)
        ensLookup: async ({ walletAddress }) => {
          await missed?.();
          return { name: walletAddress, avatar: "" };
        },
      }),
    ],
  });
};

/** Seeded bugs of the wallet's commit triggers (`directory.ts`). */
const SEEDS = {
  // The binding's owner is the row's id, as for every other kind: a wallet row's insert finds no binding of its own.
  "wallet-row-owner": (stmt: string) => (stmt.includes(`"walletAddress"`) ? stmt.replaceAll(`NEW."userId"`, `NEW."id"`).replaceAll(`OLD."userId"`, `OLD."id"`) : stmt),
  // A row's delete releases the address while another row of its owner still holds it.
  "wallet-release-early": (stmt: string) => stmt.replace(/ AND NOT EXISTS \(SELECT 1 FROM "walletAddress" x WHERE [^)]*\)/g, ""),
} as const;

/** The reserve's retry wait: one macrotask turn (a re-send still yields, never spins in one turn). */
const turn = () => new Promise<void>((r) => setImmediate(r));

async function world(n: 1 | 4, o: { anonymous?: boolean; seed?: keyof typeof SEEDS } = {}) {
  const c = await cluster(n, n === 1 ? { config: config(o.anonymous), plain: true } : { config: config(o.anonymous), router: {}, sleep: turn, ...(o.seed ? { mutateTrigger: SEEDS[o.seed], checkEveryStep: false } : {}) });
  const at = (k: number) => (n === 1 ? 0 : k);
  /** One sign-in of `wallet` on `chainId`: its nonce and its verify on shard `k` (the Worker sends verify to its nonce's shard). */
  const signIn = async (k: number, wallet: Wallet, chainId: number, email?: string) => {
    const send = (path: string, body: unknown) =>
      c.handle(at(k), new Request(`${ORIGIN}/api/auth${path}`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify(body) }));
    const nonce = ((await (await send("/siwe/nonce", {})).json()) as { nonce: string }).nonce;
    const message = wallet.message({ domain: DOMAIN, uri: ORIGIN, nonce, chainId });
    const res = await send("/siwe/verify", { message, signature: await wallet.sign(message), ...(email ? { email } : {}) });
    const text = await res.text();
    const body = text ? (JSON.parse(text) as Record<string, any>) : null;
    return { status: res.status, code: (body?.code as string | undefined) ?? null, body };
  };
  const rows = (k: number, sql: string, ...p: unknown[]) => c.shards[at(k)]!.store.peek(sql, ...p);
  return { c, at, signIn, rows };
}

/** The address as Better Auth stores it (EIP-55), read from its row. */
const stored = (c: Cluster, wallet: Wallet) => {
  for (const s of c.shards) {
    const r = s.store.peek(`SELECT "address" FROM "walletAddress" WHERE lower("address") = ?`, wallet.address.toLowerCase())[0];
    if (r) return String(r.address);
  }
  throw new Error("no wallet row");
};
/** A verify's body with its ids as labels. */
const shape = (b: Record<string, any> | null) => b && { ...b, token: typeof b.token, user: { ...b.user, id: typeof b.user?.id } };

describe("#406 (D-100): siwe at N > 1", () => {
  it("a new wallet, the same address on another chain (its nonce on another shard), the known wallet: one user on its home, D's entry owned by it, bodies as at N = 1", async () => {
    const wallet = new Wallet(`0x${"a1".repeat(20)}`);
    const one = await world(1);
    const w = await world(N);
    const X = 2;
    const first = await w.signIn(X, wallet, 1);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const u = String(first.body!.user.id);
    expect(shardOf(u, N)).toBe(X);
    const address = stored(w.c, wallet);
    // D's entry: the address alone, homed on X; X's binding (and D's entry once confirmed) owned by the user, not the row.
    const d = await w.c.dirOf("wallet", address);
    expect(await w.c.entry("wallet", address)).toMatchObject({ home: X });
    expect(w.rows(X, `SELECT "owner" FROM "_ember_auth_bindings" WHERE "kind" = 'wallet' AND "key" = ?`, address)).toEqual([{ owner: u }]);
    await w.c.alarms({ all: true, rounds: 2 });
    expect(await w.c.entry("wallet", address)).toMatchObject({ home: X, owner: u });
    expect(shape(first.body)).toEqual(shape((await one.signIn(0, wallet, 1)).body));

    // The same address on chain 137, signed in on another shard Y (its nonce there): the same user, on X.
    const Y = [0, 1, 3].find((k) => k !== d)!;
    const second = await w.signIn(Y, wallet, 137);
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(second.body!.user.id).toBe(u);
    expect(w.rows(X, `SELECT "chainId" FROM "walletAddress" WHERE "userId" = ? ORDER BY "chainId"`, u)).toEqual([{ chainId: 1 }, { chainId: 137 }]);
    expect(w.rows(X, `SELECT COUNT(*) AS n FROM "session" WHERE "userId" = ?`, u)).toEqual([{ n: 2 }]);
    for (const k of [0, 1, 3]) expect(w.rows(k, `SELECT COUNT(*) AS n FROM "walletAddress"`), `shard ${k}`).toEqual([{ n: 0 }]);
    expect(await w.c.entry("wallet", address)).toMatchObject({ home: X, owner: u });
    expect(shape(second.body)).toEqual(shape((await one.signIn(0, wallet, 137)).body));

    // The known wallet, from a third shard: that user, nothing new.
    const again = await w.signIn(d === 3 ? 1 : 3, wallet, 1);
    expect([again.status, again.body!.user.id]).toEqual([200, u]);
    expect(w.rows(X, `SELECT COUNT(*) AS n FROM "walletAddress"`)).toEqual([{ n: 2 }]);
    w.c.invariants();
  });

  it("D's check answers held while a row of the owner holds the address, free after the last; the user's delete releases it and its next sign-in makes a new user, as at N = 1 (seeded wallet-release-early caught)", async () => {
    const run = async (seed?: "wallet-release-early") => {
      const wallet = new Wallet(`0x${"b2".repeat(20)}`);
      const w = await world(N, seed ? { seed } : {});
      const X = 1;
      const u = String((await w.signIn(X, wallet, 1)).body!.user.id);
      await w.signIn(X, wallet, 10);
      const address = stored(w.c, wallet);
      await w.c.alarms({ all: true, rounds: 2 });
      // D's check (§5.2 step 7) names the entry's request.
      const req = String((await w.c.entry("wallet", address))!.req);
      const check = () => w.c.shards[X]!.dir.queryKey({ kind: "wallet", key: address, r: req });
      expect(await check()).toEqual({ held: true, owner: u });
      // One of its two rows goes: the address is still the user's.
      w.c.shards[X]!.store.sql.exec(`DELETE FROM "walletAddress" WHERE "userId" = ? AND "chainId" = 1`, u);
      await w.c.alarms({ all: true, rounds: 2 });
      const held = await check();
      const entry = await w.c.entry("wallet", address);
      // Another user, homed elsewhere, writes a row of the address: refused while the user holds it.
      const V = String((await w.c.call(3, "signUpEmail", { body: { email: "v@example.com", password: "password-1234", name: "v" } })).user.id);
      const ctx = await w.c.shards[3]!.auth.$context;
      // The router records its refusal in the request (the DO answers it); what counts is whether V holds a row.
      await w.c.shards[3]!.router!.inRequest(() => ctx.adapter.create({ model: "walletAddress", data: { userId: V, address, chainId: 5, isPrimary: true, createdAt: new Date() } })).catch(() => undefined);
      const taken = w.c.shards.some((s) => s.store.peek(`SELECT 1 FROM "walletAddress" WHERE "userId" = ?`, V).length > 0);
      return { w, u, X, address, check, held, entry, taken, wallet };
    };
    const ok = await run();
    expect(ok.held).toEqual({ held: true, owner: ok.u });
    expect(ok.entry).toMatchObject({ home: ok.X, owner: ok.u });
    expect(ok.taken).toBe(false);
    // The user deleted on its home: its last row goes, the address is free, and its next sign-in makes a new user.
    const ctx = await ok.w.c.shards[ok.X]!.auth.$context;
    await ok.w.c.shards[ok.X]!.router!.inRequest(() => ctx.internalAdapter.deleteUser(ok.u));
    await ok.w.c.alarms({ all: true, rounds: 2 });
    expect(await ok.w.c.entry("wallet", ok.address)).toBeUndefined();
    expect((await ok.check()).held).toBe(false);
    const next = await ok.w.signIn(0, ok.wallet, 1);
    expect(next.status).toBe(200);
    expect(next.body!.user.id).not.toBe(ok.u);
    ok.w.c.invariants();

    const seeded = await run("wallet-release-early");
    // Seeded: the first row's delete released the address, and V holds it too.
    expect(seeded.held.held).toBe(false);
    expect(seeded.taken).toBe(true);
    expect(() => seeded.w.c.invariants()).toThrow(/has no binding of its own/);
  });

  it("a wallet row moved to another user (its userId changed, the same address) is a key change (#411 MIN-1): refused, the row and its binding stay the first user's, the invariants hold", async () => {
    const w = await world(N);
    const X = 1;
    const wallet = new Wallet(`0x${"7f".repeat(20)}`);
    const U = String((await w.signIn(X, wallet, 1)).body!.user.id);
    const V = String((await w.c.call(X, "signUpEmail", { body: { email: "v@example.com", password: "password-1234", name: "v" } })).user.id);
    expect(shardOf(V, N)).toBe(X);
    await w.c.alarms({ all: true, rounds: 2 });
    const ctx = await w.c.shards[X]!.auth.$context;
    const id = String(w.rows(X, `SELECT "id" FROM "walletAddress" WHERE "userId" = ?`, U)[0]!.id);
    const address = stored(w.c, wallet);
    const move = () => ctx.adapter.update({ model: "walletAddress", where: [{ field: "id", value: id }], update: { userId: V } });
    // Unreserved (the router's request answers `{ value }` or `{ error }`): V needs its own reservation, refused.
    expect(await w.c.shards[X]!.router!.inRequest(move)).toMatchObject({ error: { name: "AuthNotRoutable" } });
    // Reserved for V first: D answers the conflict, U holds the address.
    await expect(w.c.inRequest(X, [{ kind: "wallet", key: address, owner: V }], move)).rejects.toMatchObject({ body: { code: "KEY_ALREADY_EXISTS" } });
    expect(w.rows(X, `SELECT "userId" FROM "walletAddress"`)).toEqual([{ userId: U }]);
    expect(w.rows(X, `SELECT "owner" FROM "_ember_auth_bindings" WHERE "kind" = 'wallet'`)).toEqual([{ owner: U }]);
    await w.c.alarms({ all: true, rounds: 2 });
    expect(await w.c.entry("wallet", address)).toMatchObject({ home: X, owner: U });
    w.c.invariants();
  });

  it("the commit trigger's held clause (Mira 4903876300): a row of an address its owner holds passes only beside that owner's committed row under the binding; a stale binding (its grant fenced or used, no row) satisfies nothing", async () => {
    const w = await world(N);
    const X = 1;
    const sql = w.c.shards[X]!.store.sql;
    const U = String((await w.c.call(X, "signUpEmail", { body: { email: "u@example.com", password: "password-1234", name: "u" } })).user.id);
    expect(shardOf(U, N)).toBe(X);
    // Addresses whose D is another shard: no co-located entry stands in for a grant.
    const dirs = new Map<string, number>();
    for (let i = 0; dirs.size < 3; i++) {
      const a = `0x${i.toString(16).padStart(2, "0").repeat(20)}`;
      const d = await w.c.dirOf("wallet", a);
      if (d !== X) dirs.set(a, d);
    }
    const [fenced, used, live] = [...dirs.keys()] as [string, string, string];
    const grant = (address: string, state: "g" | "f" | "u") => {
      const r = crypto.randomUUID();
      sql.exec(`INSERT INTO "_ember_auth_req_grants" ("req", "kind", "key", "state", "at") VALUES (?, 'wallet', ?, ?, 0)`, r, address, state);
      sql.exec(`INSERT INTO "_ember_auth_bindings" ("kind", "key", "owner", "bid", "dir") VALUES ('wallet', ?, ?, ?, ?)`, address, U, r, dirs.get(address)!);
      return r;
    };
    const insert = (address: string, chainId: number) =>
      sql.exec(`INSERT INTO "walletAddress" ("id", "userId", "address", "chainId", "isPrimary", "createdAt") VALUES (?, ?, ?, ?, 0, 0)`, crypto.randomUUID(), U, address, chainId);
    // A stale binding of U's: its grant fenced (D's check asked about it unused), or used with its row gone.
    grant(fenced, "f");
    grant(used, "u");
    expect(() => insert(fenced, 1)).toThrow(/wallet set without a grant of its own request/);
    expect(() => insert(used, 1)).toThrow(/wallet set without a grant of its own request/);
    // A live grant: the first row commits under it (its grant used), D's entry still pending (no confirm sent yet);
    // a second row of U's (another chain) is held by the first.
    grant(live, "g");
    insert(live, 1);
    expect(w.rows(X, `SELECT "state" FROM "_ember_auth_req_grants" WHERE "key" = ?`, live)).toEqual([{ state: "u" }]);
    insert(live, 10);
    // The last row gone: the binding goes with it, and a new row of the address has nothing to stand on.
    sql.exec(`DELETE FROM "walletAddress" WHERE "address" = ?`, live);
    expect(w.rows(X, `SELECT COUNT(*) AS n FROM "_ember_auth_bindings" WHERE "key" = ?`, live)).toEqual([{ n: 0 }]);
    expect(() => insert(live, 1)).toThrow(/wallet set without a grant of its own request/);
  });

  it("seeded wallet-row-owner (the binding owned by the row): a new wallet's sign-in is refused by the commit trigger", async () => {
    const w = await world(N, { seed: "wallet-row-owner" });
    const r = await w.signIn(1, new Wallet(`0x${"c3".repeat(20)}`), 1);
    // siwe answers any error of its verify as its generic 401; nothing was written.
    expect([r.status, r.body]).toEqual([401, { message: "Something went wrong. Please try again later.", status: 401 }]);
    for (const s of w.c.shards) expect(s.store.peek(`SELECT COUNT(*) AS n FROM "walletAddress"`)).toEqual([{ n: 0 }]);
  });

  it("two concurrent first sign-ins of one address on two chains, the departure (D-100, D-102): N > 1 refuses the second with 422 KEY_ALREADY_EXISTS in both configurations (the placeholder email's conflict answered as the wallet's), and its restart from /siwe/nonce signs in as the winner's user", async () => {
    const race = async (n: 1 | 4, anonymous: boolean) => {
      const wallet = new Wallet(`0x${(anonymous ? "d4" : "e5").repeat(20)}`);
      const w = await world(n, { anonymous });
      const barrier = () => {
        let arrived = 0;
        let open!: () => void;
        const both = new Promise<void>((r) => (open = r));
        return () => (++arrived === 2 && open(), both);
      };
      // Both verifies wait for each other: past their lookups, which both miss, neither having committed. With the
      // placeholder email at N = 1 past the signature only: there the second's lookup is after the first's commit.
      if (n === 1 && anonymous) gate = barrier();
      else missed = barrier();
      try {
        const email = (e: string) => (anonymous ? undefined : e);
        const rs = await Promise.all([w.signIn(0, wallet, 1, email("p@example.com")), w.signIn(n === 1 ? 0 : 2, wallet, 137, email("q@example.com"))]);
        gate = missed = undefined;
        const users = () => new Set(w.c.shards.flatMap((s) => s.store.peek(`SELECT DISTINCT "userId" FROM "walletAddress"`).map((r) => String(r.userId))));
        if (n === N) w.c.invariants();
        const out = { statuses: rs.map((r) => r.status).sort(), codes: rs.map((r) => r.code).filter(Boolean), messages: rs.map((r) => r.body?.message).filter((m) => m && rs.some((x) => x.status === 422)), users: users().size };
        // The loser's nonce is consumed: it restarts from `/siwe/nonce` (contracts.md), and signs in as the winner's user.
        const lost = rs.findIndex((r) => r.status === 422);
        if (lost < 0) return out;
        const winner = String(rs[1 - lost]!.body!.user.id);
        const again = await w.signIn(lost === 0 ? 0 : 2, wallet, lost === 0 ? 1 : 137, email(lost === 0 ? "p@example.com" : "q@example.com"));
        expect([again.status, again.body?.user?.id]).toEqual([200, winner]);
        expect([...users()]).toEqual([winner]);
        w.c.invariants();
        return out;
      } finally {
        gate = missed = undefined;
      }
    };
    const taken = { statuses: [200, 422], codes: ["KEY_ALREADY_EXISTS"], messages: ["This wallet is already taken"], users: 1 };
    // The placeholder email (the address's): N = 1 serializes the two (the second finds the first's row and signs in
    // as its user, its chain added); N > 1 refuses the second (its conflict on the placeholder answered as the wallet's).
    expect(await race(1, true)).toEqual({ statuses: [200, 200], codes: [], messages: [], users: 1 });
    expect(await race(N, true)).toEqual(taken);
    // anonymous: false, each with its own email: N = 1 makes two users of one address (no uniqueness on it, its email
    // claim's awaits can let both lookups miss, as here); N > 1 refuses the second on the wallet's key.
    expect(await race(1, false)).toEqual({ statuses: [200, 200], codes: [], messages: [], users: 2 });
    expect(await race(N, false)).toEqual(taken);
  });
});
