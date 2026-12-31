/**
 * #217 c3b in workerd (docs/design/auth-sharding.md §4.2, §18 row c3b): the re-run on 2 real Auth shards of
 * `AUTH_RERUN` (test/worker.ts: the test config with organization teams and SSO).
 *
 * - two shards reserving on each other under load, no stall: sign-ups on each shard whose email's directory shard is
 *   the other, all at once, with the same emails signed up on both shards at the same time for some of them; every
 *   request answers, each email has one user;
 * - IdP-initiated SAML for an existing user homed on the other shard signs in (moved from c3a, D-76): the account linked
 *   on the user's home, written first (D-77), the session there;
 * - accept-invitation to a team, on the organization's shard, for a user homed on the other: the session's active
 *   organization and team are set (moved from c3a, review A-3 on #374).
 *
 * Concurrency is driven explicitly (`Promise.all`); nothing here depends on timing: under the load, no wait of a shard on
 * the other ends by the clock (`RERUN_DEADLINE`), and one that never ends is named (`answered`).
 */
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { importPlaceKey, place, shardOf } from "../src/routing.ts";
import { uncountedAuthStub } from "../src/stub.ts";
import type { AuthRpc } from "../src/worker.ts";
import { ORIGIN } from "./helpers.ts";
import SAML_CERT from "./plugins/fixtures/saml-idp.crt?raw";
import SAML_KEY from "./plugins/fixtures/saml-idp.key?raw";
import { RERUN_DEADLINE, RERUN_PLACE_KEY, RERUN_SSO, RERUN_TRANSACTIONS } from "./worker.ts";

const N = 2;
const PASSWORD = "password-123456";
const bindings = env as unknown as Record<string, unknown>;
const stub = (k: number) => uncountedAuthStub<AuthRpc & DurableObjectStub>(bindings, "AUTH_RERUN", "auth", { shard: k });
const sql = <T = Record<string, unknown>>(k: number, q: string, ...params: unknown[]): Promise<T[]> =>
  runInDurableObject(stub(k), (_i, state) => state.storage.sql.exec(q, ...params).toArray() as T[]);
const dirOf = async (kind: string, key: string) => (await place(await importPlaceKey(RERUN_PLACE_KEY), `${kind}:${key}`)) % N;
/** The first `make(i)` whose directory shard for `kind` is `d` (deterministic: the place key is fixed). */
async function drawAt(kind: string, d: number, make: (i: number) => string, from = 0): Promise<string> {
  for (let i = from; i < from + 256; i++) if ((await dirOf(kind, make(i))) === d) return make(i);
  throw new Error(`rerun.test: no ${kind} among 256 candidates has its directory shard at ${d} (check RERUN_PLACE_KEY and N)`);
}

/** A browser whose requests reach shard `k` directly (as the Worker routes them there), with its own cookie jar. */
class Browser {
  jar = new Map<string, string>();
  async req(k: number, path: string, o: { body?: unknown; form?: Record<string, string> } = {}) {
    const headers = new Headers({ origin: ORIGIN });
    if (this.jar.size) headers.set("cookie", [...this.jar].map(([n, v]) => `${n}=${v}`).join("; "));
    let body: string | null = null;
    if (o.form) {
      headers.set("content-type", "application/x-www-form-urlencoded");
      body = new URLSearchParams(o.form).toString();
    } else if (o.body !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(o.body);
    }
    const res = await stub(k).handle(new Request(`${ORIGIN}/api/auth${path}`, { method: body === null ? "GET" : "POST", headers, body, redirect: "manual" }));
    for (const sc of res.headers.getSetCookie()) {
      const [pair = "", ...attrs] = sc.split(";");
      const i = pair.indexOf("=");
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      if (value === "" || attrs.some((a) => /max-age=0/i.test(a.trim()))) this.jar.delete(name);
      else this.jar.set(name, value);
    }
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, location: res.headers.get("location"), text, json };
  }
  async ok(k: number, path: string, o: Parameters<Browser["req"]>[2] = {}) {
    const r = await this.req(k, path, o);
    expect(r.status, `${path}: ${r.text}`).toBeLessThan(400);
    return r;
  }
}

