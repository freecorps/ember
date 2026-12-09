// R-r2's usage after the fact, from the account's analytics (account-level GraphQL datasets: no zone is read):
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/replicated-rr2-usage.ts <worker> <fromISO> <toISO> [namespaces=2]
//
// For a run whose own usage read did not happen (R-r2's first run: its teardown failed on an expired token, so the
// script stopped before the read; the run's DO namespaces were deleted with its Worker). The run's namespaces are the
// ones with analytics in the window, first seen at or after `from`, that the account no longer lists. Writes
// evidence/replicated-rr2-usage.json (never over an existing file): counts per minute and totals, no id; refused when
// the namespaces matched are not the expected count (an R-r2 run has 2: Shard and System). Every request takes the
// current token (`TokenSource` + `tokenFetch`), a GraphQL answer carrying any error is a failed read (`gqlAccount`),
// every minute is compared through one window (`minuteWindow`, `toMinute`), and R2 operations are classed as
// https://developers.cloudflare.com/r2/pricing/ lists them (`r2Classes`: deletes are free). The list-price cost
// assumes no monthly allowance is left (PLAN §18's prices). **Run it within minutes of the teardown:** the analytics stop returning a
// deleted namespace's rows some minutes after its deletion (R-r2's first run: there 6 min after, gone 20 min after),
// after which it finds no namespace and reports the R2 bucket's operations only.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CfClient, resolveToken } from "../../../../packages/cli/src/deploy/cf.ts";
import { gqlAccount, listNamespaces, minuteWindow, r2Classes, TokenSource, tokenFetch, toMinute, type CfRequest } from "./replicated-rr2-lib.ts";

const [worker, fromIso, toIso, expectedArg] = process.argv.slice(2);
const expected = Number(expectedArg ?? 2);
if (!worker || !fromIso || !toIso || !/^ember-bench-rr2-[a-z0-9]+$/.test(worker) || !Number.isInteger(expected) || expected < 1) {
  console.log("usage: replicated-rr2-usage.ts <ember-bench-rr2-run> <fromISO> <toISO> [namespaces=2]");
  process.exit(1);
}
const dir = join(import.meta.dir, "../evidence");
const file = join(dir, "replicated-rr2-usage.json");
if (existsSync(file)) throw new Error("evidence/replicated-rr2-usage.json exists: move it first (a run's evidence is never overwritten)");
const tokens = new TokenSource({ resolve: () => resolveToken(), maxAgeMs: 60_000 });
const api = tokenFetch(tokens, fetch);
const accounts = (await (await api("https://api.cloudflare.com/client/v4/accounts")).json()) as { success?: boolean; result?: Array<{ id: string }> };
if (!process.env.CLOUDFLARE_ACCOUNT_ID && !accounts.success) throw new Error("listing the token's accounts failed");
const id = process.env.CLOUDFLARE_ACCOUNT_ID ?? (accounts.result?.length === 1 ? accounts.result[0]!.id : null);
if (!id) throw new Error("set CLOUDFLARE_ACCOUNT_ID: the token reaches several accounts");
const account: string = id;
const cf = new CfClient({ accountId: account, token: "replaced-per-request", fetch: api });
const live = new Set((await listNamespaces(cf.request.bind(cf) as unknown as CfRequest)).map((n) => n.id));

const gql = async (query: string, v: Record<string, unknown>) => {
  const r = await api("https://api.cloudflare.com/client/v4/graphql", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query, variables: { a: account, ...v } }) });
  return gqlAccount<Record<string, any[]>>((await r.json()) as never);
};
const { s, e, fromMinute } = minuteWindow(fromIso, toIso);

