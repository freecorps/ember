/**
 * #217 c3b (docs/design/auth-sharding.md §4.2, §18 c3b): "a re-run of every audited transaction (no duplicated
 * after-commit hook)".
 *
 * `SITES` pins every transaction Better Auth 1.7.28 and its audited plugins open (`runWithTransaction`), read from the
 * installed dist files by path and line: a site that moves, or a new one, fails the audit. One scenario drives a flow
 * through each of them on two Auth shards, twice: once as is (the baseline), once with every transaction re-run (its
 * first run records a need that changes nothing (the router's `probe`) and runs whole, then rolls back; `forceRerun`). A transaction is attributed to its
 * site by the flow that opened it (Better Auth opens it after a `.then`, so no stack names the site). Each transaction
 * of the forced scenario ran again after its first run, nothing was sent from inside a transaction, and the
 * after-commit hooks and the app's send callbacks ran as often as in the baseline: none of them twice.
 *
 * Two sites are not re-run: `createOAuthUser`'s has no caller in 1.7.28, and sso's delete-provider is refused inside its
 * transaction at N > 1 (its linked accounts by `providerId`, on every shard: a scan the re-run does not serve, §4.1;
 * #406, D-100: refused until #408), as is update-provider's identity change (the same accounts, counted). Both refusals
 * are pinned below. siwe's new wallet, refused before its transaction until #406, runs (its address is a directory key).
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { passkey } from "@better-auth/passkey";
import { sso } from "@better-auth/sso";
import { admin, organization, siwe } from "better-auth/plugins";
import { beforeAll, describe, expect, it } from "vitest";
import { defineAuth, type EmberAuthConfig } from "../../src/define.ts";
import { Authenticator, GOOGLE_APIS, google, IDP, idp, interceptFetch, Wallet } from "../plugins/fakes.ts";
import { cluster, ORIGIN, type Cluster, type TxRecord } from "./directory-harness.ts";

const HERE = dirname(new URL(import.meta.url).pathname);
const require = createRequire(join(HERE, "../../package.json"));
/** A package's `dist` directory, as installed for this workspace (its entry's nearest `dist` ancestor). */
function distOf(pkg: string): string {
  let d = dirname(require.resolve(pkg));
  while (!d.endsWith("/dist")) {
    const up = dirname(d);
    if (up === d) throw new Error(`${pkg} resolves outside a dist directory (${require.resolve(pkg)})`);
    d = up;
  }
  return d;
}

/** Every `runWithTransaction` site of the audited packages: its file, its line, and the flow below that reaches it. */
const SITES = [
  { pkg: "better-auth", file: "api/routes/sign-up.mjs", line: 144, flow: "sign-up" },
  { pkg: "better-auth", file: "oauth2/link-account.mjs", line: 316, flow: "social sign-in, new user" },
  { pkg: "better-auth", file: "db/internal-adapter.mjs", line: 169, flow: null }, // createOAuthUser: no caller in 1.7.28 (checked below)
  { pkg: "better-auth", file: "db/internal-adapter.mjs", line: 295, flow: "delete-user" },
  { pkg: "better-auth", file: "db/internal-adapter.mjs", line: 909, flow: "a verification value consumed (the passkey challenge)" },
  { pkg: "better-auth", file: "utils/password.mjs", line: 32, flow: "reset password" },
  { pkg: "better-auth", file: "api/routes/update-user.mjs", line: 173, flow: "change-password, other sessions revoked" },
  { pkg: "better-auth", file: "plugins/admin/routes.mjs", line: 198, flow: "admin create-user" },
  // #406 (D-100): a new wallet's lookup on any chain (siwe/index.mjs:147) is the `wallet` key's, its address.
  { pkg: "better-auth", file: "plugins/siwe/index.mjs", line: 190, flow: "siwe verify, a new wallet" },
  { pkg: "better-auth", file: "plugins/organization/adapter.mjs", line: 312, flow: "remove-member" },
  { pkg: "better-auth", file: "plugins/organization/adapter.mjs", line: 378, flow: "delete organization" },
  { pkg: "better-auth", file: "plugins/organization/adapter.mjs", line: 641, flow: "create organization (its default team)" },
  { pkg: "better-auth", file: "plugins/organization/adapter.mjs", line: 665, flow: "add-team-member (a team limit)" },
  { pkg: "better-auth", file: "plugins/organization/routes/crud-invites.mjs", line: 295, flow: "accept-invitation" },
  { pkg: "better-auth", file: "plugins/organization/routes/crud-team.mjs", line: 189, flow: "remove-team" },
  { pkg: "@better-auth/sso", file: "index.mjs", line: 2367, flow: "sso update-provider" },
  // Refused inside its transaction at N > 1: it deletes the provider's linked accounts by `providerId` alone, on every
  // shard, a scan c3a refuses (§4.1), not a need (#406, D-100: until #408); pinned by the last tests below.
  { pkg: "@better-auth/sso", file: "index.mjs", line: 2467, flow: null },
  { pkg: "@better-auth/sso", file: "index.mjs", line: 3001, flow: "SAML ACS" },
  { pkg: "@better-auth/sso", file: "index.mjs", line: 3945, flow: "OIDC callback" },
  { pkg: "@better-auth/passkey", file: "index.mjs", line: 503, flow: "passkey registration with a session" },
] as const;

