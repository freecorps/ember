/**
 * The SSO domain index on every Auth shard (docs/design/auth-sharding.md §5.5, #217 c5b4, D-99): which providers a
 * domain may name, so `@better-auth/sso`'s lookups by domain (the start's exact lookup and its subdomain scan, the
 * verified-domain assignment on every social callback) read no other shard to find their candidates.
 *
 * - **Rows** `(key, pid, home, raw, walk, at, seq)`: one per domain entry of a provider, as sso's own
 *   `parseProviderDomains` reads its `domain` (a comma list, each entry through tldts' `getHostname`), `walk = 1`; a
 *   provider whose domain does not parse never matches sso's `domainMatches`, so it has one row under its trimmed,
 *   lowercased value with `walk = 0`, for the exact lookup only. `raw` is the stored `domain`, which the exact lookup
 *   compares as SQL `=` does. No secret: the provider row stays on its home.
 * - **Order** `(at, home, seq)`: N = 1 answers in rowid order (no `ORDER BY` without `sortBy`), a provider's insertion,
 *   which an update keeps. `at` is the commit time on the home, never below the home's latest; `seq` counts there.
 * - **Writes**, on the provider's home, in the row's transaction: the adapter's `prepareWrite` step (`step`) replaces
 *   the provider's rows here and queues one `ssoSet` with them to every other shard; a delete trigger queues the empty
 *   set. Each receiver, sso configured there or not, replaces the provider's rows (`applySsoSet`), never refusing them: one writer per provider, one FIFO
 *   per pair. The rows are hints: the router reads the truth at the home by id (`router.ts`).
 * - **The parser** is `tldts-core`'s `parseImpl` at its hostname step, what tldts' `getHostname` runs (sso's), loaded
 *   only when a provider is written or read by domain (`hostnames`).
 */
import type { SqlLike, TableSpec } from "../ddl.ts";
import { enqueue, QUEUE_TABLE, SQL_NOW_MS, type QueueMsg } from "./queues.ts";

export const SSO_INDEX = "_ember_auth_sso_domains";
/** The queue message that replaces one provider's rows on a shard. */
export const SSO_SET = "ssoSet";
/** sso's provider columns that hold secrets (its OIDC client secret, its SAML keys): never read for a provider sso does not pick. */
export const SSO_SECRETS: ReadonlySet<string> = new Set(["oidcConfig", "samlConfig"]);

export type Hostname = (s: string) => string | null;
let loaded: Promise<Hostname> | null = null;
/**
 * tldts' `getHostname` (its `parseImpl` at step 0, `FLAG.HOSTNAME`, which never looks a suffix up), loaded once; a
 * failed load is not kept (the next call loads again). `load`: a test seam.
 */
export const hostnames = (load = () => import("tldts-core")): Promise<Hostname> =>
  (loaded ??= load().then(
    ({ parseImpl, getEmptyResult }) => (s: string) => parseImpl(s, 0, () => undefined, {}, getEmptyResult()).hostname,
    (e: unknown) => {
      loaded = null;
      throw e;
    },
  ));

/** sso 1.7.28's `parseProviderDomains`: every entry's hostname, lowercased, deduplicated; null when one does not parse. */
export function providerDomains(hn: Hostname, domain: string): string[] | null {
  const entries = domain.split(",").map((e) => e.trim()).filter(Boolean);
  if (!entries.length) return null;
  const out = new Set<string>();
  for (const e of entries) {
    const d = hn(e)?.toLowerCase();
    if (!d) return null;
    out.add(d);
  }
  return [...out];
}
/** sso's `domainMatches(search, domain)`. */
export function domainMatches(hn: Hostname, search: string, domain: string): boolean {
  const s = search.trim().toLowerCase();
  const ds = providerDomains(hn, domain);
  return !!s && !!ds && ds.some((d) => s === d || s.endsWith(`.${d}`));
}
/** sso's `getEmailDomain`: the one domain of a canonical email, or null. */
export function emailDomain(hn: Hostname, email: string): string | null {
  const parts = email.trim().toLowerCase().split("@");
  if (parts.length !== 2 || !parts[0] || !parts[1] || /[/\\:]/.test(parts[1])) return null;
  const ds = providerDomains(hn, parts[1]);
  return ds?.length === 1 ? ds[0]! : null;
}
/** The keys a provider's `raw` domain is found under, and whether `domainMatches` can ever match it. */
const entriesOf = (hn: Hostname, raw: string) => {
  const ds = providerDomains(hn, raw);
  return ds ? { keys: ds, walk: 1 } : { keys: [raw.trim().toLowerCase()], walk: 0 };
};
/** The key under which every provider whose `domain` is exactly `v` has a row. */
export const exactKey = (hn: Hostname, v: string): string => entriesOf(hn, v).keys[0]!;
/**
 * The keys `domainMatches(search, ·)` can match: the search itself and what follows each of its dots (`eu.acme.com`:
 * `eu.acme.com`, `acme.com`, `com`). None for an empty search.
 */
