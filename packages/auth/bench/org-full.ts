/**
 * #217 c5b3 (docs/design/auth-sharding.md §6.6, RA18, RB13): `get-full-organization` at 10, 100 and 1,000 members, at
 * N = 4 (`AUTH_SHARDS`) and N = 1 (`AUTH_SHARDS_OFF`: the same config, the flag off), in workerd on local Miniflare,
 * against §6.6's ≈ 1.5 ms trigger (an estimated 1–3 ms per call on O). Each call goes through the Worker (the route,
 * O's handler, the answer), timed from the bench; at N = 4 by the owner (homed on O, as an org's creator is)
 * and by a member homed on another shard (the session read from H: +1 DO call).
 *
 * The members sign up through the Worker (homed round the shards at N = 4) and are added on O by the server-side
 * `addMember` (`api`): at N = 4 each registers with its home and lands in O's member-user copy, as an accept does.
 *
 * Run alone under the heavy lock (not part of `bun run check`): `bun run bench:org-full` in packages/auth. `ORG_BENCH_RUNS`
 * fresh organizations per size and N (default 3), SAMPLES samples each (each the mean of BATCH calls in a row: workerd's
 * clock moves in whole milliseconds); prints each run's median, then the median and range of the runs' medians.
 * Informational: it asserts the answers, never a time.
 */
import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { importPlaceKey, shardOf } from "../src/routing.ts";
import { rnd } from "../test/helpers.ts";
import { MEMBERSHIP_LIMIT } from "../test/auth.config.ts";
import { SHARDS_PLACE_KEY, shardsAuth, shardsOffAuth } from "../test/worker.ts";

const N = 4;
const SIZES = [10, 100, 1000];
/** workerd's clock moves in whole milliseconds (and only across I/O): each sample times BATCH calls in a row. */
const SAMPLES = 10;
const BATCH = 20;
const RUNS = Number((env as unknown as Record<string, unknown>).ORG_BENCH_RUNS ?? 3);
if (!Number.isInteger(RUNS) || RUNS < 1) throw new Error(`ORG_BENCH_RUNS must be a positive integer`);
const ORIGIN = "http://localhost:8787";

const med = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[s.length >> 1]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};
const ms = (x: number) => x.toFixed(2);

type Mode = { fetch: (r: Request) => Promise<Response | null>; api: typeof shardsAuth.api; n: number };
const MODES: Mode[] = [
  { fetch: (r) => shardsOffAuth.fetch(r), api: shardsOffAuth.api, n: 1 },
  { fetch: (r) => shardsAuth.fetch(r), api: shardsAuth.api, n: N },
];

async function req(m: Mode, path: string, token: string | null, body?: unknown) {
  const r = await m.fetch(
    new Request(`${ORIGIN}/api/auth${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { origin: ORIGIN, "x-auth": "shards", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  const text = await r!.text();
  expect(r!.status, `${path}: ${text}`).toBe(200);
  return JSON.parse(text) as Record<string, any>;
}

/** An email whose directory shard (so a new user's home) is `d` at N = 4. */
async function emailAt(d: number): Promise<string> {
  const key = await importPlaceKey(SHARDS_PLACE_KEY);
  for (;;) {
    const email = `guest-${rnd()}@bench.test`;
    const v = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`email:${email}`)));
    if ((((v[0]! << 8) | v[1]!) % 4096) % N === d) return email;
  }
}

/** An organization on O (N = 4) with `size` members besides its owner, homed round the shards; a member's token. */
async function seed(m: Mode, size: number) {
  // The owner, homed where its email's directory shard is; the organization on the owner's home (O).
  const up = await req(m, "/sign-up/email", null, { email: `owner-${rnd()}@bench.test`, password: "password-123456", name: "Owner" });
  const org = await req(m, "/organization/create", up.token, { name: "Bench", slug: `bench-${rnd()}` });
  const O_ = m.n === 1 ? 0 : shardOf(org.id, N);
  // The members, signed up through the Worker (each homed by its email's directory shard: round the shards at N = 4).
  const ids: string[] = [];
  for (let i = 0; i < size; i += 25) {
    const batch = await Promise.all(Array.from({ length: Math.min(25, size - i) }, (_, j) => req(m, "/sign-up/email", null, { email: `m${i + j}-${rnd()}@bench.test`, password: "password-123456", name: `M${i + j}` })));
    ids.push(...batch.map((b) => b.user.id as string));
  }
  for (const userId of ids) {
    const r = await m.api("addMember", { body: { userId, organizationId: org.id, role: "member" } }, env as never);
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true });
  }
  // A member homed off O (N = 4: its email's directory shard is the next one) reads as itself.
  const guest = await req(m, "/sign-up/email", null, { email: m.n === 1 ? `guest-${rnd()}@bench.test` : await emailAt((O_ + 1) % N), password: "password-123456", name: "Guest" });
  const guestId = guest.user.id as string;
  expect(await m.api("addMember", { body: { userId: guestId, organizationId: org.id, role: "member" } }, env as never)).toMatchObject({ ok: true });
  return { org: org.id as string, owner: up.token as string, guest: guest.token as string, guestHome: m.n === 1 ? 0 : shardOf(guestId, N), o: O_ };
}

// 1,000 members in one organization (Better Auth's default `membershipLimit` is 100). Each read asks a page of 90, not
// the default 100: before #307's fix, Better Auth's `user where id in (…)` bound one variable per id plus LIMIT and
// OFFSET, past Durable Object SQL's 100 at 99 members or more. The adapter binds the list as one parameter now; the page
// stays 90 so the rows compare with the runs recorded before it.
MEMBERSHIP_LIMIT.n = 2_000;
const PAGE = 90;

it(`get-full-organization at ${SIZES.join(", ")} members, N = 4 vs N = 1, ${RUNS} runs × ${SAMPLES} samples of ${BATCH} calls`, async () => {
  const lines = ["| members | N | caller | run medians (ms) | median (ms) | range (ms) |", "|---|---|---|---|---|---|"];
  for (const size of SIZES) {
    for (const m of MODES) {
      const per: Record<string, number[]> = {};
      for (let r = 0; r < RUNS; r++) {
        const s = await seed(m, size);
        if (m.n === N) expect(s.guestHome).not.toBe(s.o);
        const callers = m.n === 1 ? [["owner", s.owner]] : [["owner (H = O)", s.owner], ["member (H ≠ O)", s.guest]];
        for (const [who, token] of callers as Array<[string, string]>) {
          const first = await req(m, `/organization/get-full-organization?organizationId=${s.org}&membersLimit=${PAGE}`, token);
          expect(first.members.length).toBe(Math.min(PAGE, size + 2));
          const t: number[] = [];
          for (let i = 0; i < SAMPLES; i++) {
            const t0 = performance.now();
            for (let j = 0; j < BATCH; j++) await req(m, `/organization/get-full-organization?organizationId=${s.org}&membersLimit=${PAGE}`, token);
            t.push((performance.now() - t0) / BATCH);
          }
          (per[who] ??= []).push(med(t));
        }
      }
      for (const [who, meds] of Object.entries(per)) lines.push(`| ${size} | ${m.n} | ${who} | ${meds.map(ms).join(", ")} | ${ms(med(meds))} | ${ms(Math.min(...meds))}–${ms(Math.max(...meds))} |`);
    }
  }
  console.log(lines.join("\n"));
});
