/**
 * #217 c5b3 (docs/design/auth-sharding.md D-92 Q7): an organization's deletion at 1,000 members, N = 4 vs N = 1, on
 * in-process Auth shards (`test/node/directory-harness.ts`: real Better Auth on Ember's adapter and router, SQLite in
 * Node). Times the `/organization/delete` request on O (its transaction: the member, invitation and team deletes, and at
 * N = 4 one queued `mDel` per member homed elsewhere, next to c5a1's `refDel`), and pins what it sends: one `mDel` per
 * such member, each home's queue delivered 32 rows per RPC. At N = 4 twice (review A m-4 on #401): with the request's
 * own flush off (the transaction and Better Auth's handler; the queue delivered by alarms after the timing) and on, the
 * default (the flush's deliveries sent before the request answers, inside the timing). The shards are in process, so a
 * delivery "RPC" costs a function call: the flush-on time is a floor of workerd's. The bound: one transaction of O(m)
 * rows, m ≤ `membershipLimit` (2,000 here, Better Auth's default 100). c5b1 measured the same transaction (6.7 ms with
 * the mirror, "c5b1 as built"); this re-measures it with c5b3's router and adds the N = 1 baseline through the handler
 * (the harness's `plain` N = 1: the Auth DO with no layout). The setup's own queue is drained before the timing, so
 * the deliveries counted are the deletion's alone: the same 48 at N = 4 with the flush on or off.
 *
 * Plain Node, never part of `bun run check`; run alone under the heavy lock: `bun run bench:org-delete` in packages/auth
 * (`ORG_DELETE_RUNS`, default 3, fresh clusters). Prints each run, then the median and range. Informational: it asserts
 * the counts, never a time.
 */
import { organization } from "better-auth/plugins";
import { expect, it } from "vitest";
import { shardOf } from "../src/routing.ts";
import { cluster, ORIGIN, pluginsConfig, type Cluster, type Shard } from "../test/node/directory-harness.ts";

const MEMBERS = 1_000;
const RUNS = Number(process.env.ORG_DELETE_RUNS ?? 3);
if (!Number.isInteger(RUNS) || RUNS < 1) throw new Error("ORG_DELETE_RUNS must be a positive integer");
const BATCH = 32;

const config = () => {
  const base = pluginsConfig();
  // 1,000 members in one organization: past Better Auth's default `membershipLimit` (100).
  return pluginsConfig({ plugins: [...(base.plugins ?? []).filter((p) => p.id !== "organization"), organization({ async sendInvitationEmail() {}, membershipLimit: 2_000 })] });
};
const med = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[s.length >> 1]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};
const ctxOf = async (s: Shard) => (await s.auth.$context) as unknown as { adapter: { create(a: unknown): Promise<{ id: string }> }; options: { organization?: unknown } };

/** `count` users homed on shard `k` (created there through the adapter, their emails reserved as a sign-up's are). */
async function usersOn(c: Cluster, k: number, count: number, tag: string): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i += 50) {
    const emails = Array.from({ length: Math.min(50, count - i) }, (_, j) => `m-${tag}-${k}-${i + j}@bench.test`);
    ids.push(
      ...(await c.inRequest(k, emails.map((key) => ({ kind: "email", key })), async (s) => {
        const ctx = await ctxOf(s);
        const out: string[] = [];
        for (const email of emails) out.push((await ctx.adapter.create({ model: "user", data: { email, name: email, emailVerified: true, createdAt: new Date(), updatedAt: new Date() } })).id);
        return out;
      })),
    );
  }
  return ids;
}

