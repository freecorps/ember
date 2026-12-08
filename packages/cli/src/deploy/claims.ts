// `ember deploy`'s claims version check (docs/design/auth-refresh.md §2.6, D-b22): with `ember.refresh` mode "worker",
// the deployed Auth DO's status (`GET /api/_ember/auth/status`) says what a changed `claimsVersion` would do before
// anything is uploaded. Warnings only: a bump is the app's call, the DO logs the same at its boot.
import { apiUrl } from "../secure-url.ts";

/** What `authRefreshOptions` of `@freecorps/ember-auth` answers for the config being deployed. */
export type RefreshDeployOptions = { claimsVersion: string; claimsRollout: number | "auto" };

/** Renewals per second a bump may add (D-b19), as the DO's `ROLLOUT_RATE`. */
const ROLLOUT_RATE = 150;

type Status = {
  ok?: boolean;
  claimsVersion?: { cv?: unknown; previousOpen?: unknown };
  sessions?: unknown;
  reconfirmRate?: unknown;
  beyondSupportedScale?: unknown;
};

/** The lines `ember deploy` prints: a claimsRollout too short for the live sessions, a third bump, D-b22's scale. */
export async function claimsVersionWarnings(o: { url: string; adminToken: string; refresh: RefreshDeployOptions; fetch?: typeof fetch }): Promise<string[]> {
  let body: Status;
  try {
    const r = await (o.fetch ?? fetch)(apiUrl(o.url, "/api/_ember/auth/status"), { headers: { authorization: `Bearer ${o.adminToken}` } });
    body = (await r.json().catch(() => ({}))) as Status;
    if (!r.ok || !body.ok) return [`warning: auth claimsVersion not checked (GET /api/_ember/auth/status answered HTTP ${r.status})`];
  } catch (e) {
    return [`warning: auth claimsVersion not checked (GET /api/_ember/auth/status failed: ${(e as Error).message})`];
  }
  const out: string[] = [];
  const cv = body.claimsVersion?.cv;
  // An older auth package or a DO that does not serve the mode yet reports no record: nothing to compare.
  if (typeof cv === "string" && cv !== o.refresh.claimsVersion) {
    const n = typeof body.sessions === "number" ? body.sessions : null;
    const w = o.refresh.claimsRollout;
    if (w !== "auto" && n !== null && w < Math.ceil((n * 1000) / ROLLOUT_RATE)) {
      out.push(
        `warning: auth claimsVersion ${cv} → ${o.refresh.claimsVersion} with claimsRollout ${w} ms: ${n} live sessions renew at the Auth DO within it, ` +
          `more than ${ROLLOUT_RATE}/s on top of the steady load (docs/design/auth-refresh.md §6.3); "auto" spreads them at ${ROLLOUT_RATE}/s`,
      );
    }
    if (body.claimsVersion?.previousOpen === true) {
      out.push(
        `warning: auth claimsVersion ${cv} → ${o.refresh.claimsVersion} while the rollout before ${cv} is still open: the grants still on the oldest ` +
          "version whose turn has not come renew at the Auth DO at once (docs/design/auth-refresh.md §2.6)",
      );
    }
  }
  if (body.beyondSupportedScale === true) {
    const rate = typeof body.reconfirmRate === "number" ? body.reconfirmRate.toFixed(1) : "?";
    out.push(`warning: auth reconfirmation renewals at ${rate}/s, beyond the supported scale of Worker refresh (240/s, docs/design/auth-refresh.md D-b22): raise ember.refresh.reconfirmAfter`);
  }
  return out;
}
