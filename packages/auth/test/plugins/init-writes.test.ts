/**
 * #497, the security review's M1: Better Auth reads options per request, so what a plugin's `init` writes in place holds
 * at every N. A view built again at each read lost the write, and a hook that denies stopped denying.
 */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ORIGIN, password, rnd } from "./helpers.ts";
import { deleted, hidden, INIT_WRITES_SHARDS, initWrites, noSession } from "./init-writes.ts";

describe.each([1, INIT_WRITES_SHARDS])("N = %i: what a plugin's init writes in place", (N) => {
  const auth = initWrites[N === 1 ? "one" : "four"];
  const post = async (path: string, token: string | null, body: unknown) => {
    const res = (await auth.fetch(new Request(`${ORIGIN}/api/auth${path}`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }), env as never))!;
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as { id: string; token: string; user: { id: string } } };
  };
  const emailOf = (kind: "allowed" | "blocked") => `${kind}-${rnd()}@example.test`;
  const signUp = async (email: string) => {
    const r = await post("/sign-up/email", null, { email, password, name: "Synthetic" });
    expect(r.status).toBe(200);
    return r.body;
  };

  it("organizationHooks, through the plugin and through the app's own object", async () => {
    const { token } = await signUp(emailOf("allowed"));
    const create = (name: string) => post("/organization/create", token, { name, slug: `init-writes-${rnd()}` });
    expect((await create("blocked")).status).toBe(403);
    const org = await create("Synthetic");
    expect(org.status).toBe(200);
    const invite = async (kind: "allowed" | "blocked") => (await post("/organization/invite-member", token, { email: emailOf(kind), role: "member", organizationId: org.body.id })).status;
    expect([await invite("blocked"), await invite("allowed")]).toEqual([403, 200]);
    const rename = async (name: string) => (await post("/organization/update", token, { organizationId: org.body.id, data: { name } })).status;
    expect([await rename("blocked"), await rename("Renamed")]).toEqual([403, 200]);
  });

  it("user.deleteUser and user.changeEmail", async () => {
    const [kept, gone] = [emailOf("blocked"), emailOf("allowed")];
    const { token } = await signUp(kept);
    expect((await post("/delete-user", token, { password })).status).toBe(403);
    expect((await post("/sign-in/email", null, { email: kept, password })).status).toBe(200);
    // Without `updateEmailWithoutVerification` this answers 400: the app sends no verification email.
    expect((await post("/change-email", token, { newEmail: emailOf("allowed") })).status).toBe(200);
    expect((await post("/delete-user", (await signUp(gone)).token, { password })).status).toBe(200);
    expect(deleted).toEqual([gone]);
    deleted.length = 0;
  });

  it("databaseHooks.session.create.before denies one user's session, and the others' work", async () => {
    const email = emailOf("allowed");
    const { user } = await signUp(email);
    const signIn = async () => post("/sign-in/email", null, { email, password });
    noSession.add(user.id);
    expect((await signIn()).status).not.toBe(200);
    noSession.delete(user.id);
    const again = await signIn();
    expect(again.status).toBe(200);
    // The session is found where its token routes: at N > 1 Ember's own part of the hook still ran.
    expect((await post("/change-password", again.body.token, { currentPassword: password, newPassword: `${password}2` })).status).toBe(200);
  });

  // At one Auth DO there is no reservation: SQLite's unique index refuses the loser, which Better Auth answers itself.
  it.skipIf(N === 1)("emailAndPassword.autoSignIn: false hides that an email exists, from a sign-up that lost the race for it too", async () => {
    // Another shard's sign-up holds the email and has not written its user yet, so Better Auth finds no such user.
    const lost = async () => {
      const email = emailOf("allowed");
      const m = { kind: "email", key: email, home: 0, r: `r-${rnd()}`, owner: null, sentAt: Date.now() };
      const asked = await Promise.all(Array.from({ length: N }, (_, k) => env.AUTH_INIT_WRITES_FOUR.getByName(k === 0 ? "auth" : `auth:${k}`)).map((s) => (s as unknown as { reserve(m: object): Promise<string> }).reserve(m).catch(() => null)));
      expect(asked.filter(Boolean)).toEqual(["grant"]);
      return (await post("/sign-up/email", null, { email, password, name: "Synthetic" })).status;
    };
    expect(await lost()).toBe(422);
    hidden.on = true;
    expect(await lost().finally(() => (hidden.on = false))).toBe(200);
  });
});