async function run(n: number, tag: string, flush = false) {
  // The cluster's invariants (every table of every shard) are checked once, after the timing, not after each RPC: a
  // check per delivery inside the timed request would be the bench's own cost.
  // N = 1: the Auth DO with no layout (`plain`: no placement, directory, references or mirror; re-check B nit-3).
  const c = await cluster(n, { config: config(), checkEveryStep: false, ...(n > 1 ? { router: {}, ...(flush ? {} : { noFlush: true }) } : { plain: true }) });
  const up = await c.call(0, "signUpEmail", { body: { email: `owner-${tag}@bench.test`, password: "password-1234", name: "Owner" }, returnHeaders: true });
  const cookie = (up.headers as Headers).getSetCookie().map((s) => s.split(";")[0]).join("; ");
  const org = (await c.call(0, "createOrganization", { body: { name: "Big", slug: `big-${tag}` }, headers: new Headers({ cookie }) })) as { id: string };
  // The members homed round the shards (at N = 4: 250 per shard, 250 of them on O itself).
  const ids: string[] = [];
  for (let k = 0; k < n; k++) ids.push(...(await usersOn(c, k, MEMBERS / n, tag)));
  for (const userId of ids) await c.call(0, "addMember", { body: { userId, organizationId: org.id, role: "member" } });
  // The setup's own traffic (the members' `mUp`s, queued while the flush is off) delivered before the timing, so the
  // deliveries counted are the deletion's alone (re-check B m-3 on #401: 24 of the 72 first reported were the setup's).
  const left = () => Number(c.shards[0]!.store.peek(`SELECT COUNT(*) AS n FROM "_ember_auth_queue"`)[0]!.n);
  for (let pass = 0; pass < 100 && n > 1 && left() > 0; pass++) await c.alarms({ all: true });
  if (n > 1) expect(left(), "the setup's queue drained before the timing").toBe(0);
  const queued = () => Number(c.shards[0]!.store.peek(`SELECT COUNT(*) AS n FROM "_ember_auth_queue" WHERE json_extract("msg", '$.t') = 'mDel'`)[0]?.n ?? 0);
  const sent = c.log.length;
  const t0 = performance.now();
  const res = await c.handle(0, new Request(`${ORIGIN}/api/auth/organization/delete`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, cookie }, body: JSON.stringify({ organizationId: org.id }) }));
  const ms = performance.now() - t0;
  expect(res.status, await res.text()).toBe(200);
  if (n > 1) c.invariants();
  expect(c.shards[0]!.store.peek(`SELECT COUNT(*) AS n FROM "member" WHERE "organizationId" = ?`, org.id)).toEqual([{ n: 0 }]);
  const elsewhere = ids.filter((id) => shardOf(id, n) !== 0).length;
  let deliveries = 0;
  if (n > 1 && flush) {
    // The request's own flush sent every pair before it answered: nothing left queued, no membership of it anywhere.
    deliveries = c.log.slice(sent).filter((l) => l.op === "deliver" && l.from === 0).length;
    expect(c.shards[0]!.store.peek(`SELECT COUNT(*) AS n FROM "_ember_auth_queue"`)).toEqual([{ n: 0 }]);
    for (const s of c.shards) expect(s.store.peek(`SELECT COUNT(*) AS n FROM "_ember_auth_memberships" WHERE "orgId" = ?`, org.id)).toEqual([{ n: 0 }]);
  } else if (n > 1) {
    expect(queued()).toBe(elsewhere);
    // Each home's pair carries its members' `mDel` and `refDel` (c5a1), 32 per delivery RPC, one batch per alarm pass.
    const rows = c.shards[0]!.store.peek(`SELECT "target", COUNT(*) AS n FROM "_ember_auth_queue" GROUP BY "target"`) as Array<{ target: number; n: number }>;
    // Only the deletion's: one `mDel` and one `refDel` per member homed elsewhere, and its slug's release.
    const kinds = c.shards[0]!.store.peek(`SELECT json_extract("msg", '$.t') AS t, COUNT(*) AS n FROM "_ember_auth_queue" GROUP BY 1 ORDER BY 1`);
    // The release only when the slug's directory shard is not O (it is local there).
    const remoteSlug = (await c.dirOf("slug", `big-${tag}`)) !== 0;
    expect(kinds).toEqual([{ t: "mDel", n: elsewhere }, { t: "refDel", n: elsewhere }, ...(remoteSlug ? [{ t: "release", n: 1 }] : [])]);
    const from = c.log.length;
    for (let pass = 0; pass < 100 && left() > 0; pass++) await c.alarms({ all: true });
    deliveries = c.log.slice(from).filter((l) => l.op === "deliver" && l.from === 0).length;
    expect(deliveries).toBe(rows.reduce((a, r) => a + Math.ceil(Number(r.n) / BATCH), 0));
    for (const s of c.shards) expect(s.store.peek(`SELECT COUNT(*) AS n FROM "_ember_auth_memberships" WHERE "orgId" = ?`, org.id)).toEqual([{ n: 0 }]);
  }
  // Flush on or off, the same RPCs: per shard, its members' pairs and the slug's release, 32 a delivery (the flush only
  // moves them into the request).
  if (n > 1) {
    const dir = await c.dirOf("slug", `big-${tag}`);
    const per = Array.from({ length: n }, (_, k) => 2 * ids.filter((id) => k !== 0 && shardOf(id, n) === k).length + (k === dir && k !== 0 ? 1 : 0));
    expect(deliveries).toBe(per.reduce((a, m) => a + Math.ceil(m / BATCH), 0));
  }
  return { ms, mDel: n > 1 ? elsewhere : 0, deliveries };
}

// One \`it\` per configuration (three runs of 1,000 members each take ≈ 2–3 minutes, under the 600 s timeout).
for (const [n, flush] of [[1, false], [4, false], [4, true]] as const) {
  const f = n === 1 ? "—" : flush ? "on (in the request)" : "off (alarms, after)";
  it(`an organization's deletion at ${MEMBERS} members, N = ${n}, flush ${f}, ${RUNS} runs`, async () => {
    const lines = ["| N | flush | run | delete request (ms) | mDel | delivery RPCs (the deletion's: mDel, refDel, the slug's release) |", "|---|---|---|---|---|---|"];
    const t: number[] = [];
    for (let r = 0; r < RUNS; r++) {
      const x = await run(n, `${n}-${flush}-${r}`, flush);
      t.push(x.ms);
      lines.push(`| ${n} | ${f} | ${r + 1} | ${x.ms.toFixed(1)} | ${x.mDel} | ${x.deliveries} |`);
    }
    console.log([...lines, "", `N = ${n}, flush ${f}: median ${med(t).toFixed(1)} ms (range ${Math.min(...t).toFixed(1)}–${Math.max(...t).toFixed(1)})`].join("\n"));
  });
}
