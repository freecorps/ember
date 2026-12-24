/**
 * #611 on in-process Auth DOs (`directory-harness.ts`): a second `member` row refused wherever the write came from.
 * - an SSO sign-in whose provisioning loses the race signs the person in, at one Auth DO and on two Auth shards;
 * - a create sent to the organization's Auth shard: refused at once outside a transaction; after a commit, it is done
 *   if the row there says the same;
 * - `update` and `updateMany` of the adapter, which no command and no endpoint of Better Auth reaches with these fields.
 * (Better Auth's own endpoints and the commands: test/plugins/one-member.test.ts.)
 */
import { DatabaseSync } from "node:sqlite";
import { runWithEndpointContext, runWithTransaction } from "@better-auth/core/context";
import { sso } from "@better-auth/sso";
import { organization } from "better-auth/plugins";
import { afterEach, describe, expect, it, vi } from "vitest";
import { oneMemberDDL } from "../../src/one-member.ts";
import { cluster, pluginsConfig, type Cluster } from "./directory-harness.ts";
import { Browser, samlParties } from "./saml.ts";

const PASSWORD = "password-1234";
const ALREADY = { code: "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION", message: "User is already a member of this organization" };
type Row = Record<string, unknown>;
type Adapter = Record<"create" | "findOne" | "update" | "updateMany", (o: Row) => Promise<unknown>>;

afterEach(() => vi.restoreAllMocks());