const all = await gql(`query($a:String!,$s:Time!,$e:Time!){viewer{accounts(filter:{accountTag:$a}){durableObjectsPeriodicGroups(limit:10000,filter:{datetimeMinute_geq:$s,datetimeMinute_leq:$e}){sum{activeTime cpuTime rowsRead rowsWritten} dimensions{namespaceId datetimeMinute}}}}}`, { s, e });
const first = new Map<string, string>();
for (const g of all.durableObjectsPeriodicGroups!) {
  const k = g.dimensions.namespaceId as string;
  const m = toMinute(g.dimensions.datetimeMinute);
  if (!first.has(k) || m < first.get(k)!) first.set(k, m);
}
const ours = [...first.entries()].filter(([k, m]) => !live.has(k) && m >= fromMinute).map(([k]) => k);
console.log(`namespaces matched: ${ours.length} (expected ${expected})`);
if (ours.length !== expected) throw new Error(`matched ${ours.length} namespaces, expected ${expected}: not attributing another party's usage to the run`);
const periodic = all.durableObjectsPeriodicGroups!.filter((g) => ours.includes(g.dimensions.namespaceId));
const inv = await gql(`query($a:String!,$s:Time!,$e:Time!,$n:[String!]){viewer{accounts(filter:{accountTag:$a}){durableObjectsInvocationsAdaptiveGroups(limit:10000,filter:{namespaceId_in:$n,datetime_geq:$s,datetime_leq:$e}){sum{requests errors} dimensions{datetimeMinute}}}}}`, { s, e, n: ours });
const r2 = await gql(`query($a:String!,$s:Time!,$e:Time!,$b:String!){viewer{accounts(filter:{accountTag:$a}){r2OperationsAdaptiveGroups(limit:10000,filter:{bucketName:$b,datetime_geq:$s,datetime_leq:$e}){sum{requests} dimensions{actionType}}}}}`, { s, e, b: `${worker}-replicas` });

const perMinute = new Map<string, { rowsWritten: number; rowsRead: number; activeS: number; cpuS: number; requests: number; errors: number }>();
const slot = (m: string) => perMinute.get(m) ?? perMinute.set(m, { rowsWritten: 0, rowsRead: 0, activeS: 0, cpuS: 0, requests: 0, errors: 0 }).get(m)!;
for (const g of periodic) {
  const x = slot(toMinute(g.dimensions.datetimeMinute));
  x.rowsWritten += g.sum.rowsWritten;
  x.rowsRead += g.sum.rowsRead;
  x.activeS += g.sum.activeTime / 1e6;
  x.cpuS += g.sum.cpuTime / 1e6;
}
for (const g of inv.durableObjectsInvocationsAdaptiveGroups!) {
  const x = slot(toMinute(g.dimensions.datetimeMinute));
  x.requests += g.sum.requests;
  x.errors += g.sum.errors;
}
const minutes = [...perMinute.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([m, x]) => ({ minute: m.slice(11, 16), ...x, activeS: Math.round(x.activeS), cpuS: Math.round(x.cpuS) }));
const total = (k: "rowsWritten" | "rowsRead" | "activeS" | "cpuS" | "requests" | "errors") => minutes.reduce((n, x) => n + x[k], 0);
const ops = Object.fromEntries(r2.r2OperationsAdaptiveGroups!.map((g) => [g.dimensions.actionType as string, g.sum.requests as number]));
const { A: classA, B: classB, free, unknown } = r2Classes(ops);
const rowsWritten = total("rowsWritten");
const gbS = total("activeS") * 0.125;
const cost = { rowsWritten: rowsWritten * 1e-6, rowsRead: total("rowsRead") * 0.001e-6, doRequests: total("requests") * 0.15e-6, duration: gbS * 12.5e-6, r2ClassA: classA * 4.5e-6, r2ClassB: classB * 0.36e-6 };
const out = {
  window: { from: fromIso, to: toIso },
  namespaces: ours.length,
  totals: { rowsWritten, rowsRead: total("rowsRead"), doRequests: total("requests"), doErrors: total("errors"), activeS: total("activeS"), gbS: Math.round(gbS), cpuS: total("cpuS"), r2: { classA, classB, free, unknown, byAction: ops } },
  costUsdListPrice: { ...Object.fromEntries(Object.entries(cost).map(([k, v]) => [k, +v.toFixed(4)])), total: +Object.values(cost).reduce((a, b) => a + b, 0).toFixed(2) },
  perMinute: minutes,
};
mkdirSync(dir, { recursive: true });
writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`);
console.log(JSON.stringify({ namespaces: out.namespaces, totals: out.totals, cost: out.costUsdListPrice }, null, 1));