const PASSWORD = "password-1234";
const GOOGLE_CLIENT_ID = "ember-rerun.apps.googleusercontent.com";
const SIWE_DOMAIN = "app.example";
const RP_ID = "app.example";

/** What the app's hooks and send callbacks saw: `<model>.<event>` → count, `send:<name>` → count. */
type Counts = Record<string, number>;

const SAML_CERT = readFileSync(join(HERE, "../plugins/fixtures/saml-idp.crt"), "utf8");
const SAML_KEY = readFileSync(join(HERE, "../plugins/fixtures/saml-idp.key"), "utf8");
const SAML_ACS = "/api/auth/sso/saml2/sp/acs/rr-saml";
const SAML_SP = `${ORIGIN}/api/auth/sso/saml2/sp/metadata?providerId=rr-saml`;
/**
 * The app's SSO providers (`defaultSSO`): `/sso/register` counts a user's providers by `userId` alone, a scan c3a
 * refuses at N > 1 (§4.1), so no provider is registered through the API here.
 */
const DEFAULT_SSO = [
  {
    providerId: "rr-saml",
    domain: "saml-rr.test",
    samlConfig: { issuer: SAML_SP, entryPoint: `${IDP}/saml/sso`, cert: SAML_CERT, callbackUrl: "/home", idpMetadata: { entityID: `${IDP}/saml` }, spMetadata: {}, wantAssertionsSigned: true },
  },
  {
    providerId: "rr-oidc",
    domain: "oidc-rr.test",
    oidcConfig: {
      issuer: IDP,
      clientId: "rr-client",
      clientSecret: "rr-secret",
      pkce: true,
      discoveryEndpoint: `${IDP}/.well-known/openid-configuration`,
      authorizationEndpoint: `${IDP}/authorize`,
      tokenEndpoint: `${IDP}/token`,
      jwksEndpoint: `${IDP}/jwks`,
      userInfoEndpoint: `${IDP}/userinfo`,
    },
  },
];

function configOf(counts: Counts, outbox: { reset?: string; invitation?: string }): EmberAuthConfig {
  const bump = (k: string) => (counts[k] = (counts[k] ?? 0) + 1);
  const after = (model: string) => ({
    create: { after: async () => void bump(`${model}.create`) },
    update: { after: async () => void bump(`${model}.update`) },
    delete: { after: async () => void bump(`${model}.delete`) },
  });
  return defineAuth({
    emailAndPassword: {
      enabled: true,
      sendResetPassword: async ({ token }: { token: string }) => {
        bump("send:reset");
        outbox.reset = token;
      },
    },
    emailVerification: { sendOnSignUp: true, sendVerificationEmail: async () => void bump("send:verification") },
    user: { deleteUser: { enabled: true } },
    account: { accountLinking: { enabled: true } },
    socialProviders: { google: { clientId: GOOGLE_CLIENT_ID, clientSecret: "google-secret" } },
    rateLimit: { enabled: false },
    databaseHooks: { user: after("user"), account: after("account"), session: after("session"), verification: after("verification") },
    plugins: [
      organization({
        teams: { enabled: true, maximumMembersPerTeam: 10, defaultTeam: { enabled: true } },
        sendInvitationEmail: async ({ id }: { id: string }) => {
          bump("send:invitation");
          outbox.invitation = id;
        },
      }),
      admin(),
      siwe({ domain: SIWE_DOMAIN, getNonce: async () => crypto.randomUUID().replaceAll("-", ""), verifyMessage: (a) => Wallet.verify(a) }),
      passkey({ rpID: RP_ID, rpName: "Ember re-run", origin: ORIGIN }),
      sso({ defaultSSO: DEFAULT_SSO as never, saml: { allowIdpInitiated: true } }),
    ],
  }) as EmberAuthConfig;
}

