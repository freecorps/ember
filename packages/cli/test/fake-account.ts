// A fake Cloudflare account for CLI tests: D1 REST API backed by node:sqlite, a Workers API good enough for
// `deploy` and the dashboard (settings, secrets per Worker; with `versions`, versions and deployments as the API keeps
// them), Queues (paged list, consumers, backlog metrics), zones, custom domains, routes and Access.
import { DatabaseSync } from "node:sqlite";
import { CfClient } from "../src/deploy/cf.ts";

const ok = (result: unknown) => new Response(JSON.stringify({ success: true, errors: [], result }), { status: 200 });
const fail = (status: number, code: number, message: string) => new Response(JSON.stringify({ success: false, errors: [{ code, message }], result: null }), { status });

const pick = (from: any, keys: string[]) => Object.fromEntries(keys.flatMap((k) => (from?.[k] === undefined ? [] : [[k, from[k]]])));
/**
 * What a version holds. It is made of its own upload alone: one without `limits` or `placement` has none, whatever the
 * version before it had (only secrets are inherited, by `keep_bindings`). Cloudflare's multipart metadata page lists
 * `placement` for both uploads, a version's `resources.script_runtime` has `limits`, and wrangler sends both with each.
 */
const VERSION_FIELDS = ["bindings", "limits", "placement", "compatibility_date", "compatibility_flags"];
/** What the script holds, whatever version runs: set by a Script PUT or `PATCH .../script-settings`, never by a version upload. */
const SCRIPT_FIELDS = ["observability", "logpush", "tail_consumers", "tags"];

/**
 * Fake Cloudflare account: D1 REST API backed by node:sqlite, a Workers API good enough for `deploy`, zones,
 * custom domains and routes. Every call is recorded.
 */
