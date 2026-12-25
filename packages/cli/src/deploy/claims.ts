// `ember deploy`'s claims version check (docs/design/auth-refresh.md §2.6, D-b22): with `ember.refresh` mode "worker",
// the deployed Auth DO's status (`GET /api/_ember/auth/status`) says what a changed `claimsVersion` would do before
// anything is uploaded. Warnings only: a bump is the app's call, the DO logs the same at its boot.
import { apiUrl, checkCredentialUrl } from "../secure-url.ts";
import { directFetch } from "../direct-fetch.ts";

/**
 * What `authRefreshOptions` of `@freecorps/ember-auth` answers for the config being deployed: `claimsRollout` in
 * milliseconds (or "auto"); `getSession` and `ignoreColumns` from an auth package with #217 Q12.
 */
export type RefreshDeployOptions = {
  claimsVersion: string;
  claimsRollout: number | "auto";
  getSession?: { on: boolean; why?: string; hooks?: string[] };
  ignoreColumns?: { user?: string[]; session?: string[] };
};

/**
 * The `~b<bv>` suffix Q12 folds into the claims version (docs/design/get-session-worker.md G11): `bv` is 22 base64url
 * characters, then the Auth DO's epoch when it has one (`.<epoch>`: Q12 back on retired older bodies, D-70).
 */
const BODY_VERSION = /~b[A-Za-z0-9_-]{22}(?:\.[1-9]\d*)?$/;
/** The DO's cv without its epoch: what the config computes. */
const withoutEpoch = (cv: string) => cv.replace(/(~b[A-Za-z0-9_-]{22})\.[1-9]\d*$/, "$1");
const withoutBodyVersion = (cv: string) => cv.replace(BODY_VERSION, "");
const hasBodyVersion = (cv: string) => BODY_VERSION.test(cv);

/**
 * What `ember deploy` prints of `/get-session` for every deploy in mode "worker" (docs/design/get-session-worker.md G8,
 * §4): served by the Worker or not and why, the app hooks an opt-in skips, and the columns that stay stale in its answer.
 */
export function getSessionLines(refresh: RefreshDeployOptions): string[] {
  const g = refresh.getSession;
  if (!g) return [];
  if (!g.on) return [`auth /get-session: answered by the Auth DO, one call each (${g.why ?? "off"})`];
  const out = [
    g.hooks?.length
      ? `auth /get-session: served in the Worker; the app's ${g.hooks.join(" and ")} run only on the Auth DO's answers of /get-session (ember.refresh.getSession: true)`
      : "auth /get-session: served in the Worker",
  ];
  const cols = [...(refresh.ignoreColumns?.user ?? []).map((c) => `user.${c}`), ...(refresh.ignoreColumns?.session ?? []).map((c) => `session.${c}`)];
  if (cols.length) {
    out.push(`auth /get-session: ignoreColumns ${cols.join(", ")} can be stale in its answer up to reconfirmAfter (docs/design/get-session-worker.md §3.2)`);
  }
  return out;
}

/** Renewals per second a bump may add (D-b19), as the DO's `ROLLOUT_RATE`. */
const ROLLOUT_RATE = 150;

type Status = {
  ok?: boolean;
  claimsVersion?: { cv?: unknown; previousOpen?: unknown };
  sessions?: unknown;
  reconfirmRate?: unknown;
  beyondSupportedScale?: unknown;
  /** #217 Q12: the Auth DO's effective `/get-session` state (an older one reports none). */
  getSession?: { on?: unknown; why?: unknown };
  /** N Auth shards (#217 c6a): each shard's line, and the ones that did not answer (then no tier-wide sums). */
  shards?: Array<{ shard?: unknown; claimsVersion?: { cv?: unknown }; sessions?: unknown; reconfirmRate?: unknown; beyondSupportedScale?: unknown }>;
  missingShards?: Array<{ shard?: unknown }>;
};

