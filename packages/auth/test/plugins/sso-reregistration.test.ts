/**
 * sso (OIDC) at N = 1: a providerId whose `ssoProvider` row went away, while `account` rows still carry it, is not free.
 *
 * Better Auth's OIDC callback signs in whoever owns `(providerId, accountId)` (`findAccountOwnerByKey`), and
 * `/sso/register` only checks that no `ssoProvider` row has the providerId. A provider row can go without its accounts:
 * through the registering user's deletion (the DDL's `ON DELETE CASCADE` on `ssoProvider.userId`). Another registrant
 * of the same providerId, with another client at the IdP, would then be the one asserting those accounts' subjects.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { authTablesManifest } from "../../src/codegen.ts";
import config from "./auth.config.ts";
import { IDP, idp } from "./fakes.ts";
import { Client, rnd, signedIn, signedUp } from "./helpers.ts";

const manifest = authTablesManifest(config, { project: "plug" });
const tableOf = (model: string) => manifest.find((t) => t.model === model)!;
const col = (model: string, field: string) => tableOf(model).fields.find((f) => f.name === field)!.column;
const userTable = tableOf("user");

const sql = <T = Record<string, unknown>>(query: string, ...bindings: unknown[]) =>
  runInDurableObject(env.AUTH.get(env.AUTH.idFromName("auth")), (_o, state) => state.storage.sql.exec(query, ...bindings).toArray() as T[]);

const accountsOf = async (providerId: string) =>
  (await sql<{ userId: string; accountId: string }>(`SELECT "${col("account", "userId")}" AS "userId", "${col("account", "accountId")}" AS "accountId" FROM "${tableOf("account").table}" WHERE "${col("account", "providerId")}" = ?`, providerId));
const providerRows = async (providerId: string) => (await sql(`SELECT 1 FROM "${tableOf("ssoProvider").table}" WHERE "${col("ssoProvider", "providerId")}" = ?`, providerId)).length;

/** An admin's browser (the first admin of an app is set in the database). */
async function adminBrowser() {
  const { user, email } = await signedUp("rereg-admin", "Admin");
  await sql(`UPDATE "${userTable.table}" SET "${col("user", "role")}" = 'admin' WHERE "id" = ?`, user.id);
  const { c, r } = await signedIn(email);
  expect(r.status, r.text).toBe(200);
  return c;
}

/** `who` creates an organization and registers `providerId` for it, with its own client at the IdP. */
async function register(who: Client, providerId: string) {
  const slug = `rereg-${rnd()}`;
  const org = await who.req("/api/auth/organization/create", { body: { name: "Corp", slug } });
  expect(org.status, org.text).toBe(200);
  const clientId = `client-${rnd()}`;
  idp.clients.set(clientId, "idp-client-secret");
  const domain = `${slug}.test`;
  const reg = await who.req("/api/auth/sso/register", {
    body: {
      providerId,
      issuer: IDP,
      domain,
      organizationId: org.json.id,
      oidcConfig: { clientId, clientSecret: "idp-client-secret", pkce: true, discoveryEndpoint: `${IDP}/.well-known/openid-configuration` },
    },
  });
  return { reg, orgId: org.json.id as string, domain };
}

/** A browser signing in through `providerId`, the IdP asserting `sub` and `email`; the user it ends up as, or null. */
async function signInAs(providerId: string, sub: string, email: string) {
  const browser = new Client();
  const start = await browser.req("/api/auth/sign-in/sso", { body: { providerId, callbackURL: "/home" } });
  expect(start.status, start.text).toBe(200);
  const back = new URL(await idp.authorize(start.json.url, { sub, email, name: "Someone", email_verified: true }));
  const done = await browser.req(back.pathname + back.search);
  expect(done.status, done.text).toBe(302);
  const session = (await browser.req("/api/auth/get-session")).json as null | { user: { id: string; email: string } };
  return { location: done.headers.get("location"), user: session?.user ?? null };
}

/** Owner A registers P; employee B signs in through it (an `account` row for P). */
async function linkedProvider() {
  const owner = await signedUp("rereg-owner", "Owner");
  const providerId = `oidc-${rnd()}`;
  const { reg, domain, orgId } = await register(owner.c, providerId);
  expect(reg.status, reg.text).toBe(200);
  const victim = { sub: `idp-${rnd()}`, email: `victim-${rnd()}@${domain}` };
  const first = await signInAs(providerId, victim.sub, victim.email);
  expect(first.location).toMatch(/\/home$/);
  expect(first.user?.email).toBe(victim.email);
  expect(await accountsOf(providerId)).toEqual([{ userId: first.user!.id, accountId: victim.sub }]);
  return { owner, providerId, orgId, victim: { ...victim, id: first.user!.id } };
}