/** Every request with its answer; a guard against a stall, which says who still waits. */
async function answered<R extends { k: number; e: string }, A>(requests: R[], send: (r: R) => Promise<A>): Promise<Array<R & A>> {
  const waiting = new Set(requests);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`the shards stalled: no answer to ${[...waiting].map((r) => `${r.e} on ${r.k}`).join(", ")}`)), 45_000)));
  const all = Promise.all(requests.map(async (r) => ({ ...r, ...(await send(r).finally(() => waiting.delete(r))) })));
  return Promise.race([all, stalled]).finally(() => clearTimeout(timer));
}

afterEach(() => {
  delete RERUN_DEADLINE.of;
});

describe("the re-run on 2 Auth shards (#217 c3b)", () => {
  it("two shards reserving on each other under load: every SAML sign-in re-runs and commits, every sign-up commits, a duplicate answers 422, never 503, one user per email", async () => {
    const K = 12;
    const S = 6;
    // Sign-ups (their emails pre-reserved from the body, c2: one run each): shard 0's reserve on shard 1 and shard 1's
    // on shard 0, four emails signed up on both at once.
    const on0 = await Promise.all(Array.from({ length: K }, (_, i) => drawAt("email", 1, (j) => `load-a${i}-${j}@rerun.test`)));
    const on1 = await Promise.all(Array.from({ length: K }, (_, i) => drawAt("email", 0, (j) => `load-b${i}-${j}@rerun.test`)));
    const both = [on0[0]!, on0[1]!, on1[0]!, on1[1]!];
    // New users through IdP-initiated SAML (no body key: every key is a need of the re-run, review A2 on #376): on each
    // shard, S users whose email and account keys are both directory-held on the other, so the two shards' transactions
    // roll back and reserve on each other at the same time.
    const providerId = "rerun-load";
    const acs = `/sso/saml2/sp/acs/${providerId}`;
    const spEntity = `${ORIGIN}/api/auth/sso/saml2/sp/metadata?providerId=${providerId}`;
    const idpEntityId = "https://idp.load-rerun.test/saml";
    RERUN_SSO.push({ providerId, domain: "load-rerun.test", samlConfig: { issuer: spEntity, entryPoint: `${idpEntityId}/sso`, cert: SAML_CERT, callbackUrl: "/home", idpMetadata: { entityID: idpEntityId }, spMetadata: {}, wantAssertionsSigned: true } });
    const mod = await import("samlify");
    const samlify = (mod as unknown as { default?: typeof mod }).default ?? mod;
    const sp = samlify.ServiceProvider({ entityID: spEntity, assertionConsumerService: [{ Binding: samlify.Constants.namespace.binding.post, Location: `${ORIGIN}/api/auth${acs}` }], wantAssertionsSigned: true });
    const idp = samlify.IdentityProvider({ entityID: idpEntityId, privateKey: SAML_KEY, signingCert: SAML_CERT, singleSignOnService: [{ Binding: samlify.Constants.namespace.binding.redirect, Location: `${idpEntityId}/sso` }] });
    const offShard = async (k: number, i: number) => {
      for (let j = 0; j < 256; j++) {
        const e = `saml-load-${k}-${i}-${j}@load-rerun.test`;
        if ((await dirOf("email", e)) !== k && (await dirOf("account", `${providerId}\u001f${e}`)) !== k) return e;
      }
      throw new Error("rerun.test: no email among 256 with both keys off its shard (check RERUN_PLACE_KEY and N)");
    };
    const saml = (await Promise.all([0, 1].flatMap((k) => Array.from({ length: S }, async (_, i) => ({ k, e: await offShard(k, i) }))))) as Array<{ k: number; e: string }>;
    const forms = await Promise.all(saml.map(async (r) => ({ ...r, form: { SAMLResponse: (await idp.createLoginResponse(sp, { extract: { request: { id: "" } } } as never, "post", { email: r.e })).context } })));

    const signUp = (k: number, email: string) => new Browser().req(k, "/sign-up/email", { body: { email, password: PASSWORD, name: "Load" } });
    const requests = [...on0.map((e) => ({ k: 0, e })), ...on1.map((e) => ({ k: 1, e })), ...both.map((e) => ({ k: on0.includes(e) ? 1 : 0, e }))];
    const at = RERUN_TRANSACTIONS.length;
    RERUN_DEADLINE.of = () => new Promise(() => {});
    const [answers, signIns] = await Promise.all([answered(requests, (r) => signUp(r.k, r.e)), answered(forms, (r) => new Browser().req(r.k, acs, { form: r.form }))]);
    for (const a of answers) {
      // Every request commits or is refused as a duplicate, with no retry: §5.2 answers a lost race with the model's
      // conflict error (422), and `AUTH_BUSY` only for a stale reserve (60 s late), a deadline (there is none here) or a
      // ninth need, none of which this load reaches. A 503 here fails the test.
      if (!both.includes(a.e)) expect(a.status, `${a.e} on ${a.k}: ${a.text}`).toBe(200);
      else expect([200, 422], `${a.e} on ${a.k}: ${a.text}`).toContain(a.status);
    }
    for (const e of both) expect(answers.filter((a) => a.e === e && a.status === 200), e).toHaveLength(1);
    for (const e of [...on0, ...on1]) {
      const rows = [...(await sql<{ id: string }>(0, `SELECT "id" FROM "user" WHERE "email" = ?`, e)), ...(await sql<{ id: string }>(1, `SELECT "id" FROM "user" WHERE "email" = ?`, e))];
      expect(rows, e).toHaveLength(1);
    }
    // Every SAML sign-in signed in (no 503, no error redirect), its user and account on the shard that ran it, once.
    for (const r of signIns) {
      expect(r.status, `${r.e} on ${r.k}: ${r.text}`).toBe(302);
      expect(r.location ?? "", r.e).not.toContain("error");
      const rows = await sql<{ id: string }>(r.k, `SELECT "id" FROM "user" WHERE "email" = ?`, r.e);
      expect(rows, r.e).toHaveLength(1);
      expect(await sql(1 - r.k, `SELECT 1 FROM "user" WHERE "email" = ?`, r.e), r.e).toEqual([]);
      expect(await sql(r.k, `SELECT 1 FROM "account" WHERE "userId" = ? AND "providerId" = ?`, rows[0]!.id, providerId), r.e).toHaveLength(1);
    }
    // And each re-ran: its ACS transaction committed in 5 runs (K = 4 needs: both keys' lookups, then their
    // reservations, on the other shard; §4.2's table), as without the load: no stall, no extra run.
    const acsRuns = RERUN_TRANSACTIONS.slice(at).filter((t) => t.flow?.includes(acs));
    expect(acsRuns.map((t) => ({ shard: t.shard, runs: t.runs, committed: t.committed })).sort((x, y) => x.shard - y.shard)).toEqual(
      [0, 1].flatMap((shard) => Array.from({ length: S }, () => ({ shard, runs: 5, committed: true }))),
    );
  });

  it("IdP-initiated SAML for an existing user homed on the other shard signs in: the account linked on H, written first (D-77), the session on H", async () => {
    const H = 1;
    const X = 0;
    const mod = await import("samlify");
    const samlify = (mod as unknown as { default?: typeof mod }).default ?? mod;
    const providerId = "rerun-saml";
    const acs = `/sso/saml2/sp/acs/${providerId}`;
    const spEntity = `${ORIGIN}/api/auth/sso/saml2/sp/metadata?providerId=${providerId}`;
    const idpEntityId = "https://idp.rerun.test/saml";
    // Better Auth links an SSO identity to an existing user only from a provider whose verified domain matches the
    // email, and to a verified local email (`requireLocalEmailVerified`).
    RERUN_SSO.push({
      providerId,
      domain: "corp-rerun.test",
      domainVerified: true,
      samlConfig: { issuer: spEntity, entryPoint: `${idpEntityId}/sso`, cert: SAML_CERT, callbackUrl: "/home", idpMetadata: { entityID: idpEntityId }, spMetadata: {}, wantAssertionsSigned: true },
    });
    const email = "existing@corp-rerun.test";
    const signedUp = await new Browser().ok(H, "/sign-up/email", { body: { email, password: PASSWORD, name: "Existing" } });
    const userId = signedUp.json.user.id as string;
    expect(shardOf(userId, N)).toBe(H);
    await sql(H, `UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?`, userId);

    const sp = samlify.ServiceProvider({ entityID: spEntity, assertionConsumerService: [{ Binding: samlify.Constants.namespace.binding.post, Location: `${ORIGIN}/api/auth${acs}` }], wantAssertionsSigned: true });
    const idp = samlify.IdentityProvider({ entityID: idpEntityId, privateKey: SAML_KEY, signingCert: SAML_CERT, singleSignOnService: [{ Binding: samlify.Constants.namespace.binding.redirect, Location: `${idpEntityId}/sso` }] });
    const signIn = async () => {
      // IdP-initiated: no AuthnRequest, so no InResponseTo.
      const response = await idp.createLoginResponse(sp, { extract: { request: { id: "" } } } as never, "post", { email });
      return new Browser().req(X, acs, { form: { SAMLResponse: response.context } });
    };
    const done = await signIn();
    expect(done.status, done.text).toBe(302);
    expect(await sql(H, `SELECT "providerId" FROM "account" WHERE "userId" = ? ORDER BY "providerId"`, userId)).toEqual([{ providerId: "credential" }, { providerId }]);
    const [saml] = await sql<{ id: string }>(H, `SELECT "id" FROM "account" WHERE "userId" = ? AND "providerId" = ?`, userId, providerId);
    expect(await sql(H, `SELECT "owner" FROM "_ember_auth_bindings" WHERE "kind" = 'account' AND "owner" = ?`, saml!.id)).toEqual([{ owner: saml!.id }]);
    expect((await sql(H, `SELECT 1 FROM "session" WHERE "userId" = ?`, userId)).length).toBe(2);
    for (const t of ["user", "account", "session"]) expect(await sql(X, `SELECT 1 FROM "${t}" WHERE ${t === "user" ? `"id"` : `"userId"`} = ?`, userId)).toEqual([]);
    // A second sign-in finds the linked account: one more session, no new account.
    expect((await signIn()).status).toBe(302);
    expect(await sql(H, `SELECT "id" FROM "account" WHERE "userId" = ? AND "providerId" = ?`, userId, providerId)).toEqual([{ id: saml!.id }]);
    expect((await sql(H, `SELECT 1 FROM "session" WHERE "userId" = ?`, userId)).length).toBe(3);
  });

  it("accept-invitation to a team, on the organization's shard, for a user homed on the other: the session's active organization and team are set", async () => {
    const O = 0;
    const H = 1;
    const owner = new Browser();
    const ownerEmail = await drawAt("email", O, (i) => `team-owner-${i}@rerun.test`);
    await owner.ok(O, "/sign-up/email", { body: { email: ownerEmail, password: PASSWORD, name: "Owner" } });
    const slug = await drawAt("slug", O, (i) => `rerun-team-org-${i}`);
    const org = (await owner.ok(O, "/organization/create", { body: { name: "Team org", slug } })).json as { id: string };
    expect(shardOf(org.id, N)).toBe(O);
    const team = (await owner.ok(O, "/organization/create-team", { body: { name: "Blue", organizationId: org.id } })).json as { id: string };
    const invitee = new Browser();
    const inviteeEmail = await drawAt("email", H, (i) => `team-invitee-${i}@rerun.test`);
    const signedUp = await invitee.ok(H, "/sign-up/email", { body: { email: inviteeEmail, password: PASSWORD, name: "Invitee" } });
    const inviteeId = signedUp.json.user.id as string;
    expect(shardOf(inviteeId, N)).toBe(H);
    const inv = (await owner.ok(O, "/organization/invite-member", { body: { email: inviteeEmail, role: "member", organizationId: org.id, teamId: team.id } })).json as { id: string };

    const accepted = await invitee.ok(O, "/organization/accept-invitation", { body: { invitationId: inv.id } });
    expect(accepted.json.member).toMatchObject({ userId: inviteeId, organizationId: org.id });
    expect(await sql(O, `SELECT "role" FROM "member" WHERE "userId" = ?`, inviteeId)).toEqual([{ role: "member" }]);
    expect(await sql(O, `SELECT "teamId" FROM "teamMember" WHERE "userId" = ?`, inviteeId)).toEqual([{ teamId: team.id }]);
    expect(await sql(O, `SELECT "status" FROM "invitation" WHERE "id" = ?`, inv.id)).toEqual([{ status: "accepted" }]);
    expect(await sql(H, `SELECT "activeOrganizationId", "activeTeamId" FROM "session" WHERE "userId" = ?`, inviteeId)).toEqual([{ activeOrganizationId: org.id, activeTeamId: team.id }]);
  });

  it("#408: N = 1's sso guard triggers (`ssoGuardDDL`) are not installed on Auth shards", async () => {
    for (let k = 0; k < N; k++) {
      await stub(k).stats();
      expect(await sql(k, `SELECT name FROM sqlite_master WHERE type = 'trigger' AND substr(name, 1, 20) = '_ember_sso_provider_'`)).toEqual([]);
      expect((await sql(k, `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ssoProvider'`)).length).toBe(1);
    }
  });
});