/** The lines `ember deploy` prints: a claimsRollout too short for the live sessions, a third bump, D-b22's scale. */
export async function claimsVersionWarnings(o: { url: string; adminToken: string; refresh: RefreshDeployOptions; fetch?: typeof fetch; env?: string }): Promise<string[]> {
  let body: Status;
  try {
    // The admin token goes only to https (http only to this machine) (CWE-319): a refused URL is a "not checked".
    const r = await directFetch(o.fetch)(apiUrl(checkCredentialUrl(o.url), "/api/_ember/auth/status"), { headers: { authorization: `Bearer ${o.adminToken}`, ...(o.env ? { "x-ember-env": o.env } : {}) } });
    body = (await r.json().catch(() => ({}))) as Status;
    if (!r.ok || !body.ok) return [`warning: auth claimsVersion not checked (GET /api/_ember/auth/status answered HTTP ${r.status})`];
  } catch (e) {
    return [`warning: auth claimsVersion not checked (GET /api/_ember/auth/status failed: ${(e as Error).message})`];
  }
  const out: string[] = [];
  // N Auth shards (review A m-3 on #415): the record is the lowest answering shard's; say what these lines did not see.
  // With one missing the tier has no sums: the lines below are the answering shards' (re-check B m-B2).
  const missing = Array.isArray(body.missingShards) ? body.missingShards.map((m) => String(m.shard)) : [];
  const lines = Array.isArray(body.shards) ? body.shards : [];
  if (missing.length) {
    out.push(
      `warning: auth claimsVersion checked on ${lines.length} of ${lines.length + missing.length} Auth shards: ${missing.map((k) => `shard ${k}`).join(", ")} did not answer. ` +
        "The lines below are the answering shards' (the busiest one's live sessions, their scale each); the missing shards' claims version, rollout, sessions and scale were not checked",
    );
  }
  const cvs = (Array.isArray(body.shards) ? body.shards : []).flatMap((l) => (typeof l.claimsVersion?.cv === "string" ? [{ shard: String(l.shard), cv: l.claimsVersion.cv }] : []));
  if (new Set(cvs.map((c) => c.cv)).size > 1) {
    out.push(`warning: Auth shards report different claims versions (${cvs.map((c) => `shard ${c.shard}: ${c.cv}`).join("; ")}): a boot in progress or a shard on another build; compared against the lowest answering shard's`);
  }
  const cv = body.claimsVersion?.cv;
  // Q12 asked for, but the deployed Auth DO's boot turns it off (Better Auth's resolved options, a plugin's `init`,
  // which the build cannot see): the DO records its claims version without the `~b` suffix on every boot, so that is
  // what this config gives too. Compared with the suffix, every deploy would read as "turned on" (Gitar on #364).
  const g = body.getSession;
  const doOff = o.refresh.getSession?.on !== false && hasBodyVersion(o.refresh.claimsVersion) && g?.on === false && typeof g.why === "string" ? g.why : null;
  if (doOff) {
    out.push(
      `auth /get-session: Q12 requested; the Auth DO turns it off: ${doOff}. Every /get-session takes the Auth DO, one call each; ` +
        "if this deploy removes the cause, the Auth DO turns it on at its boot (docs/design/get-session-worker.md, Q12 as built, q12-16)",
    );
  }
  const expected = doOff ? withoutBodyVersion(o.refresh.claimsVersion) : o.refresh.claimsVersion;
  // An older auth package or a DO that does not serve the mode yet reports no record: nothing to compare. An unchanged
  // version makes no new one: no rollout to size and no third version, so `previousOpen` matters only for a bump.
  if (typeof cv === "string" && withoutEpoch(cv) !== expected) {
    // At N > 1 each Auth shard rolls its own sessions out at ROLLOUT_RATE (§7.2, c6a-6): the busiest shard's are measured.
    const top = lines.filter((l) => typeof l.sessions === "number").reduce<(typeof lines)[number] | null>((a, l) => (a && (a.sessions as number) >= (l.sessions as number) ? a : l), null);
    const n = lines.length ? ((top?.sessions as number | undefined) ?? null) : typeof body.sessions === "number" ? body.sessions : null;
    // Both sides in ms: claimsRollout against ceil(n · 1000 / ROLLOUT_RATE), the time n live sessions take at that rate.
    const w = o.refresh.claimsRollout;
    // Q12 turned on or off adds or drops only the `~b` suffix: the Auth DO takes no rollout for it (W null, G11).
    const toggled = withoutBodyVersion(cv) === withoutBodyVersion(expected) && hasBodyVersion(cv) !== hasBodyVersion(expected);
    if (toggled && hasBodyVersion(cv)) {
      out.push(`auth claimsVersion ${cv} → ${expected}: /get-session served in the Worker turned off, no rollout (grants renew at their reconfirmation)`);
    } else if (toggled) {
      out.push(
        `auth claimsVersion ${cv} → ${expected}: /get-session served in the Worker turned on, no rollout (grants renew at their reconfirmation), ` +
          "unless it was last on within reconfirmAfter: then every grant renews at the Auth DO at once, so no body from before is served (docs/design/get-session-worker.md, Q12 as built, q12-2)",
      );
    } else if (hasBodyVersion(cv) && hasBodyVersion(expected) && withoutBodyVersion(cv) === withoutBodyVersion(expected)) {
      out.push(
        `auth claimsVersion ${cv} → ${expected}: /get-session's output changed; if it hides a field, every grant renews at the Auth DO at once, ` +
          "not spread (docs/design/get-session-worker.md G11): ship such a change off-peak",
      );
    }
    if (!toggled && w !== "auto" && n !== null && w < Math.ceil((n * 1000) / ROLLOUT_RATE)) {
      out.push(
        `warning: auth claimsVersion ${cv} → ${expected} with claimsRollout ${w} ms: ${n} live sessions ${top ? `on Auth shard ${String(top.shard)} (the busiest${missing.length ? " of those that answered" : ""}; each shard renews its own) renew at that shard` : "renew at the Auth DO"} within it, ` +
          `more than ${ROLLOUT_RATE}/s on top of the steady load (docs/design/auth-refresh.md §6.3); "auto" spreads them at ${ROLLOUT_RATE}/s`,
      );
    }
    if (body.claimsVersion?.previousOpen === true) {
      out.push(
        `warning: auth claimsVersion ${cv} → ${expected} while the rollout before ${cv} is still open: the grants still on the oldest ` +
          "version whose turn has not come renew at the Auth DO at once (docs/design/auth-refresh.md §2.6)",
      );
    }
  }
  const scale = (where: string, r: unknown) =>
    `warning: auth reconfirmation renewals${where} at ${typeof r === "number" ? r.toFixed(1) : "?"}/s, beyond the supported scale of Worker refresh (240/s, docs/design/auth-refresh.md D-b22): raise ember.refresh.reconfirmAfter`;
  if (body.beyondSupportedScale === true) out.push(scale("", body.reconfirmRate));
  else if (missing.length) for (const l of lines) if (l.beyondSupportedScale === true) out.push(scale(` on Auth shard ${String(l.shard)}`, l.reconfirmRate));
  return out;
}