describe("sso: a providerId still used by accounts is not re-registered", () => {
  it("the registering user's deletion takes the provider row and its accounts: a new registrant does not reach them", async () => {
    const { owner, providerId, victim } = await linkedProvider();
    const admin = await adminBrowser();
    const removed = await admin.req("/api/auth/admin/remove-user", { body: { userId: owner.user.id } });
    expect(removed.status, removed.text).toBe(200);
    // The cascade on `ssoProvider.userId` took the provider row (DO SQLite enforces foreign keys)...
    expect(await providerRows(providerId)).toBe(0);
    // ...and the provider's accounts went with it, as `/sso/delete-provider` deletes them.
    expect(await accountsOf(providerId)).toEqual([]);

    // Another user registers the freed providerId with its own client and asserts the victim's subject.
    const attacker = await signedUp("rereg-attacker", "Attacker");
    const { reg, domain } = await register(attacker.c, providerId);
    expect(reg.status, reg.text).toBe(200);
    const as = await signInAs(providerId, victim.sub, `attacker-${rnd()}@${domain}`);
    expect(as.user?.id).not.toBe(victim.id);
    // The victim's user is still there, unlinked from the provider; it signs in again only through a fresh link.
    expect((await sql(`SELECT 1 FROM "${userTable.table}" WHERE "id" = ?`, victim.id)).length).toBe(1);
  });

  it("an account left over for a providerId with no provider row (an older database) refuses its registration", async () => {
    const { providerId, victim } = await linkedProvider();
    // What a cascade left behind before the fix: the provider row gone, its account still there (re-inserted, since the
    // provider row's delete now takes it).
    await sql(`DELETE FROM "${tableOf("ssoProvider").table}" WHERE "${col("ssoProvider", "providerId")}" = ?`, providerId);
    expect(await accountsOf(providerId)).toEqual([]);
    const now = new Date().toISOString();
    await sql(`INSERT INTO "${tableOf("account").table}" ("id", "${col("account", "userId")}", "${col("account", "accountId")}", "${col("account", "providerId")}", "${col("account", "createdAt")}", "${col("account", "updatedAt")}") VALUES (?, ?, ?, ?, ?, ?)`, `acc-${rnd()}`, victim.id, victim.sub, providerId, now, now);
    expect(await accountsOf(providerId)).toEqual([{ userId: victim.id, accountId: victim.sub }]);

    const attacker = await signedUp("rereg-attacker", "Attacker");
    const { reg } = await register(attacker.c, providerId);
    expect(reg.status, reg.text).toBe(422);
    expect(reg.json).toMatchObject({ code: "SSO_PROVIDER_ID_IN_USE" });
    expect(await providerRows(providerId)).toBe(0);
    // A fresh providerId registers as before; it cannot be renamed to the one in use either.
    const fresh = `oidc-${rnd()}`;
    expect((await register(attacker.c, fresh)).reg.status).toBe(200);
    const sso = tableOf("ssoProvider").table;
    const pid = col("ssoProvider", "providerId");
    await expect(sql(`UPDATE "${sso}" SET "${pid}" = ? WHERE "${pid}" = ?`, providerId, fresh)).rejects.toThrow(/SSO_PROVIDER_ID_IN_USE/);
    expect(await providerRows(fresh)).toBe(1);
  });

  it("/sso/delete-provider deletes the provider's accounts: a re-registration gets a new user, not the old one", async () => {
    const { owner, providerId, victim } = await linkedProvider();
    const del = await owner.c.req("/api/auth/sso/delete-provider", { body: { providerId } });
    expect(del.status, del.text).toBe(200);
    expect(await providerRows(providerId)).toBe(0);
    expect(await accountsOf(providerId)).toEqual([]);

    const attacker = await signedUp("rereg-attacker", "Attacker");
    const { reg, domain } = await register(attacker.c, providerId);
    expect(reg.status, reg.text).toBe(200);
    const as = await signInAs(providerId, victim.sub, `attacker-${rnd()}@${domain}`);
    expect(as.user?.id).not.toBe(victim.id);
  });

  it("an organization's deletion keeps its provider row and accounts: the providerId stays taken", async () => {
    const { owner, providerId, orgId } = await linkedProvider();
    const del = await owner.c.req("/api/auth/organization/delete", { body: { organizationId: orgId } });
    expect(del.status, del.text).toBe(200);
    expect(await providerRows(providerId)).toBe(1);
    expect((await accountsOf(providerId)).length).toBe(1);
    const attacker = await signedUp("rereg-attacker", "Attacker");
    expect((await register(attacker.c, providerId)).reg.status).toBe(422);
  });
});