// The organization on shard 0; the person, and whoever writes for them, on the last one.
describe.each([1, 2])("N = %i", (n) => {
  const [O, H] = [0, n - 1];
  async function world(getRole?: () => Promise<"member">) {
    const providers: Row[] = [];
    const config = pluginsConfig({
      plugins: [organization({ async sendInvitationEmail() {} }), sso({ defaultSSO: providers as never, saml: { allowIdpInitiated: true }, ...(getRole ? { organizationProvisioning: { getRole } } : {}) })],
    });
    const c: Cluster = await cluster(n, n === 1 ? { config, plain: true } : { config, router: {} });
    const owner = await c.call(O, "signUpEmail", { body: { email: "owner@example.com", password: PASSWORD, name: "Owner" }, returnHeaders: true });
    const cookie = owner.headers.getSetCookie().map((s: string) => s.split(";")[0]).join("; ");
    const organizationOf = async (slug: string) => (await c.call(O, "createOrganization", { body: { name: "Corp", slug }, headers: new Headers({ cookie }) })) as { id: string };
    const org = await organizationOf("corp");
    const person = async (email: string) => ((await c.call(H, "signUpEmail", { body: { email, password: PASSWORD, name: "Person" } })) as { user: { id: string } }).user.id;
    const members = (user: string) => c.shards[O]!.store.peek(`SELECT "id", "role" FROM "member" WHERE "userId" = ? AND "organizationId" = ?`, user, org.id);
    const adapter = async (i: number) => ((await c.shards[i]!.auth.$context) as unknown as { adapter: Adapter }).adapter;
    const join = (userId: string, role = "admin") => c.call(O, "addMember", { body: { userId, organizationId: org.id, role } });
    const row = (userId: string, role = "member") => ({ model: "member", data: { organizationId: org.id, userId, role, createdAt: new Date() } });
    return { c, org, organizationOf, providers, person, members, adapter, join, row };
  }

  it.each(n === 1 ? [0] : [0, 1])("an SSO sign-in on shard %i while somebody adds them: signed in, the member they were made", async (acsShard) => {
    let race: () => Promise<void> = async () => {};
    // Better Auth asks for the role after it looked for a member, and then writes one.
    const w = await world(async () => (await race(), "member"));
    const email = "race@corp.test";
    const user = await w.person(email);
    const { idp, sp, acs } = await samlParties(w.providers, "corp-saml", w.org.id);
    w.providers.at(-1)!.domainVerified = true;
    w.c.shards[H]!.store.sql.exec(`UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?`, user);
    race = async () => void (await w.join(user));
    const response = await idp.createLoginResponse(sp, { extract: { request: { id: "" } } } as never, "post", { email });
    const browser = new Browser(w.c, acsShard);
    const done = await browser.req(acs, { form: { SAMLResponse: response.context } });
    expect(done.status, done.text).toBe(302);
    expect(done.headers.get("location")).not.toMatch(/error/);
    expect([...browser.jar.keys()].some((k) => k.endsWith("session_token"))).toBe(true);
    expect(w.members(user)).toMatchObject([{ role: "admin" }]);
  });

  it("only the endpoints that sign somebody in take the row there is for theirs", async () => {
    const w = await world();
    const user = await w.person("paths@example.com");
    await w.join(user);
    const there = w.members(user)[0]!.id;
    const create = async (path: string | undefined) => {
      const db = await w.adapter(H);
      const run = () => db.create(w.row(user));
      return path === undefined ? run() : runWithEndpointContext({ path, context: await w.c.shards[H]!.auth.$context } as never, run);
    };
    for (const path of ["/sso/callback/:providerId", "/sso/callback", "/sso/saml2/sp/acs/:providerId", "/callback/:id"]) expect(await create(path), path).toMatchObject({ id: there, role: "admin" });
    for (const path of [undefined, "/organization/accept-invitation", "/organization/add-member", "/sign-in/email", "/callbacks"]) await expect(create(path), String(path)).rejects.toMatchObject({ status: "BAD_REQUEST", body: ALREADY });
    expect(w.members(user)).toHaveLength(1);
  });

  it("the adapter's update and updateMany onto another member's row: the same refusal, nothing written; the same values are no change", async () => {
    const w = await world();
    const [a, b] = [await w.person("a@example.com"), await w.person("b@example.com")];
    for (const u of [a, b]) await w.join(u);
    const db = await w.adapter(O);
    const [idA, idB] = [w.members(a)[0]!.id, w.members(b)[0]!.id];
    const where = [{ field: "id", value: idB }];
    for (const op of ["update", "updateMany"] as const) await expect(db[op]({ model: "member", where, update: { userId: a, role: "member" } }), op).rejects.toMatchObject({ status: "BAD_REQUEST", body: ALREADY });
    expect([w.members(a), w.members(b)]).toEqual([[{ id: idA, role: "admin" }], [{ id: idB, role: "admin" }]]);
    // Into another organization they are in already, by the organization alone; into one they are not in, it is their only row there.
    const [taken, free] = [(await w.organizationOf("taken")).id, (await w.organizationOf("free")).id];
    await db.create({ model: "member", data: { ...w.row(b).data, organizationId: taken } });
    for (const op of ["update", "updateMany"] as const) await expect(db[op]({ model: "member", where, update: { organizationId: taken } }), op).rejects.toMatchObject({ status: "BAD_REQUEST", body: ALREADY });
    for (const to of [free, w.org.id]) await db.update({ model: "member", where, update: { organizationId: to } });
    for (const op of ["update", "updateMany"] as const) await db[op]({ model: "member", where, update: { userId: b, organizationId: w.org.id, role: op } });
    expect(w.members(b)).toEqual([{ id: idB, role: "updateMany" }]);
  });

  it("the triggers look a person up by the user's index, whichever of the two is newer: never through an organization's members", () => {
    const [query] = oneMemberDDL({ plugins: [organization()] }).flatMap((stmt) => [...stmt.matchAll(/EXISTS \((SELECT 1 .*?)\);/g)].map((m) => m[1]!.replace(/NEW\."\w+"/g, "?")));
    for (const columns of [["organizationId", "userId"], ["userId", "organizationId"]]) {
      const db = new DatabaseSync(":memory:");
      db.exec(`CREATE TABLE "member" ("id" TEXT PRIMARY KEY, "organizationId" TEXT, "userId" TEXT)`);
      for (const c of columns) db.exec(`CREATE INDEX "by_${c}" ON "member" ("${c}")`);
      expect(db.prepare(`EXPLAIN QUERY PLAN ${query}`).all("u", "o")).toMatchObject([{ detail: expect.stringContaining("USING INDEX by_userId") }]);
    }
  });

  it("no organization plugin (any more): no trigger", () => {
    const statements = oneMemberDDL({ plugins: [] });
    expect(statements).toHaveLength(2);
    for (const s of statements) expect(s).toMatch(/^DROP TRIGGER IF EXISTS/);
  });

  it.runIf(n > 1)("a create that waits for the commit and finds the same member there is done: the writes after it are made too; with another role it failed", async () => {
    const w = await world();
    const [user, other] = [await w.person("late@example.com"), await w.person("other@example.com")];
    const db = await w.adapter(H);
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...x: unknown[]) => void errors.push(x.map(String).join(" ")));
    // What a transaction on the person's own shard leaves for the organization's: two members, the first one there by then.
    const both = (first: string) =>
      w.c.inRequest(H, [], () =>
        runWithTransaction(db as never, async () => {
          const { getCurrentAdapter } = await import("@better-auth/core/context");
          const tx = (await getCurrentAdapter(db as never)) as unknown as Adapter;
          await tx.update({ model: "user", where: [{ field: "id", value: first }], update: { name: "Committed" } });
          await tx.create(w.row(first));
          await tx.create(w.row(other));
        }),
      );
    await w.join(user, "member");
    const there = w.members(user);
    await both(user);
    expect(w.c.shards[H]!.store.peek(`SELECT "name" FROM "user" WHERE "id" = ?`, user)).toEqual([{ name: "Committed" }]);
    expect([w.members(user), w.members(other)]).toMatchObject([there, [{ role: "member" }]]);
    expect(errors.filter((e) => e.includes("AuthPartialCommit"))).toEqual([]);

    // They are an admin there, not the member this one makes them: what was asked for is not what is there.
    const admin = await w.person("admin@example.com");
    await w.join(admin);
    await expect(both(admin)).rejects.toMatchObject({ name: "AuthPartialCommit" });
    expect(w.members(admin)).toMatchObject([{ role: "admin" }]);

    // Any other failure there is still a partial commit.
    const late = await w.person("late-2@example.com");
    w.c.shards[O]!.store.sql.exec(`CREATE TRIGGER "test_down" BEFORE INSERT ON "member" BEGIN SELECT RAISE(ABORT, 'test: down'); END`);
    await expect(both(late)).rejects.toMatchObject({ name: "AuthPartialCommit" });
  });
});