/** A browser against one shard (`Auth.handle`): its cookies, JSON or form bodies, redirects not followed. */
class Browser {
  jar = new Map<string, string>();
  constructor(
    readonly c: Cluster,
    readonly shard: number,
  ) {}
  async req(path: string, o: { body?: unknown; form?: Record<string, string>; method?: string } = {}) {
    const headers = new Headers({ origin: ORIGIN });
    if (this.jar.size) headers.set("cookie", [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "));
    let body: BodyInit | undefined;
    if (o.form) {
      headers.set("content-type", "application/x-www-form-urlencoded");
      body = new URLSearchParams(o.form).toString();
    } else if (o.body !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(o.body);
    }
    const url = path.startsWith("/api/auth") ? path : `/api/auth${path}`;
    const res = await this.c.handle(this.shard, new Request(new URL(url, ORIGIN), { method: o.method ?? (body === undefined ? "GET" : "POST"), headers, ...(body === undefined ? {} : { body }), redirect: "manual" }));
    for (const sc of res.headers.getSetCookie()) {
      const [pair] = sc.split(";");
      const at = pair!.indexOf("=");
      const v = pair!.slice(at + 1);
      if (v) this.jar.set(pair!.slice(0, at), v);
      else this.jar.delete(pair!.slice(0, at));
    }
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, headers: res.headers, text, json };
  }
  async ok(path: string, o: Parameters<Browser["req"]>[1] = {}) {
    const r = await this.req(path, o);
    expect(r.status, `${path}: ${r.text}`).toBeLessThan(400);
    return r;
  }
}

/** An IdP-initiated SAML response for `email`, signed by the fixture IdP, for the `rr-saml` provider. */
async function samlLogin(email: string) {
  const mod = await import("samlify");
  const samlify = (mod as unknown as { default?: typeof mod }).default ?? mod;
  const sp = samlify.ServiceProvider({ entityID: SAML_SP, assertionConsumerService: [{ Binding: samlify.Constants.namespace.binding.post, Location: `${ORIGIN}${SAML_ACS}` }], wantAssertionsSigned: true });
  const idpEntity = samlify.IdentityProvider({ entityID: `${IDP}/saml`, privateKey: SAML_KEY, signingCert: SAML_CERT, singleSignOnService: [{ Binding: samlify.Constants.namespace.binding.redirect, Location: `${IDP}/saml/sso` }] });
  const response = await idpEntity.createLoginResponse(sp, { extract: { request: { id: "" } } } as never, "post", { email });
  return response.context as string;
}

/** The whole scenario on shard 0 of a two-shard cluster: every audited transaction once or more. */
async function scenario(force: boolean) {
  const counts: Counts = {};
  const outbox: { reset?: string; invitation?: string } = {};
  const refAdds: string[] = [];
  const c = await cluster(2, {
    config: configOf(counts, outbox),
    withReferences: false,
    router: { refAdd: async (_shard, userId) => void refAdds.push(userId), ...(force ? { forceRerun: true } : { countRuns: true }) },
  });
  const X = 0;
  /** The transactions each flow opened (Better Auth opens one after a `.then`, so its stack does not name the site). */
  const opened = new Map<string, TxRecord[]>();
  const step = async (flow: string, fn: () => Promise<unknown>) => {
    const at = c.transactions.length;
    await fn();
    opened.set(flow, c.transactions.slice(at));
    expect(c.transactions.length, `${flow} opened no transaction`).toBeGreaterThan(at);
  };

  // sign-up (sign-up.mjs:144), the owner then an admin.
  const owner = new Browser(c, X);
  await step("sign-up", () => owner.ok("/sign-up/email", { body: { email: "owner-rr@example.com", password: PASSWORD, name: "Owner" } }));
  const ownerId = String(c.shards[X]!.store.peek(`SELECT "id" FROM "user" WHERE "email" = 'owner-rr@example.com'`)[0]!.id);
  c.shards[X]!.store.sql.exec(`UPDATE "user" SET "role" = 'admin', "emailVerified" = 1 WHERE "id" = ?`, ownerId);

  // admin create-user (admin/routes.mjs:198).
  await step("admin create-user", () => owner.ok("/admin/create-user", { body: { email: "made-rr@example.com", password: PASSWORD, name: "Made" } }));

  // reset password: the token consumed (internal-adapter.mjs:909) and the password reset (utils/password.mjs:32).
  await owner.ok("/request-password-reset", { body: { email: "made-rr@example.com", redirectTo: "/reset" } });
  expect(outbox.reset).toBeTruthy();
  // One transaction: the token is consumed inside it (internal-adapter.mjs:909 joins it).
  await step("reset password", () => owner.ok("/reset-password", { body: { token: outbox.reset, newPassword: `${PASSWORD}-new` } }));
  expect(opened.get("reset password")).toHaveLength(1);

  // change-password with the other sessions revoked (update-user.mjs:173).
  await step("change-password, other sessions revoked", () => owner.ok("/change-password", { body: { currentPassword: PASSWORD, newPassword: `${PASSWORD}-2`, revokeOtherSessions: true } }));

  // The organization tier: create (its default team, adapter.mjs:641), a team, an invitation accepted
  // (crud-invites.mjs:295), the member added to the team (adapter.mjs:665), removed (adapter.mjs:312), the team removed
  // (crud-team.mjs:189), the organization deleted (adapter.mjs:378).
  let orgId = "";
  await step("create organization (its default team)", async () => {
    const r = await owner.ok("/organization/create", { body: { name: "Acme", slug: "acme-rr" } });
    orgId = r.json.id;
  });
  const team = (await owner.ok("/organization/create-team", { body: { name: "Blue", organizationId: orgId } })).json as { id: string };
  const invitee = new Browser(c, X);
  await invitee.ok("/sign-up/email", { body: { email: "invitee-rr@example.com", password: PASSWORD, name: "Invitee" } });
  const inviteeId = String(c.shards[X]!.store.peek(`SELECT "id" FROM "user" WHERE "email" = 'invitee-rr@example.com'`)[0]!.id);
  await owner.ok("/organization/invite-member", { body: { email: "invitee-rr@example.com", role: "member", organizationId: orgId } });
  await step("accept-invitation", () => invitee.ok("/organization/accept-invitation", { body: { invitationId: outbox.invitation } }));
  await step("add-team-member (a team limit)", () => owner.ok("/organization/add-team-member", { body: { teamId: team.id, userId: inviteeId, organizationId: orgId } }));
  await step("remove-member", () => owner.ok("/organization/remove-member", { body: { memberIdOrEmail: "invitee-rr@example.com", organizationId: orgId } }));
  await step("remove-team", () => owner.ok("/organization/remove-team", { body: { teamId: team.id, organizationId: orgId } }));
  await step("delete organization", () => owner.ok("/organization/delete", { body: { organizationId: orgId } }));

  // A social sign-in of a new user, by its provider's ID token (link-account.mjs:316).
  const idToken = await google.idToken({ aud: GOOGLE_CLIENT_ID, sub: "g-rr-1", email: "social-rr@gmail.test", name: "Social" });
  await step("social sign-in, new user", () => new Browser(c, X).ok("/sign-in/social", { body: { provider: "google", idToken: { token: idToken } } }));

  // A passkey registered with a new session (passkey index.mjs:503).
  const authenticator = new Authenticator(ORIGIN, RP_ID);
  const options = (await owner.ok("/passkey/generate-register-options")).json;
  const registration = await authenticator.register(options);
  await step("passkey registration with a session", () => owner.ok("/passkey/verify-registration", { body: { response: registration, name: "laptop", createSession: true } }));
  // Two transactions: its challenge consumed (internal-adapter.mjs:909, a transaction of its own here), then the
  // registration with its session (index.mjs:503).
  const passkeyTxs = opened.get("passkey registration with a session")!;
  expect(passkeyTxs).toHaveLength(2);
  opened.set("a verification value consumed (the passkey challenge)", passkeyTxs.slice(0, 1));
  opened.set("passkey registration with a session", passkeyTxs.slice(1));

  // SIWE: a new wallet's sign-in (siwe/index.mjs:190, #406), its nonce consumed first in a transaction of its own.
  const dapp = new Browser(c, X);
  // A fixed address: both scenarios place its keys (wallet, email, account) on the same shards.
  const wallet = new Wallet(`0x${"5e".repeat(20)}`);
  const nonce = (await dapp.ok("/siwe/nonce", { body: {} })).json.nonce as string;
  const message = wallet.message({ domain: SIWE_DOMAIN, uri: ORIGIN, nonce });
  const signature = await wallet.sign(message);
  await step("siwe verify, a new wallet", () => dapp.ok("/siwe/verify", { body: { message, signature } }));
  const siweTxs = opened.get("siwe verify, a new wallet")!;
  expect(siweTxs).toHaveLength(2);
  opened.set("siwe verify, a new wallet", siweTxs.slice(1));

  // SSO: a sign-in through the OIDC provider (sso index.mjs:3945) and an IdP-initiated SAML one (3001); a provider of an
  // organization, imported as rows (as `importAuthTables` writes them), updated (2367) and deleted (2467).
  idp.clients.set("rr-client", "rr-secret");
  const employee = new Browser(c, X);
  const start = await employee.ok("/sign-in/sso", { body: { providerId: "rr-oidc", callbackURL: "/home" } });
  const back = new URL(await idp.authorize(start.json.url, { sub: "oidc-rr-1", email: "emp-rr@oidc-rr.test", name: "Employee", email_verified: true }));
  await step("OIDC callback", () => employee.ok(back.pathname + back.search));
  const SAMLResponse = await samlLogin("saml-rr@saml-rr.test");
  await step("SAML ACS", () => new Browser(c, X).ok(SAML_ACS, { form: { SAMLResponse } }));
  const ssoOrg = (await owner.ok("/organization/create", { body: { name: "Corp", slug: "corp-rr" } })).json.id as string;
  await c.inRequest(X, [], async (s) =>
    (await s.auth.$context).adapter.create({
      model: "ssoProvider",
      data: { providerId: "rr-imported", issuer: IDP, domain: "imported-rr.test", organizationId: ssoOrg, userId: ownerId, oidcConfig: JSON.stringify({ issuer: IDP, clientId: "rr-client", clientSecret: "rr-secret", pkce: true, discoveryEndpoint: `${IDP}/.well-known/openid-configuration` }) },
    }),
  );
  await step("sso update-provider", () => owner.ok("/sso/update-provider", { body: { providerId: "rr-imported", issuer: IDP } }));
  // An identity change counts the provider's linked accounts first (index.mjs:2418): refused at N > 1 (#406, D-100).
  const identity = c.transactions.length;
  const moved = await owner.req("/sso/update-provider", { body: { providerId: "rr-imported", issuer: "https://other-idp.test" } });
  expect(moved.status).toBe(500);
  expect(moved.json).toMatchObject({ code: "AuthNotRoutable", message: expect.stringContaining("findOne account (providerId eq): names no owner") });
  opened.set("sso update-provider, its identity changed (refused)", c.transactions.slice(identity));
  const before = c.transactions.length;
  const deleted = await owner.req("/sso/delete-provider", { body: { providerId: "rr-imported" } });
  expect(deleted.json).toMatchObject({ code: "AuthNotRoutable", message: expect.stringContaining("deleteMany account (providerId eq): names no owner") });
  opened.set("sso delete-provider (refused)", c.transactions.slice(before));

  // delete-user, with the password (internal-adapter.mjs:295).
  const leaver = new Browser(c, X);
  await leaver.ok("/sign-up/email", { body: { email: "leaver-rr@example.com", password: PASSWORD, name: "Leaver" } });
  await step("delete-user", () => leaver.ok("/delete-user", { body: { password: PASSWORD } }));

  return { c, counts, opened, refAdds };
}

describe("a re-run of every audited transaction (§18 c3b)", () => {
  beforeAll(() => {
    interceptFetch(IDP, (r) => idp.handle(r));
    interceptFetch(GOOGLE_APIS, (r) => google.handle(r));
  });

  it("pins every transaction site of the audited packages, by path and line, and every flow below names one", () => {
    const sites = new Map<string, number[]>();
    for (const s of SITES) {
      const lines = readFileSync(join(distOf(s.pkg), s.file), "utf8").split("\n");
      expect(lines[s.line - 1], `${s.pkg}/${s.file}:${s.line}`).toMatch(/runWithTransaction\(/);
      sites.set(`${s.pkg}/${s.file}`, [...(sites.get(`${s.pkg}/${s.file}`) ?? []), s.line]);
    }
    // No other site in these files.
    for (const [path, lines] of sites) {
      const [pkg, ...rest] = path.startsWith("@") ? [path.split("/").slice(0, 2).join("/"), ...path.split("/").slice(2)] : [path.split("/")[0]!, ...path.split("/").slice(1)];
      const text = readFileSync(join(distOf(pkg!), rest.join("/")), "utf8").split("\n");
      const found = text.flatMap((l, i) => (/runWithTransaction\(/.test(l) && !/function runWithTransaction/.test(l) ? [i + 1] : []));
      expect(found, path).toEqual(lines.sort((a, b) => a - b));
    }
    // createOAuthUser has no caller in 1.7.28: its transaction is never opened.
    const callers = ["better-auth", "@better-auth/sso", "@better-auth/passkey"].flatMap((pkg) => grepDist(distOf(pkg), /\.createOAuthUser\(/));
    expect(callers).toEqual([]);
  });

  it("each transaction ran again after its first run rolled back, each site's flow reached, nothing sent from inside one, and no after-commit hook or send ran more often than without the re-run", { timeout: 120_000 }, async () => {
    const base = await scenario(false);
    const forced = await scenario(true);
    // The same transactions in the same order; each forced one ran at least twice, and at most one run more than its
    // baseline (whose own needs, a key held on the other shard, re-run it too: the probe joins its first run's needs).
    expect(forced.c.transactions.length).toBe(base.c.transactions.length);
    const refused = new Set([...forced.opened.get("sso delete-provider (refused)")!, ...forced.opened.get("sso update-provider, its identity changed (refused)")!]);
    forced.c.transactions.forEach((t, i) => {
      const b = base.c.transactions[i]!.runs;
      if (refused.has(t)) return expect(t.runs).toBe(1); // refused in its first run (below)
      expect(t.runs, `transaction ${i}`).toBeGreaterThanOrEqual(Math.max(2, b));
      expect(t.runs, `transaction ${i}`).toBeLessThanOrEqual(b + 1);
    });
    expect(forced.c.inTx).toEqual([]);
    // Each site with a flow: its flow opened its transaction, which ran again after its first run rolled back.
    for (const s of SITES) {
      if (!s.flow) continue;
      const txs = forced.opened.get(s.flow);
      expect(txs?.length, `${s.flow} (${s.pkg}/${s.file}:${s.line})`).toBeGreaterThan(0);
      expect(txs!.every((t) => t.runs >= 2), s.flow).toBe(true);
    }
    // The after-commit hooks and the app's send callbacks: as often as without the re-run (never twice), and some ran.
    expect(forced.counts).toEqual(base.counts);
    expect(forced.counts["user.create"]).toBeGreaterThan(0);
    expect(forced.counts["send:verification"]).toBeGreaterThan(0);
    // The §6.2 registrations (#217 c5a1: the org rows naming a user homed elsewhere): as many as without the re-run
    // (each kept for the re-run), each user once, none from inside a transaction (`inTx` above).
    expect(forced.refAdds).toHaveLength(base.refAdds.length);
    expect(forced.refAdds.length).toBeGreaterThan(0);
    expect(new Set(forced.refAdds).size).toBe(forced.refAdds.length);
  });
});

describe("the sites refused at N > 1 (#406, D-100: until #408)", () => {
  it("sso delete-provider is refused inside its transaction (its linked accounts by providerId on every shard), nothing deleted; update-provider's identity change likewise, nothing changed", async () => {
    const forced = await scenario(true);
    for (const flow of ["sso delete-provider (refused)", "sso update-provider, its identity changed (refused)"]) {
      const at = forced.opened.get(flow)!;
      expect(at, flow).toHaveLength(1);
      // Its first run failed on the refusal: no re-run.
      expect(at[0]!.runs, flow).toBe(1);
    }
    // The provider is still there, with its issuer.
    expect(forced.c.shards[0]!.store.peek(`SELECT "issuer" FROM "ssoProvider" WHERE "providerId" = 'rr-imported'`)).toEqual([{ issuer: IDP }]);
  });
});

function grepDist(dir: string, re: RegExp): string[] {
  const { lstatSync, readdirSync } = require("node:fs") as typeof import("node:fs");
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    // Symlinks are not followed: the walk stays inside the package's own dist, and cannot cycle.
    const st = lstatSync(p);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) out.push(...grepDist(p, re));
    else if (p.endsWith(".mjs") && re.test(readFileSync(p, "utf8"))) out.push(p);
  }
  return out;
}
