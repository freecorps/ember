/**
 * End-to-end flows through the Worker (`auth.fetch`) → Auth DO, plus `verify()` paths.
 * The test Worker runs with `strictHashing: true`: any scrypt call inside the DO throws, so every
 * passing password flow below proves the hash/verify happened in the Worker.
 */
import { createOTP } from "@better-auth/utils/otp";
import { base32 } from "@better-auth/utils/base32";
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { APIError } from "better-auth/api";
import { describe, expect, it } from "vitest";
import { createVerifier, defaultHasher, remoteAuth, type AuthRpc } from "../src/worker.ts";
import { toSessionInfo } from "../src/verify-core.ts";
import { takeMail } from "./auth.config.ts";
import { Client, ORIGIN, rnd, worker } from "./helpers.ts";
import { auth, plainVerifier, userEvents } from "./worker.ts";

const password = "correct horse battery staple";
const stats = () => auth.stub().stats();
const signUp = (c: Client, email: string, name = "User", pw = password) => c.req("/api/auth/sign-up/email", { body: { email, password: pw, name } });
const signIn = (c: Client, email: string, pw = password) => c.req("/api/auth/sign-in/email", { body: { email, password: pw } });
const verifyEmail = async (c: Client, email: string) => {
  expect((await c.req("/api/auth/send-verification-email", { body: { email } })).status).toBe(200);
  const mail = takeMail("verify", email);
  expect((await c.req(`/api/auth/verify-email?token=${mail.token}`)).status).toBeLessThan(400);
  // Refresh the cookie cache (it still says emailVerified: false until maxAge).
  expect((await c.req("/api/auth/get-session?disableCookieCache=true")).json.user.emailVerified).toBe(true);
};