export function fakeAccount(o: { namespaces?: boolean; versions?: boolean; d1Now?: () => number } = {}) {
  /** With `namespaces`: the DO classes each Script PUT provisioned (`exports`), listed like the API does. */
  const provisioned = new Map<string, string[]>();
  /**
   * Each provisioned class's namespace id (`<script>/<class>` → id): assigned when the class is first provisioned and
   * kept by later uploads; a deleted Worker's go with it, so a recreated Worker gets new ones (R18).
   */
  const nsIds = new Map<string, string>();
  let nsN = 0;
  const dbs = new Map<string, { name: string; db: DatabaseSync }>();
  const calls: Array<{ method: string; path: string; json?: any; metadata?: any }> = [];
  const workers = new Set<string>();
  const settings = new Map<string, any>();
  const state = { failSettings: false, failPatch: false, dropLimits: false, failDeployments: 0 };
  /** R2 buckets by name (`ember deploy`'s replicas bucket); `r2.disabled`: R2 not enabled on the account (creation fails). */
  const r2 = {
    buckets: new Set<string>(),
    disabled: false,
    /** The keys of a bucket's objects, listed sorted and `page` at a time; a bucket that has some is not deleted. */
    objects: new Map<string, Set<string>>(),
    page: 1000,
    /** Asked of each call on objects: an answer in place of the API's own (a refusal). */
    refuse: null as ((method: string, keys: string[]) => Response | null) | null,
  };
  /**
   * With `versions`: every upload is a version (`GET .../versions/{id}` → `resources.bindings`), a Script PUT also
   * deploys it at 100%, `POST .../deployments` sets the active deployment (its `created_on` from `clock`, Cloudflare's
   * clock: a test may make it disagree with the host's), `GET .../deployments` lists it first and the older ones after
   * it (newest first, `history`), and `failDeployments` makes that many deployment calls fail (the upload stays, the
   * old deployment serves). Without it: the legacy answers (`v0` active, `v1` uploaded), no version reads.
   */
  const versionsOf = new Map<string, Map<string, unknown[]>>();
  type Deployment = { created_on: number; versions: Array<{ version_id: string; percentage: number }> };
  /** The active deployment of each Worker (`history`'s first). */
  const deployments = new Map<string, Deployment>();
  const history = new Map<string, Deployment[]>();
  const deployNow = (w: string, versions: Deployment["versions"]) => {
    const d = { created_on: clock.now(), versions };
    deployments.set(w, d);
    (history.get(w) ?? history.set(w, []).get(w)!).unshift(d);
  };
  /** Ids of deployments somebody deleted: the list does not have them, and says nothing of it. */
  const deleted = new Set<string>();
  const clock = { now: () => Date.now() };
  let versionN = 0;
  /**
   * Each version's secrets (name → value) as the Worker held them once the version was uploaded: an upload keeps the
   * secrets it does not send (`keep_bindings`), so a version carries them too.
   */
  const versionSecrets = new Map<string, Map<string, string>>();
  /** Each version's fields besides its bindings. */
  const versionFields = new Map<string, any>();
  const addVersion = (w: string, bindings: unknown[], metadata: unknown = {}) => {
    const id = `v${versionN++}`;
    versionFields.set(id, pick(metadata, VERSION_FIELDS));
    (versionsOf.get(w) ?? versionsOf.set(w, new Map()).get(w)!).set(id, bindings);
    versionSecrets.set(id, new Map(secrets.get(w) ?? []));
    return id;
  };
  /** Secret names per Worker (values kept for assertions: a real account never returns them). */
  const secrets = new Map<string, Map<string, string>>();
  const secretsOf = (w: string) => secrets.get(w) ?? secrets.set(w, new Map()).get(w)!;
  /** Zero Trust organization (`/access/organizations`); null = none. */
  const access = { team: null as string | null, apps: [] as Array<{ id: string; aud: string; domain: string; name: string }> };
  const customDomains: Array<{ hostname: string; service: string; zone_id: string }> = [{ hostname: "taken.example.com", service: "someone-else", zone_id: "z1" }];
  const routes = [{ pattern: "*.legacy.example.com/*", script: "old-worker" }];
  /**
   * Queues by name. `backlog`: messages in it (`GET /queues/{id}/metrics`). `queueState.extra`: other queues of the
   * account, counted in `result_info.total_count` but not listed (the account's usage against its limit).
   */
  const queues = new Map<string, { id: string; consumers: Array<{ consumer_id: string; script?: string; type?: string; settings?: unknown }>; backlog: number }>();
  /**
   * `race`: queue names whose next consumer create loses to a concurrent deploy of the same Worker (attached, then
   * refused); `failDelete`: queue names whose delete fails.
   */
  const queueState = { extra: 0, n: 0, race: new Set<string>(), failDelete: new Set<string>() };
  const queueById = (id: string) => [...queues].find(([, q]) => q.id === id);
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/client/v4", "").replace("/accounts/acc", "");
    const method = init?.method ?? "GET";
    const call: (typeof calls)[number] = { method, path: path + url.search };
    if (init?.body instanceof FormData) call.metadata = JSON.parse(await (init.body.get("metadata") as Blob).text());
    else if (typeof init?.body === "string") call.json = JSON.parse(init.body);
    calls.push(call);
    if (method === "GET" && path === "/d1/database") return ok([...dbs].filter(([, d]) => d.name === url.searchParams.get("name")).map(([uuid, d]) => ({ uuid, name: d.name })));
    if (method === "POST" && path === "/d1/database") {
      const uuid = `db-${dbs.size + 1}`;
      const db = new DatabaseSync(":memory:");
      // `d1Now`: D1's clock (ms) is the test's, so D1-stamped times (`unixepoch('subsec')`) are known to the test.
      if (o.d1Now) db.function("unixepoch", { varargs: true, deterministic: false }, (...a: unknown[]) => (a.includes("subsec") ? o.d1Now!() / 1000 : Math.floor(o.d1Now!() / 1000)));
      dbs.set(uuid, { name: call.json.name, db });
      return ok({ uuid, name: call.json.name });
    }
    const q = path.match(/^\/d1\/database\/([^/]+)\/query$/);
    if (method === "POST" && q) {
      const d = dbs.get(q[1]!);
      if (!d) return fail(404, 7404, "no such database");
      const { sql, params } = call.json as { sql: string; params: any[] };
      try {
        if (!params.length && sql.includes(";")) {
          d.db.exec(sql);
          return ok([{ results: [], success: true }]);
        }
        const results = d.db.prepare(sql).all(...params);
        return ok([{ results, success: true }]);
      } catch (e) {
        return fail(400, 7500, (e as Error).message);
      }
    }
    const W = path.match(/^\/workers\/scripts\/([^/]+)(\/.*)?$/);
    if (W) {
      const [, name, rest = ""] = W;
      if (method === "GET" && rest === "/deployments") {
        if (!workers.has(name!)) return fail(404, 10007, "no worker");
        // "The first deployment in the list is the latest deployment actively serving traffic."
        // And one page of it: 10, or `per_page` up to 100 (Cloudflare's API reference).
        const h = history.get(name!);
        const size = Number(url.searchParams.get("per_page") ?? 10), from = (Number(url.searchParams.get("page") ?? 1) - 1) * size;
        if (size > 100) return fail(400, 10026, "per_page: at most 100");
        return ok({ deployments: o.versions && h?.length ? h.map((d, i) => ({ id: `d-${name}-${h.length - i}`, created_on: new Date(d.created_on).toISOString(), strategy: "percentage", versions: d.versions })).filter((d) => !deleted.has(d.id)).slice(from, from + size) : [{ versions: [{ version_id: "v0", percentage: 100 }] }] });
      }
      // With `versions`: the uploaded versions, newest first (`number` ascends with each upload).
      if (o.versions && method === "GET" && rest === "/versions") return ok({ items: [...(versionsOf.get(name!)?.keys() ?? [])].map((id) => ({ id, number: Number(id.slice(1)) })).reverse() });
      const ver = rest.match(/^\/versions\/([^/]+)$/);
      if (o.versions && method === "GET" && ver) {
        const b = versionsOf.get(name!)?.get(ver[1]!);
        // Like the API: plain bindings with their text, secrets by name only.
        return b ? ok({ id: ver[1], number: Number(ver[1]!.slice(1)), resources: { script_runtime: pick(versionFields.get(ver[1]!), ["limits", "compatibility_date", "compatibility_flags"]), bindings: b.map((x: any) => (x.type === "secret_text" ? { type: x.type, name: x.name } : x)) } }) : fail(404, 10007, "no such version");
      }
      if (method === "GET" && rest === "/secrets") return workers.has(name!) ? ok([...secretsOf(name!).keys()].map((n) => ({ name: n, type: "secret_text" }))) : fail(404, 10007, "no worker");
      if (method === "PUT" && rest === "/secrets") {
        secretsOf(name!).set(call.json.name, call.json.text);
        return ok({ name: call.json.name });
      }
      const del = rest.match(/^\/secrets\/(.+)$/);
      if (method === "DELETE" && del) return secretsOf(name!).delete(del[1]!) ? ok(null) : fail(404, 10056, "no secret");
      if (method === "DELETE" && rest === "") {
        // Like the API (measured): a Worker that still consumes a queue is not deleted.
        if ([...queues.values()].some((q) => q.consumers.some((c) => c.script === name))) return fail(400, 10064, "the Worker is a queue consumer");
        if (!workers.delete(name!)) return fail(404, 10007, "no worker");
        provisioned.delete(name!);
        for (const k of [...nsIds.keys()]) if (k.startsWith(`${name}/`)) nsIds.delete(k);
        settings.delete(name!);
        secrets.delete(name!);
        return ok(null);
      }
      if (method === "GET" && rest === "/settings" && state.failSettings) return fail(403, 10000, "Authentication error");
      if (method === "GET" && rest === "/settings") {
        if (!workers.has(name!)) return fail(404, 10007, "no worker");
        // Like the API: plain bindings with their text, secrets by name only.
        const plain = (settings.get(name!)?.bindings ?? []).filter((b: any) => b.type !== "secret_text");
        // The latest uploaded version's fields, and the script's.
        const { observability: ob, ...now } = pick(settings.get(name!), [...VERSION_FIELDS, ...SCRIPT_FIELDS]);
        // Measured: no placement is `{}`, and a Worker with everything off shows no `observability`.
        const on = [ob, ob?.logs, ob?.traces].some((x) => x?.enabled);
        return ok({ placement: {}, ...now, ...(on ? { observability: ob } : {}), bindings: [...plain, ...[...secretsOf(name!).keys()].map((n) => ({ type: "secret_text", name: n }))] });
      }
      if (method === "PATCH" && rest === "/script-settings") {
        if (!workers.has(name!)) return fail(404, 10007, "no worker");
        if (state.failPatch) return fail(403, 10000, "Authentication error");
        settings.set(name!, { ...settings.get(name!), ...pick(call.json, SCRIPT_FIELDS) });
        return ok(pick(settings.get(name!), SCRIPT_FIELDS));
      }
      if (method === "PUT" && rest === "") {
        workers.add(name!);
        provisioned.set(name!, Object.keys(call.metadata?.exports ?? {}));
        for (const c of provisioned.get(name!)!) if (!nsIds.has(`${name}/${c}`)) nsIds.set(`${name}/${c}`, `ns-${++nsN}-${name}-${c}`);
        // Measured: one without `logpush` resets it. Tail consumers are taken to be the same, and an `observability` that is sent to replace the whole object.
        settings.set(name!, { ...pick(settings.get(name!), ["tags"]), logpush: false, tail_consumers: [], ...pick(call.metadata, [...VERSION_FIELDS, ...SCRIPT_FIELDS]) });
        for (const b of call.metadata?.bindings ?? []) if (b.type === "secret_text") secretsOf(name!).set(b.name, b.text);
        if (o.versions) deployNow(name!, [{ version_id: addVersion(name!, call.metadata?.bindings ?? [], call.metadata), percentage: 100 }]);
        return ok({ id: name });
      }
      if (method === "PUT" && rest === "/schedules") return ok({});
      if (method === "POST" && rest === "/subdomain") return ok({});
      if (method === "POST" && rest === "/versions") {
        // A version's secret_text bindings set those secrets (the others are kept: keep_bindings).
        for (const b of call.metadata?.bindings ?? []) if (b.type === "secret_text") secretsOf(name!).set(b.name, b.text);
        const made = { ...pick(call.metadata, VERSION_FIELDS), ...(state.dropLimits ? { limits: undefined } : {}) };
        settings.set(name!, { ...pick(settings.get(name!), SCRIPT_FIELDS), ...made });
        return ok({ id: o.versions ? addVersion(name!, call.metadata?.bindings ?? [], made) : "v1", resources: { script_runtime: pick(made, ["limits", "compatibility_date", "compatibility_flags"]) } });
      }
      if (method === "POST" && rest === "/deployments") {
        if (!o.versions) return ok({});
        if (state.failDeployments > 0) {
          state.failDeployments--;
          return fail(400, 10021, "deployment failed");
        }
        deployNow(name!, call.json.versions);
        return ok({ id: `d-${name}` });
      }
      if (method === "POST" && rest === "/tails") return ok({ id: "tail-1", url: "wss://tail.example/1", expires_at: "x" });
      if (method === "DELETE" && rest === "/tails/tail-1") return ok(null);
    }
    if (method === "GET" && path === "/workers/scripts") return ok([...workers].map((id) => ({ id })));
    if (method === "GET" && path.startsWith("/workers/durable_objects/namespaces"))
      return ok(o.namespaces ? [...provisioned].flatMap(([script, classes]) => classes.map((c) => ({ id: nsIds.get(`${script}/${c}`) ?? `${script}-${c}`, script, class: c }))) : []);
    if (method === "GET" && path === "/workers/subdomain") return ok({ subdomain: "acme" });
    if (method === "GET" && path === "/zones") return ok(url.searchParams.get("name") === "example.com" ? [{ id: "z1", name: "example.com" }] : []);
    if (method === "GET" && path === "/workers/domains") return ok(customDomains.filter((d) => d.zone_id === url.searchParams.get("zone_id")));
    if (method === "PUT" && path === "/workers/domains") {
      customDomains.push(call.json);
      return ok({ id: "cd1", ...call.json });
    }
    if (method === "GET" && path === "/zones/z1/workers/routes") return ok(routes);
    if (method === "GET" && path === "/queues") {
      const named = url.searchParams.get("name");
      const all = [...queues].filter(([n]) => named === null || n === named).map(([queue_name, q]) => ({ queue_id: q.id, queue_name }));
      const per = Number(url.searchParams.get("per_page") ?? 100);
      const page = Number(url.searchParams.get("page") ?? 1);
      const rows = all.slice((page - 1) * per, page * per);
      const total = all.length + (named === null ? queueState.extra : 0);
      return new Response(JSON.stringify({ success: true, errors: [], result: rows, result_info: { page, per_page: per, count: rows.length, total_count: total, total_pages: Math.max(1, Math.ceil(total / per)) } }), { status: 200 });
    }
    if (method === "POST" && path === "/queues") {
      if (queues.has(call.json.queue_name)) return fail(409, 11009, "queue name already taken");
      const id = `q-${++queueState.n}`;
      queues.set(call.json.queue_name, { id, consumers: [], backlog: 0 });
      return ok({ queue_id: id, queue_name: call.json.queue_name });
    }
    const Q = path.match(/^\/queues\/([^/]+)(\/consumers(?:\/([^/]+))?|\/metrics)?$/);
    if (Q) {
      const q = queueById(Q[1]!);
      if (!q) return fail(404, 11000, "queue not found");
      const [qname, qs] = q;
      if (method === "GET" && Q[2] === "/metrics") return ok({ backlog_count: qs.backlog, backlog_bytes: qs.backlog * 100, oldest_message_timestamp_ms: qs.backlog ? 1 : 0 });
      // Like the API: a Worker consumer's script is `script_name`; an http_pull consumer has none.
      if (method === "GET" && Q[2] === "/consumers")
        return ok(qs.consumers.map((c) => ({ consumer_id: c.consumer_id, queue_name: qname, type: c.type ?? "worker", ...(c.script ? { script_name: c.script } : {}), settings: c.settings })));
      if (method === "POST" && Q[2] === "/consumers") {
        if (queueState.race.delete(qname)) qs.consumers.push({ consumer_id: `c-${qname}-race`, script: call.json.script_name, settings: call.json.settings });
        if (qs.consumers.length) return fail(400, 11001, "queue already has a consumer");
        qs.consumers.push({ consumer_id: `c-${qname}`, script: call.json.script_name, settings: call.json.settings });
        return ok({});
      }
      if (method === "DELETE" && Q[3]) {
        const before = qs.consumers.length;
        qs.consumers = qs.consumers.filter((c) => c.consumer_id !== Q[3]);
        return qs.consumers.length < before ? ok({}) : fail(404, 11000, "consumer not found");
      }
      if (method === "DELETE" && !Q[2]) {
        if (queueState.failDelete.has(qname)) return fail(400, 10013, "internal error");
        // A queue that still has a consumer is not deleted (the CLI detaches first).
        if (qs.consumers.length) return fail(400, 11005, "the queue still has consumers");
        queues.delete(qname);
        return ok({});
      }
    }
    // R2 buckets: only the ones a test or a deploy created exist (destroy's files cleanup finds none).
    if (method === "DELETE" && path.startsWith("/event_notifications/r2/")) return ok(null);
    const B = path.match(/^\/r2\/buckets\/([^/]+)$/);
    if (B && method === "GET") return r2.buckets.has(B[1]!) ? ok({ name: B[1] }) : fail(404, 10006, "The specified bucket does not exist.");
    // Objects: a page after `cursor` (the last key before it); a bulk delete of 1 to 1000 keys, where one that is not there makes `success` false.
    const O = path.match(/^\/r2\/buckets\/([^/]+)\/objects$/);
    if (O) {
      if (!r2.buckets.has(O[1]!)) return fail(404, 10006, "The specified bucket does not exist.");
      const held = r2.objects.get(O[1]!) ?? new Set<string>();
      const refused = r2.refuse?.(method, method === "DELETE" ? call.json : []);
      if (refused) return refused;
      if (method === "GET") {
        const size = Math.min(r2.page, Number(url.searchParams.get("per_page") ?? 20));
        const after = Buffer.from(url.searchParams.get("cursor") ?? "", "base64").toString();
        const rest = [...held].sort().filter((k) => k > after);
        const page = rest.slice(0, size);
        const more = rest.length > size;
        return new Response(JSON.stringify({ success: true, errors: [], result: page.map((key) => ({ key, size: 1 })), result_info: { per_page: size, is_truncated: more, ...(more ? { cursor: Buffer.from(page.at(-1)!).toString("base64") } : {}) } }));
      }
      if (method === "DELETE") {
        if (!Array.isArray(call.json) || !call.json.length || call.json.length > 1000) return fail(400, 10001, "1 to 1000 keys");
        const missing = (call.json as string[]).filter((k) => !held.delete(k));
        return missing.length ? new Response(JSON.stringify({ success: false, errors: missing.map(() => ({ code: 10007, message: "The specified key does not exist." })), result: null }), { status: 200 }) : ok(call.json.map((key: string) => ({ key })));
      }
    }
    if (B && method === "DELETE" && r2.objects.get(B[1]!)?.size) return fail(409, 10008, `The bucket you tried to delete (${B[1]}) is not empty (account acc).`);
    if (B && method === "DELETE") return r2.buckets.delete(B[1]!) ? ok(null) : fail(404, 10006, "The specified bucket does not exist.");
    if (method === "POST" && path === "/r2/buckets") {
      if (r2.disabled) return fail(403, 10042, "Please enable R2 through the Cloudflare Dashboard.");
      if (r2.buckets.has(call.json.name)) return fail(409, 10004, "The bucket you tried to create already exists, and you own it.");
      r2.buckets.add(call.json.name);
      return ok({ name: call.json.name });
    }
    // Nothing else provisioned (destroy looks for these).
    if (method === "GET" && (path.startsWith("/vectorize/") || path.startsWith("/ai-search/") || path.startsWith("/autorag/"))) return ok([]);
    if (method === "GET" && path === "/access/organizations") return access.team ? ok({ auth_domain: access.team }) : fail(404, 12130, "no organization");
    if (method === "GET" && path === "/access/apps") return ok(access.apps);
    if (method === "POST" && path === "/access/apps") {
      const app = { id: `app-${access.apps.length + 1}`, aud: `aud-${access.apps.length + 1}`, domain: call.json.domain, name: call.json.name };
      access.apps.push(app);
      return ok(app);
    }
    if (method === "POST" && /^\/access\/apps\/[^/]+\/policies$/.test(path)) return ok({ id: "pol-1" });
    return fail(400, 1, `unexpected ${method} ${path}`);
  }) as typeof fetch;
  const client = new CfClient({ accountId: "acc", token: "t", fetch: fetchImpl, sleep: async () => {} });
  return {
    client, calls, dbs, workers, customDomains, fetchImpl, secrets, secretsOf, settings, access, queues, queueState, versionsOf, versionFields, versionSecrets, deployments, history, deleted, deployNow, addVersion, clock, nsIds, r2,
    get failSettings() { return state.failSettings; },
    set failSettings(v: boolean) { state.failSettings = v; },
    /** `PATCH .../script-settings` is refused. */
    set failPatch(v: boolean) { state.failPatch = v; },
    /** A version upload whose `limits` Cloudflare leaves out. */
    set dropLimits(v: boolean) { state.dropLimits = v; },
    get failDeployments() { return state.failDeployments; },
    set failDeployments(v: number) { state.failDeployments = v; },
    /** With `versions`: time passes for `worker`: each of its deployments is `ms` older. */
    ageDeployments(worker: string, ms: number) {
      const h = history.get(worker);
      if (!h?.length) throw new Error(`no deployment of ${worker}`);
      for (const d of h) d.created_on -= ms;
    },
  };
}