export function suffixes(search: string): string[] {
  const s = search.trim().toLowerCase();
  if (!s) return [];
  const out = [s];
  for (let i = s.indexOf("."); i !== -1; i = s.indexOf(".", i + 1)) out.push(s.slice(i + 1));
  return [...new Set(out)];
}

/** One provider found by the index, a hint. */
export interface SsoCandidate {
  pid: string;
  home: number;
  raw: string;
}

export type SsoIndex = ReturnType<typeof createSsoIndex>;
/**
 * Test seams, seeded bugs of the index (#407 m-3): `sso-no-seq` orders one home's providers of one instant by id, not
 * `seq`; `sso-clock` takes `at` from the home's clock alone, which may go back.
 */
export type SsoIndexSeed = "sso-no-seq" | "sso-clock";

/** The index's table, on every Auth shard with a layout, sso or not (a shard without sso still applies its sets). */
export const SSO_INDEX_DDL = [
  `CREATE TABLE IF NOT EXISTS "${SSO_INDEX}" ("key" TEXT NOT NULL, "pid" TEXT NOT NULL, "home" INTEGER NOT NULL, "raw" TEXT NOT NULL, "walk" INTEGER NOT NULL, "at" INTEGER NOT NULL, "seq" INTEGER NOT NULL, PRIMARY KEY ("key", "pid")) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS "${SSO_INDEX}_pid" ON "${SSO_INDEX}" ("pid")`,
];
/** A queue message of the index (false for another kind): it replaces one provider's rows, never refused (one writer, one FIFO per pair). */
export function applySsoSet(sql: SqlLike, msg: QueueMsg): boolean {
  if (msg.t !== SSO_SET) return false;
  sql.exec(`DELETE FROM "${SSO_INDEX}" WHERE "pid" = ?`, String(msg.p));
  for (const k of msg.k as string[]) {
    sql.exec(`INSERT INTO "${SSO_INDEX}" ("key", "pid", "home", "raw", "walk", "at", "seq") VALUES (?, ?, ?, ?, ?, ?, ?)`, k, String(msg.p), Number(msg.h), String(msg.r), Number(msg.w), Number(msg.a), Number(msg.s));
  }
  return true;
}

