/**
 * #307: `get-full-organization` for an organization with 150 members besides its owner, at N = 1 (`AUTH_SHARDS_OFF`)
 * and N = 4 (`AUTH_SHARDS`, the same config). Better Auth reads the members' users with `user where id IN (…)`; the
 * adapter bound one parameter per id, past Durable Object SQL's 100 from 99 members on (Better Auth's default
 * `membersLimit`, 100, among them). It binds the list as one `json_each` parameter now.
 */
import { env } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import { rnd } from "./helpers.ts";
import { MEMBERSHIP_LIMIT } from "./auth.config.ts";
import { shardsAuth, shardsOffAuth } from "./worker.ts";

const ORIGIN = "http://localhost:8787";
const MEMBERS = 150;

type Mode = { fetch: (r: Request) => Promise<Response | null>; api: typeof shardsAuth.api; n: number };
const MODES: Mode[] = [
  { fetch: (r) => shardsOffAuth.fetch(r), api: shardsOffAuth.api, n: 1 },
  { fetch: (r) => shardsAuth.fetch(r), api: shardsAuth.api, n: 4 },
];

afterEach(() => {
  delete MEMBERSHIP_LIMIT.n;
});

async function req(m: Mode, path: string, token: string | null, body?: unknown) {
  const r = await m.fetch(
    new Request(`${ORIGIN}/api/auth${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { origin: ORIGIN, "x-auth": "shards", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  const text = await r!.text();
  expect(r!.status, `${path}: ${text}`).toBe(200);
  return JSON.parse(text) as Record<string, any>;
}

for (const m of MODES) {
  it(`get-full-organization with ${MEMBERS} members at N = ${m.n}: Better Auth's default page (100) and all ${MEMBERS + 1}, every member with its user`, async () => {
    // Room for 150 members (Better Auth's default `membershipLimit` is 100).
    MEMBERSHIP_LIMIT.n = 200;
    const up = await req(m, "/sign-up/email", null, { email: `owner-${rnd()}@many.test`, password: "password-123456", name: "Owner" });
    const org = await req(m, "/organization/create", up.token, { name: "Many", slug: `many-${rnd()}` });
    const ids: string[] = [];
    for (let i = 0; i < MEMBERS; i += 25) {
      const batch = await Promise.all(Array.from({ length: Math.min(25, MEMBERS - i) }, (_, j) => req(m, "/sign-up/email", null, { email: `m${i + j}-${rnd()}@many.test`, password: "password-123456", name: `M${i + j}` })));
      ids.push(...batch.map((b) => b.user.id as string));
    }
    for (const userId of ids) expect(await m.api("addMember", { body: { userId, organizationId: org.id, role: "member" } }, env as never)).toMatchObject({ ok: true });

    const check = (full: Record<string, any>, n: number) => {
      expect(full.id).toBe(org.id);
      expect(full.members).toHaveLength(n);
      for (const member of full.members as Array<{ userId: string; user: { id: string; email: string } }>) {
        expect(member.user.id).toBe(member.userId);
        expect(member.user.email).toMatch(/@many\.test$/);
      }
    };
    // Better Auth's default page: 100 users in one `IN` list, plus LIMIT and OFFSET.
    check(await req(m, `/organization/get-full-organization?organizationId=${org.id}`, up.token), 100);
    const all = await req(m, `/organization/get-full-organization?organizationId=${org.id}&membersLimit=200`, up.token);
    check(all, MEMBERS + 1);
    expect(new Set((all.members as Array<{ userId: string }>).map((x) => x.userId))).toEqual(new Set([up.user.id as string, ...ids]));
  });
}