describe("email + password, sessions, tokens", () => {
  const alice = new Client();
  const aliceEmail = `alice-${rnd()}@vip.test`;
  let sessionToken = "";
  let jwt = "";

  it("sign-up hashes in the Worker; cookies use the project prefix; profile hook fires", async () => {
    const before = await stats();
    const w0 = auth.workerStats();
    const r = await signUp(alice, aliceEmail, "Alice");
    expect(r.status).toBe(200);
    expect(r.json.user.email).toBe(aliceEmail);
    sessionToken = r.headers.get("set-auth-token") ?? "";
    expect(sessionToken).not.toBe("");
    expect([...alice.jar.keys()]).toContain("acme.session_token");
    expect([...alice.jar.keys()]).toContain("acme.session_data");
    const after = await stats();
    expect(after.plannedHashes - before.plannedHashes).toBe(1);
    expect(after.localHashes).toBe(0);
    expect(auth.workerStats().workerHashes - w0.workerHashes).toBe(1);
    expect(userEvents).toContainEqual({ event: "create", email: aliceEmail });
  });

  it("sign-in: Worker fetches the hash over RPC and verifies; wrong password and unknown user are 401", async () => {
    const before = await stats();
    expect((await signIn(new Client(), aliceEmail, "wrong-password-123")).status).toBe(401);
    expect((await signIn(new Client(), `nobody-${rnd()}@x.test`)).status).toBe(401);
    const r = await signIn(alice, aliceEmail);
    expect(r.status).toBe(200);
    sessionToken = r.headers.get("set-auth-token")!;
    const after = await stats();
    expect(after.plannedVerifies - before.plannedVerifies).toBe(2); // wrong + right
    expect(after.plannedHashes - before.plannedHashes).toBe(1); // dummy hash for the unknown user
    expect(after.localHashes).toBe(0);
  });

  it("get-session via cookie and via bearer token", async () => {
    expect((await alice.req("/api/auth/get-session")).json.user.email).toBe(aliceEmail);
    const b = await new Client().req("/api/auth/get-session", { headers: { authorization: `Bearer ${sessionToken}` } });
    expect(b.json.user.email).toBe(aliceEmail);
  });

  it("jwt plugin: /token (5 min EdDSA) and /jwks", async () => {
    const r = await alice.req("/api/auth/token");
    expect(r.status).toBe(200);
    jwt = r.json.token;
    const [h, p] = jwt.split(".").slice(0, 2).map((s) => JSON.parse(atob(s.replaceAll("-", "+").replaceAll("_", "/"))));
    expect(h.alg).toBe("EdDSA");
    expect(p.exp - p.iat).toBe(300);
    expect(p.iss).toBe(ORIGIN);
    expect(p.sid).toBeTruthy();
    expect(p.plan).toBe("vip");
    const jwks = await new Client().req("/api/auth/jwks");
    expect(jwks.json.keys.length).toBeGreaterThan(0);
    expect((await alice.req("/api/auth/get-session")).headers.get("set-auth-jwt")?.split(".")).toHaveLength(3);
  });

  it("verify: with ember.claims the cookie cache, which lacks them, is looked up (#651)", async () => {
    const cookie = alice.cookieHeader();
    for (const r of [await auth.verifyDetailed(alice.jar.get("acme.session_data")!), await auth.verifyRequestDetailed(new Request(`${ORIGIN}/x`, { headers: { cookie } })), await auth.verifyDetailed(sessionToken)]) {
      expect(r).toMatchObject({ via: "session", identity: { claims: { plan: "vip", email: aliceEmail } } });
    }
  });

  it("verify: (a) JWT locally with one JWKS fetch, (b) cookie cache locally, (c) session token in the DO", async () => {
    // An app without `ember.claims`, whose cookie cache has all there is (b).
    const auth = plainVerifier;
    auth.verifier().reset();
    const a = await auth.verifyDetailed(jwt);
    expect(a?.via).toBe("jwt");
    expect(a?.identity.issuer).toBe(ORIGIN);
    expect(a?.identity.claims?.email).toBe(aliceEmail);
    for (let i = 0; i < 50; i++) expect((await auth.verify(jwt))?.subject).toBe(a?.identity.subject);
    expect(auth.verifier().stats().jwksFetches).toBe(1);

    const cookieValue = alice.jar.get("acme.session_data")!;
    const b = await auth.verifyRequestDetailed(new Request(`${ORIGIN}/x`, { headers: { cookie: alice.cookieHeader() } }));
    expect(b?.via).toBe("cookie-cache");
    expect(b?.identity.subject).toBe(a?.identity.subject);
    // Shown as a token: its session is asked, and says the same (and the `ember.claims` of the object behind this verifier).
    const shown = await auth.verifyDetailed(cookieValue);
    expect(shown?.via).toBe("session");
    expect(shown?.identity).toMatchObject(b!.identity);

    const c = await auth.verifyDetailed(sessionToken);
    expect(c?.via).toBe("session");
    expect(c?.identity.subject).toBe(a?.identity.subject);
    expect(c?.identity.claims?.sid).toBe(a?.identity.claims?.sid);

    // Session cookie only (no cookie cache) → DO lookup.
    const onlyToken = `acme.session_token=${alice.jar.get("acme.session_token")}`;
    expect((await auth.verifyRequestDetailed(new Request(`${ORIGIN}/x`, { headers: { cookie: onlyToken } })))?.via).toBe("session");

    // Through the Worker route too.
    const who = await new Client().req("/whoami", { headers: { authorization: `Bearer ${jwt}` } });
    expect(who.json.via).toBe("jwt");

    // Tampered / garbage tokens.
    // The signature's first character: all 6 of its bits decode, so the bytes always change (a tail can leave them equal).
    const [jh, jp, js] = jwt.split(".") as [string, string, string];
    const bad = [jh, jp, (js[0] === "A" ? "B" : "A") + js.slice(1)].join(".");
    expect(await auth.verify(bad)).toBeNull();
    expect(await auth.verify(cookieValue.slice(0, -3) + "xyz")).toBeNull();
    expect(await auth.verify("not-a-session")).toBeNull();
  });

  it("verify: sensitive mode always asks the DO", async () => {
    const live = await auth.verifyDetailed(jwt, { sensitive: true });
    expect(live?.via).toBe("session");
    // The token's issue time is kept (a shard's revocation reads it), and so on the plain JWT path.
    const iat = JSON.parse(atob(jwt.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))).iat;
    expect(live?.identity.iat).toBe(iat);
    expect((await auth.verifyDetailed(jwt))?.identity.iat).toBe(iat);
    expect((await auth.verifyDetailed(alice.jar.get("acme.session_data")!, { sensitive: true }))?.via).toBe("session");
    expect((await auth.verifySensitive(sessionToken))?.subject).toBeTruthy();
  });

  it("verify: static JWKS embedded at deploy needs no fetch; unknown kid triggers one refresh", async () => {
    const keys = (await new Client().req("/api/auth/jwks")).json;
    let fetches = 0;
    const v = createVerifier({
      issuer: ORIGIN,
      jwks: { static: keys, fetch: async () => (fetches++, keys) },
      lookup: async () => null,
    });
    expect((await v.verifyDetailed(jwt))?.via).toBe("jwt");
    expect(fetches).toBe(0);
    const stale = createVerifier({
      jwks: { static: { keys: [{ ...keys.keys[0], kid: "old-key" }] }, fetch: async () => (fetches++, keys), cooldownMs: 0 },
      lookup: async () => null,
    });
    expect((await stale.verifyDetailed(jwt))?.via).toBe("jwt");
    expect(fetches).toBe(1);
  });

  it("verify: an expired set without the token's kid waits for the TTL refresh, not the cooldown", async () => {
    const keys = (await new Client().req("/api/auth/jwks")).json;
    let t = 0;
    let fetches = 0;
    const v = createVerifier({
      jwks: { static: { keys: [{ ...keys.keys[0], kid: "old-key" }] }, fetch: async () => (fetches++, keys), ttlMs: 1000, cooldownMs: 60_000 },
      lookup: async () => null,
      now: () => t,
    });
    // A failed unknown-kid fetch long ago is not what holds this one back; the TTL refresh brings the kid.
    t = 5000;
    expect((await v.verifyDetailed(jwt))?.via).toBe("jwt");
    expect(fetches).toBe(1);
  });

  it("verify: a JWKS refresh that never settles (its request ended) stops holding refreshes after a while", async () => {
    const keys = (await new Client().req("/api/auth/jwks")).json;
    let t = 0;
    let fetches = 0;
    const v = createVerifier({
      jwks: {
        static: { keys: [{ ...keys.keys[0], kid: "old-key" }] },
        // The first fetch hangs forever (cut short with the request that started it); later ones answer.
        fetch: () => (++fetches === 1 ? new Promise<never>(() => {}) : Promise.resolve(keys)),
        ttlMs: 1000,
        cooldownMs: 0,
      },
      lookup: async () => null,
      now: () => t,
    });
    t = 5000;
    void v.publicJwks(0); // starts the fetch that never settles
    t = 20_000;
    expect((await v.verifyDetailed(jwt))?.via).toBe("jwt");
    expect(fetches).toBe(2);
  });

  it("verify: an unknown kid arriving while a refresh is under way (not yet stuck) waits for it, with no second fetch", async () => {
    const keys = (await new Client().req("/api/auth/jwks")).json;
    let t = 0;
    let fetches = 0;
    let answer!: (k: unknown) => void;
    const v = createVerifier({
      jwks: {
        static: { keys: [{ ...keys.keys[0], kid: "old-key" }] },
        // The first fetch answers when the test says so; a second one would be counted.
        fetch: () => (++fetches === 1 ? new Promise((r) => (answer = r)) : Promise.resolve(keys)) as Promise<typeof keys>,
        ttlMs: 1000,
        cooldownMs: 60_000,
      },
      lookup: async () => null,
      now: () => t,
    });
    t = 5000;
    const refreshing = v.publicJwks(0); // starts the refresh
    t = 8000; // 3 s in: slow, not stuck
    const verified = v.verifyDetailed(jwt);
    await new Promise((r) => setTimeout(r, 10));
    expect(fetches).toBe(1);
    answer(keys);
    expect((await verified)?.via).toBe("jwt");
    expect(fetches).toBe(1);
    await refreshing;
  });

  it("SSO: another project verifies via the identity project's remote JWKS", async () => {
    const sso = remoteAuth({ from: ORIGIN, fetch: (input, init) => worker.fetch(input as string, init) });
    const r = await sso.verifyDetailed(jwt);
    expect(r?.via).toBe("jwt");
    expect(r?.identity.claims?.email).toBe(aliceEmail);
    expect((await sso.verifyDetailed(sessionToken))?.via).toBe("session");
    expect(await sso.verify(jwt, { sensitive: true })).toBeNull(); // fails closed
    const wrongIssuer = remoteAuth({ from: "https://id.other.test", fetch: (input, init) => worker.fetch(String(input).replace("https://id.other.test", ORIGIN), init) });
    expect(await wrongIssuer.verify(jwt)).toBeNull();
  });

  it("profile sync hook fires on update", async () => {
    expect((await alice.req("/api/auth/update-user", { body: { name: "Alice B" } })).status).toBe(200);
    expect(userEvents).toContainEqual({ event: "update", email: aliceEmail });
  });

  it("user writes are journaled by triggers in the same transaction (outbox crash gap)", async () => {
    const id = (await auth.stub().userForSync("nope")) === null;
    expect(id).toBe(true);
    const rows = await runInDurableObject(auth.stub() as unknown as DurableObjectStub, (_i, state) =>
      state.storage.sql.exec(`SELECT u.email, j.event FROM _ember_user_journal j JOIN "user" u ON u.id = j.user_id ORDER BY j.seq`).toArray(),
    );
    // The test hook does not consume journal rows (the runtime outbox does): every write of alice is there.
    expect(rows.filter((r) => r.email === aliceEmail).map((r) => r.event)).toEqual(expect.arrayContaining(["create", "update"]));
    const alicesId = (rows.length && (await runInDurableObject(auth.stub() as unknown as DurableObjectStub, (_i, state) => state.storage.sql.exec(`SELECT id FROM "user" WHERE email = ?`, aliceEmail).toArray()[0]?.id))) as string;
    expect(await auth.stub().userForSync(alicesId)).toMatchObject({ id: alicesId, email: aliceEmail, name: "Alice B" });
  });

  it("the journal triggers are re-created on boot, so a schema change reaches the delete trigger's body", async () => {
    const stub = auth.stub() as unknown as DurableObjectStub;
    // A trigger left by an older schema (e.g. before an ADD COLUMN): same name, stale column list.
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec(`DROP TRIGGER IF EXISTS "_ember_user_journal_delete"`);
      state.storage.sql.exec(
        `CREATE TRIGGER "_ember_user_journal_delete" AFTER DELETE ON "user" BEGIN INSERT INTO "_ember_user_journal" (user_id, event, at, data) VALUES (OLD.id, 'delete', 0, json_object('id', OLD.id)); END`,
      );
    });
    await evictDurableObject(stub);
    const body = await runInDurableObject(auth.stub() as unknown as DurableObjectStub, (_i, state) =>
      String(state.storage.sql.exec(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = '_ember_user_journal_delete'`).toArray()[0]?.sql),
    );
    expect(body).toContain("'email'");
    expect(body).toContain("'emailVerified', CASE WHEN");
  });

  it("revocation: after sign-out the DO path rejects, a cached value shown as a token too; a JWT and the cache among a request's cookies stay valid until exp unless sensitive", async () => {
    const cookieValue = alice.jar.get("acme.session_data")!;
    expect((await alice.req("/api/auth/sign-out", { body: {} })).status).toBe(200);
    expect(await auth.verify(sessionToken)).toBeNull();
    expect((await auth.verifyDetailed(jwt))?.via).toBe("jwt");
    expect(await plainVerifier.verifyDetailed(cookieValue)).toBeNull();
    expect((await plainVerifier.verifyRequestDetailed(new Request(`${ORIGIN}/x`, { headers: { cookie: `acme.session_data=${cookieValue}` } })))?.via).toBe("cookie-cache");
    expect(await auth.verify(cookieValue)).toBeNull();
    expect(await auth.verify(jwt, { sensitive: true })).toBeNull();
    expect(await auth.verify(cookieValue, { sensitive: true })).toBeNull();
    expect(await new Client().req("/whoami?sensitive", { headers: { authorization: `Bearer ${jwt}` } }).then((r) => r.status)).toBe(401);
  });
});

describe("password changes (Worker-side hash + verify)", () => {
  it("change-password verifies the current password and hashes the new one in the Worker", async () => {
    const c = new Client();
    const email = `carol-${rnd()}@x.test`;
    expect((await signUp(c, email)).status).toBe(200);
    const bad = await c.req("/api/auth/change-password", { body: { currentPassword: "not-it-123", newPassword: "brand new password" } });
    expect(bad.status).toBe(400);
    const ok = await c.req("/api/auth/change-password", { body: { currentPassword: password, newPassword: "brand new password" } });
    expect(ok.status).toBe(200);
    expect((await signIn(new Client(), email)).status).toBe(401);
    expect((await signIn(new Client(), email, "brand new password")).status).toBe(200);
  });

  it("reset-password via emailed token", async () => {
    const c = new Client();
    const email = `dave-${rnd()}@x.test`;
    expect((await signUp(c, email)).status).toBe(200);
    expect((await c.req("/api/auth/request-password-reset", { body: { email, redirectTo: "/reset" } })).status).toBe(200);
    const { token } = takeMail("reset", email);
    expect((await c.req("/api/auth/reset-password", { body: { token, newPassword: "reset password 456" } })).status).toBe(200);
    expect((await signIn(new Client(), email, "reset password 456")).status).toBe(200);
  });
});

describe("plugins", () => {
  it("organization: create, invite, verify email, accept, roles", async () => {
    const owner = new Client();
    const member = new Client();
    const ownerEmail = `owner-${rnd()}@x.test`;
    const memberEmail = `member-${rnd()}@x.test`;
    expect((await signUp(owner, ownerEmail)).status).toBe(200);
    expect((await signUp(member, memberEmail)).status).toBe(200);
    const slug = `acme-${rnd()}`;
    const org = await owner.req("/api/auth/organization/create", { body: { name: "Acme", slug } });
    expect(org.status).toBe(200);
    expect((await owner.req("/api/auth/organization/invite-member", { body: { email: memberEmail, role: "member", organizationId: org.json.id } })).status).toBe(200);
    takeMail("invite", memberEmail);
    await verifyEmail(member, memberEmail);
    const list = await member.req("/api/auth/organization/list-user-invitations");
    expect(list.json, JSON.stringify(list.json)).toHaveLength(1);
    expect((await member.req("/api/auth/organization/accept-invitation", { body: { invitationId: list.json[0].id } })).status).toBe(200);
    const full = await owner.req(`/api/auth/organization/get-full-organization?organizationId=${org.json.id}`);
    const roles = Object.fromEntries(full.json.members.map((m: any) => [m.user.email, m.role]));
    expect(roles).toEqual({ [ownerEmail]: "owner", [memberEmail]: "member" });
    // Active org flows into the JWT `org` claim.
    expect((await owner.req("/api/auth/organization/set-active", { body: { organizationId: org.json.id } })).status).toBe(200);
    const token = (await owner.req("/api/auth/token")).json.token;
    expect((await auth.verify(token))?.claims?.org).toBe(org.json.id);
  });

  it("adminRevoke answers the claims the runtime derives revoke targets from, read before the delete (catalog §7.2, W22)", async () => {
    const owner = new Client();
    const email = `rv-${rnd()}@x.test`;
    expect((await signUp(owner, email, "Revoked")).status).toBe(200);
    const a = await owner.req("/api/auth/organization/create", { body: { name: "A", slug: `rv-a-${rnd()}` } });
    const b = await owner.req("/api/auth/organization/create", { body: { name: "B", slug: `rv-b-${rnd()}` } });
    expect([a.status, b.status]).toEqual([200, 200]);
    const got = (await owner.req("/api/auth/get-session")).json;
    const userId = got.user.id as string;
    const r = await auth.stub().adminRevoke({ userId });
    // `plan` is the test config's `ember.claims`, run over the session rows as the token mint runs it.
    expect(r).toEqual({ revoked: 1, claims: { email: [email], name: ["Revoked"], emailVerified: [], sid: [got.session.id], org: [a.json.id, b.json.id].sort(), plan: ["free"] } });
    // Revoked: the sessions are gone; the user row (and so the claims) stays.
    expect((await auth.stub().adminRevoke({ userId })).revoked).toBe(0);
    expect(await auth.stub().adminRevoke({ userId: `usr_${rnd()}` })).toEqual({ revoked: 0 });
  });

  it("two-factor TOTP: enable (password checked in the Worker), sign-in requires TOTP", async () => {
    const c = new Client();
    const email = `tf-${rnd()}@x.test`;
    expect((await signUp(c, email)).status).toBe(200);
    expect((await c.req("/api/auth/two-factor/enable", { body: { password: "wrong-password-1" } })).status).toBe(400);
    const en = await c.req("/api/auth/two-factor/enable", { body: { password } });
    expect(en.status).toBe(200);
    const otp = createOTP(base32.decode(new URL(en.json.totpURI).searchParams.get("secret")!));
    expect((await c.req("/api/auth/two-factor/verify-totp", { body: { code: await otp.totp() } })).status).toBe(200);
    const fresh = new Client();
    const si = await signIn(fresh, email);
    expect(si.json.twoFactorRedirect).toBe(true);
    expect((await fresh.req("/api/auth/two-factor/verify-totp", { body: { code: await otp.totp() } })).status).toBe(200);
    const gs = await fresh.req("/api/auth/get-session");
    expect(gs.json.user.twoFactorEnabled).toBe(true);
  });

  it("magic link (captured sender)", async () => {
    const c = new Client();
    const email = `ml-${rnd()}@x.test`;
    expect((await c.req("/api/auth/sign-in/magic-link", { body: { email, callbackURL: "/" } })).status).toBe(200);
    const { token } = takeMail("magic-link", email);
    const v = await c.req(`/api/auth/magic-link/verify?token=${token}&callbackURL=/`);
    expect(v.status).toBeLessThan(400);
    expect((await c.req("/api/auth/get-session")).json.user.email).toBe(email);
    expect(userEvents).toContainEqual({ event: "create", email });
  });

  it("email OTP sign-in (captured sender)", async () => {
    const c = new Client();
    const email = `otp-${rnd()}@x.test`;
    expect((await c.req("/api/auth/email-otp/send-verification-otp", { body: { email, type: "sign-in" } })).status).toBe(200);
    const { token: otp } = takeMail("otp", email);
    expect((await c.req("/api/auth/sign-in/email-otp", { body: { email, otp: "000000" === otp ? "111111" : "000000" } })).status).toBe(400);
    const ok = await c.req("/api/auth/sign-in/email-otp", { body: { email, otp } });
    expect(ok.status).toBe(200);
    expect((await c.req("/api/auth/get-session")).json.user.email).toBe(email);
  });

  it("api-key: create a key and use it as a session", async () => {
    const c = new Client();
    const email = `ak-${rnd()}@x.test`;
    expect((await signUp(c, email)).status).toBe(200);
    const created = await c.req("/api/auth/api-key/create", { body: { name: "ci" } });
    expect(created.status).toBe(200);
    const key = created.json.key as string;
    const gs = await new Client().req("/api/auth/get-session", { headers: { "x-api-key": key } });
    expect(gs.json?.user?.email).toBe(email);
    expect((await new Client().req("/api/auth/get-session", { headers: { "x-api-key": key + "x" } })).json?.user).toBeUndefined();
  });

  it("delete-user verifies the password in the Worker and fires the profile hook", async () => {
    const c = new Client();
    const email = `del-${rnd()}@x.test`;
    expect((await signUp(c, email)).status).toBe(200);
    expect((await c.req("/api/auth/delete-user", { body: { password: "nope-nope-nope" } })).status).toBe(400);
    expect((await c.req("/api/auth/delete-user", { body: { password } })).status).toBe(200);
    expect(userEvents).toContainEqual({ event: "delete", email });
  });

  it("the DO never hashed a password (strictHashing would have thrown)", async () => {
    const s = await stats();
    expect(s.localHashes).toBe(0);
    expect(s.plannedHashes).toBeGreaterThan(5);
    expect(s.plannedVerifies).toBeGreaterThan(5);
  });
});

describe("the function form, server-side calls, import", () => {
  it("options from env: a sign-up from the blocked domain is refused before it is stored", async () => {
    const email = `eve-${rnd()}@blocked.test`;
    const r = await signUp(new Client(), email, "Eve");
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(await auth.stub().credentialHash({ email })).toBeNull();
  });

  it("a hook reaches a binding: the session hook recorded the new session in another Durable Object", async () => {
    const c = new Client();
    const r = await signUp(c, `hook-${rnd()}@x.test`, "Hook");
    expect(r.status).toBe(200);
    const box = env.SQLBOX.get(env.SQLBOX.idFromName("hooks")) as unknown as { entries(): Promise<string[]> };
    expect(await box.entries()).toContain(`session:${r.json.user.id}`);
  });

  it("api runs an endpoint in the DO: getSession by bearer, a server-side revoke, and Better Auth's errors as data", async () => {
    const c = new Client();
    const email = `api-${rnd()}@x.test`;
    const token = (await signUp(c, email, "Api")).headers.get("set-auth-token")!;
    const headers: [string, string][] = [["authorization", `Bearer ${token}`]];
    const got = await auth.api("getSession", { headers, query: { disableCookieCache: true } });
    expect(got).toMatchObject({ ok: true, value: { user: { email } } });
    expect(await auth.api("revokeSessions", { headers })).toMatchObject({ ok: true });
    expect(await auth.api("getSession", { headers, query: { disableCookieCache: true } })).toEqual({ ok: true, value: null });
    expect(await auth.api("revokeSessions", { headers })).toMatchObject({ ok: false, error: { status: 401 } });
    expect(await auth.api("noSuchEndpoint")).toMatchObject({ ok: false, error: { status: 404, code: "UNKNOWN_ENDPOINT" } });
    expect(await auth.api("constructor")).toMatchObject({ ok: false, error: { code: "UNKNOWN_ENDPOINT" } });
  });

  it("importUsers keeps ids and password hashes (the imported user signs in), and skips rows already there", async () => {
    const id = `usr_${rnd()}`;
    const email = `imported-${rnd()}@x.test`;
    const hash = await defaultHasher.hash(password);
    const at = "2026-01-02T03:04:05.000Z";
    const rows = {
      users: [{ id, email, name: "Imported", emailVerified: 1, image: null, createdAt: at, updatedAt: Date.parse(at) }],
      accounts: [{ id: `acc_${rnd()}`, accountId: id, providerId: "credential", userId: id, password: hash, createdAt: at, updatedAt: at }],
    };
    expect(await auth.stub().importUsers(rows)).toEqual({ ok: true, users: 1, accounts: 1, skipped: 0 });
    expect(await auth.stub().importUsers(rows)).toEqual({ ok: true, users: 0, accounts: 0, skipped: 2 });
    // A copy runs no hook and leaves no journal row the outbox alarm would recover as a `create`.
    expect(userEvents).not.toContainEqual({ event: "create", email });
    const journal = await runInDurableObject(env.AUTH.get(env.AUTH.idFromName("auth")), (_o, state) =>
      state.storage.sql.exec(`SELECT count(*) AS n FROM "_ember_user_journal" WHERE user_id = ?`, id).toArray()[0]!.n,
    );
    expect(journal).toBe(0);
    const r = await signIn(new Client(), email);
    expect(r.status).toBe(200);
    expect(r.json.user).toMatchObject({ id, email, emailVerified: true });
  });

  it("a large import leaves no `create` journal row for the imported users, and the others' rows alone", async () => {
    const other = `other-${rnd()}@x.test`;
    expect((await signUp(new Client(), other, "Other")).status).toBe(200);
    const users = Array.from({ length: 300 }, (_, i) => ({ id: `bulk_${rnd()}_${i}`, email: `bulk-${rnd()}-${i}@x.test`, name: "Bulk", emailVerified: 0, createdAt: Date.now(), updatedAt: Date.now() }));
    expect(await auth.stub().importUsers({ users })).toEqual({ ok: true, users: 300, accounts: 0, skipped: 0 });
    const counts = await runInDurableObject(env.AUTH.get(env.AUTH.idFromName("auth")), (_o, state) => ({
      imported: state.storage.sql.exec(`SELECT count(*) AS n FROM "_ember_user_journal" WHERE user_id IN (SELECT value FROM json_each(?))`, JSON.stringify(users.map((u) => u.id))).one().n,
      other: state.storage.sql.exec(`SELECT count(*) AS n FROM "_ember_user_journal" j JOIN "user" u ON u.id = j.user_id WHERE u.email = ? AND j.event = 'create'`, other).one().n,
    }));
    expect(counts).toEqual({ imported: 0, other: 1 });
  });

  it("the DO's direct reads (one JOIN) answer what Better Auth's adapter does: lookupSession by id, credentialHash by email", async () => {
    const email = `direct-${rnd()}@x.test`;
    // The object of an app without `ember.claims` (with them the app's function reads the whole rows).
    const up = await new Client().req("/api/auth/sign-up/email", { body: { email, password, name: "Direct" }, headers: { "x-auth": "plain" } });
    expect(up.status).toBe(200);
    await runInDurableObject(env.AUTH_PLAIN.get(env.AUTH_PLAIN.idFromName("auth")), async (instance, state) => {
      type Ctx = { adapter: { findOne(o: unknown): Promise<any> }; internalAdapter: { findUserById(id: string): Promise<any>; findUserByEmail(e: string, o: unknown): Promise<any> } };
      const o = instance as unknown as AuthRpc & { auth: { $context: Promise<Ctx> } };
      const ctx = await o.auth.$context;
      const session = await ctx.adapter.findOne({ model: "session", where: [{ field: "userId", value: up.json.user.id }] });
      const user = await ctx.internalAdapter.findUserById(session.userId);
      const direct = await o.lookupSession({ sessionId: session.id });
      expect(direct).toEqual(toSessionInfo({ session, user }));
      expect(direct).toMatchObject({ userId: up.json.user.id, email, name: "Direct", emailVerified: false, org: null });
      const found = await ctx.internalAdapter.findUserByEmail(email, { includeAccounts: true });
      const acc = found.accounts.find((a: { providerId: string; accountId: string }) => a.providerId === "credential" && a.accountId === found.user.id);
      expect(acc.password).toMatch(/:/);
      expect(await o.credentialHash({ email: email.toUpperCase() })).toBe(acc.password);
      expect(await o.credentialHash({ email: `nobody-${rnd()}@x.test` })).toBeNull();
      expect(await o.lookupSession({ sessionId: `nope-${rnd()}` })).toBeNull();
      // A user without a credential account (a social sign-up, say): no hash.
      state.storage.sql.exec(`UPDATE "account" SET "providerId" = 'github' WHERE "userId" = ?`, found.user.id);
      expect(await o.credentialHash({ email })).toBeNull();
      state.storage.sql.exec(`UPDATE "account" SET "providerId" = 'credential' WHERE "userId" = ?`, found.user.id);
      // Expired: no session.
      state.storage.sql.exec(`UPDATE "session" SET "expiresAt" = ? WHERE "id" = ?`, new Date(Date.now() - 1000).toISOString(), session.id);
      expect(await o.lookupSession({ sessionId: session.id })).toBeNull();
    });
  });

  it("lookupSession by token: Better Auth's refusal is no session (null); any other failure could not check it and is thrown (#424)", async () => {
    await runInDurableObject(env.AUTH.get(env.AUTH.idFromName("auth")), async (instance) => {
      const o = instance as unknown as AuthRpc & { session?: unknown };
      const token = "a".repeat(32);
      try {
        // The session store fails (storage, a 5xx): thrown, so the Worker answers 503, not 401.
        o.session = async () => {
          throw new Error("injected: storage operation failed");
        };
        await expect(o.lookupSession({ token })).rejects.toThrow("injected: storage operation failed");
        o.session = async () => {
          throw new APIError("INTERNAL_SERVER_ERROR", { message: "injected" });
        };
        await expect(o.lookupSession({ token })).rejects.toThrow("injected");
        // Better Auth refuses the credential (an invalid or rate-limited key): no session, as before.
        for (const status of ["UNAUTHORIZED", "FORBIDDEN", "TOO_MANY_REQUESTS"] as const) {
          o.session = async () => {
            throw new APIError(status, { message: "refused" });
          };
          expect(await o.lookupSession({ token })).toBeNull();
        }
      } finally {
        delete o.session;
      }
      expect(await o.lookupSession({ token })).toBeNull();
      // A value no header can carry (a newline, a NUL: what `?token=` may hold) is no credential: null, never a throw.
      for (const t of ["a\nb", "a\u0000b", `${"x".repeat(70)}\n`]) expect(await o.lookupSession({ token: t })).toBeNull();
    });
  });

  it("importUsers is all or nothing: a row SQLite refuses leaves nothing imported, and says why; so does a row without an id", async () => {
    const id = `usr_${rnd()}`;
    const email = `twice-${rnd()}@x.test`;
    const user = (uid: string) => ({ id: uid, email, name: "Twice", emailVerified: false, createdAt: 0, updatedAt: 0 });
    // The second row takes the first one's address: the unique index refuses it, and the first is rolled back.
    expect(await auth.stub().importUsers({ users: [user(id), user(`usr_${rnd()}`)] })).toMatchObject({ ok: false, error: expect.stringMatching(/UNIQUE/) });
    expect(await auth.stub().userForSync(id)).toBeNull();
    expect(await auth.stub().importUsers({ users: [user(id), { email: "no-id@x.test" }] })).toEqual({ ok: false, error: "a user row without an id" });
    // Malformed input answers why, over RPC, instead of throwing.
    expect(await auth.stub().importUsers({} as never)).toEqual({ ok: false, error: "users must be an array" });
    expect(await auth.stub().importUsers(null as never)).toEqual({ ok: false, error: "users must be an array" });
    expect(await auth.stub().importUsers({ users: [], accounts: "x" } as never)).toEqual({ ok: false, error: "accounts must be an array" });
    expect(await auth.stub().importUsers({ users: [user(id), null] } as never)).toEqual({ ok: false, error: "a user row that is not an object" });
    expect(await auth.stub().importUsers({ users: [], accounts: [[1]] } as never)).toEqual({ ok: false, error: "an account row that is not an object" });
    expect(await auth.stub().userForSync(id)).toBeNull();
  });
});

describe("key rotation", () => {
  it("rotateKeys retires the signing key, mints a new kid, and old tokens keep verifying", async () => {
    const c = new Client();
    const email = `rot-${rnd()}@x.test`;
    expect((await signUp(c, email)).status).toBe(200);
    const before = (await c.req("/api/auth/token")).json.token as string;
    const kidOf = (t: string) => JSON.parse(atob(t.split(".")[0]!.replace(/-/g, "+").replace(/_/g, "/"))).kid as string;
    const oldKid = kidOf(before);
    const jwks = await auth.rotateKeys();
    const kids = jwks.keys.map((k) => k.kid);
    expect(kids).toContain(oldKid); // still published (grace period)
    const after = (await c.req("/api/auth/token")).json.token as string;
    expect(kidOf(after)).not.toBe(oldKid);
    expect(kids).toContain(kidOf(after));
    expect((await auth.verify(before))?.subject).toBeTruthy();
    expect((await auth.verify(after))?.subject).toBe((await auth.verify(before))?.subject);
  });
});