/** The index of one Auth shard; null without sso's `ssoProvider` table. */
export function createSsoIndex(h: { sql: SqlLike; n: number; self: number; specs: readonly TableSpec[]; now(): number; seeded?: SsoIndexSeed | undefined }) {
  const { sql, n, self } = h;
  const spec = h.specs.find((t) => t.key === "ssoProvider");
  const col = (f: string) => spec?.columns.find((c) => c.field === f)?.name;
  const [id, domain] = [col("id") ?? "id", col("domain")];
  if (!spec || !domain) return null;
  const q = (s: string) => `"${s.replaceAll('"', '""')}"`;
  const others = [...Array(n).keys()].filter((k) => k !== self);
  const posted = `SELECT RAISE(ABORT, 'AuthSsoIndex: an ssoProvider domain written without its index rows') WHERE NOT EXISTS (SELECT 1 FROM "${SSO_INDEX}" WHERE "pid" = NEW.${q(id)} AND "home" = ${self} AND "raw" IS NEW.${q(domain)});`;
  return {
    table: spec.name,
    domain,
    /** sso's provider fields without its secrets: what a provider sso does not pick is read with. */
    secretless: spec.columns.map((c) => c.field).filter((f) => !SSO_SECRETS.has(f)),
    /** The index's triggers (idempotent): the delete's empty set to every other shard, and the backstops. */
    ddl: (): string[] => [
      ...(
        [
          ["d", `AFTER DELETE ON ${q(spec.name)} BEGIN DELETE FROM "${SSO_INDEX}" WHERE "pid" = OLD.${q(id)}; INSERT INTO "${QUEUE_TABLE}" ("target", "msg", "at") SELECT "value", json_object('t', '${SSO_SET}', 'p', OLD.${q(id)}, 'h', ${self}, 'k', json('[]')), ${SQL_NOW_MS} FROM json_each('${JSON.stringify(others)}'); END`],
          ["i", `AFTER INSERT ON ${q(spec.name)} BEGIN ${posted} END`],
          ["u", `AFTER UPDATE OF ${q(domain)} ON ${q(spec.name)} WHEN NEW.${q(domain)} IS NOT OLD.${q(domain)} BEGIN ${posted} END`],
        ] as const
      ).flatMap(([s, body]) => [`DROP TRIGGER IF EXISTS "_ember_auth_sso_${s}"`, `CREATE TRIGGER "_ember_auth_sso_${s}" ${body}`]),
      // The removed `ssoDomain` kind's commit triggers (`directoryTriggersDDL`), which would refuse every domain unbound.
      ...["i", "u", "d", "r"].map((s) => `DROP TRIGGER IF EXISTS "_ember_auth_dir_ssoDomain_${spec.name.replace(/[^A-Za-z0-9_]/g, "_")}_${s}"`),
    ],
    /**
     * The adapter's step for a write of `row` (physical columns) to the provider table that sets its domain (a create,
     * or an update changing it): synchronous, in the write's transaction. Null for any other write.
     */
    async step(table: string, row: Record<string, unknown>, prev?: Record<string, unknown>): Promise<(() => void) | null> {
      const raw = row[domain];
      if (table !== spec.name || typeof raw !== "string" || (prev && prev[domain] === raw) || row[id] === undefined || row[id] === null) return null;
      const hn = await hostnames();
      return () => {
        const pid = String(row[id]);
        const now = h.now();
        const kept = sql.exec(`SELECT "at", "seq" FROM "${SSO_INDEX}" WHERE "pid" = ? AND "home" = ? LIMIT 1`, pid, self).toArray()[0];
        const top = sql.exec(`SELECT MAX("at") AS "a", MAX("seq") AS "s" FROM "${SSO_INDEX}" WHERE "home" = ?`, self).toArray()[0];
        const at = kept ? Number(kept.at) : h.seeded === "sso-clock" ? now : Math.max(now, Number(top?.a ?? 0));
        const seq = kept ? Number(kept.seq) : Number(top?.s ?? 0) + 1;
        const { keys, walk } = entriesOf(hn, raw);
        const msg = { t: SSO_SET, p: pid, h: self, r: raw, w: walk, a: at, s: seq, k: keys };
        applySsoSet(sql, msg);
        for (const k of others) enqueue(sql, k, msg, now);
      };
    },
    /** The providers under `keys` (only those `domainMatches` can match, with `walk`), once each, in N = 1's order. */
    candidates(keys: readonly string[], walk: boolean): SsoCandidate[] {
      if (!keys.length) return [];
      return sql
        .exec(
          `SELECT "pid", MIN("home") AS "home", MIN("raw") AS "raw" FROM "${SSO_INDEX}" WHERE "key" IN (${keys.map(() => "?").join(", ")})${walk ? ` AND "walk" = 1` : ""} GROUP BY "pid" ORDER BY MIN("at"), MIN("home"), ${h.seeded === "sso-no-seq" ? "" : `MIN("seq"), `}"pid"`,
          ...keys,
        )
        .toArray()
        .map((r) => ({ pid: String(r.pid), home: Number(r.home), raw: String(r.raw) }));
    },
  };
}
