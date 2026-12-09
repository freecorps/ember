/**
 * #217 Q12's local rates (docs/design/get-session-worker.md, "Q12 as built", q12-17, "Hot path, measured"): per cookie
 * cache mode and request shape, the time of one served `/get-session` and one served `/token` on the Worker path
 * (`RefreshPath.send` over the fake DO's keys and feed, with the grant the DO issued, so no DO call), beside Better
 * Auth's own `/get-session` in process (`?disableCookieCache=true`, the Auth DO's read over `node:sqlite` without its
 * RPC), and the grant's size. Median of ROUNDS rounds of N requests after WARMUP.
 *
 * Run (not part of `bun run check`): `bun run bench:get-session` in packages/auth. It prints a Markdown table and fails
 * if a Worker request was not served (a fallback would measure the DO path, not the Worker's).
 */
import { it } from "vitest";
import { BASE, cookieHeader, world, type CacheMode, type World } from "../test/node/get-session-world.ts";
import { ISSUER } from "../test/node/refresh-fake-do.ts";

// Overridable for a quick smoke (`Q12_BENCH_N=20`); the appendix's numbers use the defaults.
const N = Number(process.env.Q12_BENCH_N ?? 1_000);
const WARMUP = Math.ceil(N / 5);
const ROUNDS = 5;

type Shape = "bearer" | "cookie";
const grantCookie = (w: World) => `${w.names.sessionToken.name.startsWith("__Secure-") ? "__Secure-" : ""}acme.session_grant`;

async function measure(cache: CacheMode, shape: Shape) {
  const w = await world({ cache });
  const s = await w.session(`bench-${cache}-${shape}@example.com`);
  const headers: Record<string, string> = shape === "bearer" ? { authorization: `Bearer ${s.bearer}` } : { cookie: cookieHeader(s.jar), origin: ISSUER };
  const { r, cap } = await w.ba("/get-session", headers, "?disableCookieCache=true");
  if (r.status !== 200 || !cap) throw new Error(`${cache} ${shape}: no session answer to issue a grant from`);
  const { grant, bk } = await w.grantFor("/get-session", r, cap, s.token);
  if (!bk) throw new Error(`${cache} ${shape}: the grant carries no body`);
  const withGrant = shape === "bearer" ? { ...headers, "x-ember-grant": grant } : { ...headers, cookie: `${headers.cookie}; ${grantCookie(w)}=${encodeURIComponent(grant)}` };
  const req = (route: string) => new Request(`${ISSUER}${BASE}${route}`, { headers: withGrant });

  /** Median µs per request over ROUNDS rounds of N, after WARMUP; and how many of all of them `served` says were. */
  const time = async (one: () => Promise<boolean>) => {
    let served = 0;
    for (let i = 0; i < WARMUP; i++) if (await one()) served++;
    const rounds: number[] = [];
    for (let k = 0; k < ROUNDS; k++) {
      const t0 = performance.now();
      for (let i = 0; i < N; i++) if (await one()) served++;
      rounds.push(((performance.now() - t0) * 1000) / N);
    }
    rounds.sort((a, b) => a - b);
    return { us: Math.round(rounds[Math.floor(ROUNDS / 2)]!), served, total: WARMUP + ROUNDS * N };
  };
  const servedBy = (stat: "getSessions" | "refreshes") => async (route: string) => {
    const before = w.path.stats[stat];
    const res = await w.path.send(req(route), {}, undefined, undefined);
    await res?.arrayBuffer();
    return w.path.stats[stat] === before + 1;
  };
  const gs = await time(() => servedBy("getSessions")("/get-session"));
  const token = await time(() => servedBy("refreshes")("/token"));
  const ba = await time(async () => {
    const out = await w.ba("/get-session", headers, "?disableCookieCache=true");
    await out.r.arrayBuffer();
    return out.r.status === 200;
  });
  for (const [what, m] of [["/get-session", gs], ["/token", token], ["Better Auth", ba]] as const) {
    if (m.served !== m.total) throw new Error(`${cache} ${shape} ${what}: ${m.served} of ${m.total} served`);
  }
  return { gs: gs.us, token: token.us, ba: ba.us, grant: grant.length };
}

it("Q12 local rates (q12-17)", { timeout: 600_000 }, async () => {
  const rows = ["| Cookie cache | Request | Worker `/get-session` | Worker `/token` | Better Auth `/get-session` | Grant |", "|---|---|---|---|---|---|"];
  for (const cache of ["off", "compact", "jwe"] as const) {
    for (const shape of ["bearer", "cookie"] as const) {
      const m = await measure(cache, shape);
      rows.push(`| ${cache === "jwe" ? "JWE" : cache} | ${shape} | ${m.gs} µs | ${m.token} µs | ${m.ba} µs | ${m.grant.toLocaleString("en-US")} B |`);
    }
  }
  process.stdout.write(`\nNode ${process.version}; median of ${ROUNDS} rounds of ${N} after ${WARMUP} warm-up requests; every Worker request served.\n\n${rows.join("\n")}\n`);
});
