/**
 * #404 (docs/design/auth-sharding.md §6.2, D-100): a user deleted on its home H is refused, as at N = 1, by every
 * organization endpoint whose member check reads no user row, as soon as the delete answers: the delete's flush delivers
 * `userDeleted` to every referencing shard O before it answers, a write served for another shard included. Real Better
 * Auth on Ember's adapter and router (`directory-harness.ts`), a true N = 1 (`plain`) against N = 4: H = 1 is M's home,
 * M an admin of organizations on 0 and 2, shard 3 an organization without M. The caller keeps its cookie cache (the
 * window exists only with it: without it the session read on H finds nothing). No alarm runs unless a test says so.
 *
 * - each endpoint #404 lists (and the ones it missed): N = 1's status and code at once; 2xx before the delete;
 * - the transport: one `deliver` from H to each referencing O, each applied when H answers (read in the answer's own
 *   turn, so a flush not awaited is caught), none to 3; the same for a served delete when H answers X;
 * - one O held past the flush's deadline: the other refuses at once, the held one until the alarm delivers (the
 *   residual window, §6.2), the delete answered 200 all the same;
 * - a delete served for another shard (an adapter delete from X, served on H): each O applied before H answers X;
 * - a forged cookie cache (its MAC's first character changed) is refused at both N;
 * - the seeds `flush-skip-deleted` and `flush-served-k`, each caught.
 */
import { organization } from "better-auth/plugins";
import { createAccessControl } from "better-auth/plugins/access";
import { defaultStatements } from "better-auth/plugins/organization/access";
import { describe, expect, it } from "vitest";
import { shardOf } from "../../src/routing.ts";
import { cluster, ORIGIN, pluginsConfig, type Cluster } from "./directory-harness.ts";

const PASSWORD = "password-1234";
const H = 1;
/** The organizations' shards: M is a member of the first two, not of the third's. */
const OS = [0, 2] as const;
const OTHER = 3;

const config = () => {
  const base = pluginsConfig();
  return pluginsConfig({
    user: { deleteUser: { enabled: true } },
    plugins: [
      ...(base.plugins ?? []).filter((p) => p.id !== "organization"),
      organization({ async sendInvitationEmail() {}, teams: { enabled: true }, ac: createAccessControl(defaultStatements), dynamicAccessControl: { enabled: true } }),
    ],
  });
};

type Jar = Map<string, string>;
const keep = (jar: Jar, h: Headers) => {
  for (const s of h.getSetCookie()) {
    const [pair] = s.split(";");
    const at = pair!.indexOf("=");
    if (pair!.slice(at + 1)) jar.set(pair!.slice(0, at), pair!.slice(at + 1));
  }
};
const cookie = (jar: Jar) => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");

/**
 * The shards a delivery from `from` reached (its call ran at the target), recorded by `c.after` around the test's own
 * hooks; `now()` reads them at once, `stop()` restores the hooks. Each such delivery starts a macrotask turn late (the
 * in-process transport is all microtasks, where a delivery not awaited could still finish first): only a flush that
 * awaits it has it applied by its answer. `answer`: a call `from` serves (a remote op), at whose answer `answered()`
 * reads them, before its sender gets it.
 */
function applies(c: Cluster, from: number, answer?: (call: Parameters<Cluster["after"]>[0]) => boolean) {
  const seen = new Set<number>();
  const sorted = () => [...seen].sort((a, b) => a - b);
  let answered: number[] | null = null;
  const [after, hold] = [c.after, c.hold];
  const delivery = (call: Parameters<Cluster["after"]>[0]) => call.op === "deliver" && call.from === from;
  c.hold = (call) => (delivery(call) ? new Promise<void>((r) => setImmediate(r)).then(() => hold(call)) : hold(call));
  c.after = (call) => {
    if (delivery(call)) seen.add(call.to);
    if (answer?.(call)) answered = sorted();
    return after(call);
  };
  return { now: sorted, answered: () => answered, stop: () => void ((c.after = after), (c.hold = hold)) };
}

/**
 * The world at N = 1 (every shard is 0) or N = 4. `flush`: a seeded bug of the delete's flush (`reservations.ts`).
 */
async function world(n: 1 | 4, flush?: "flush-skip-deleted" | "flush-served-k") {
  const c = await cluster(n, n === 1 ? { config: config(), plain: true } : { config: config(), router: {}, ...(flush ? { flushSeeded: flush } : {}) });
  const at = (k: number) => (n === 1 ? 0 : k);
  /** `answered`: called synchronously as the shard's handler answers, before any other turn runs. */
  const send = async (shard: number, jar: Jar, method: "GET" | "POST", path: string, body?: unknown, o: { keep?: boolean; answered?: () => void } = {}) => {
    const headers: Record<string, string> = { origin: ORIGIN, cookie: cookie(jar) };
    if (method === "POST") headers["content-type"] = "application/json";
    const res = await c.handle(at(shard), new Request(`${ORIGIN}/api/auth${path}`, { method, headers, ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}) })).then((r) => (o.answered?.(), r));
    if (o.keep) keep(jar, res.headers);
    const text = await res.text();
    const json = text ? (JSON.parse(text) as Record<string, any>) : null;
    return { status: res.status, code: (json?.code as string | undefined) ?? null, body: json };
  };
  const signUp = async (k: number, name: string) => {
    const r = await c.call(at(k), "signUpEmail", { body: { email: `${name}@example.com`, password: PASSWORD, name }, returnHeaders: true });
    const jar: Jar = new Map();
    keep(jar, r.headers);
    const id = (r.response.user as { id: string }).id;
    if (n === 4) expect(shardOf(id, 4), name).toBe(k);
    return { id, jar };
  };
  const M = await signUp(H, "m");
  const orgs: Array<{ shard: number; id: string; team: string; owner: Jar }> = [];
  for (const k of [...OS, OTHER]) {
    const W = await signUp(k, `w${k}`);
    const ok = async (method: "POST", path: string, body: unknown) => {
      const r = await send(k, W.jar, method, path, body);
      expect(r.status, `${path}: ${JSON.stringify(r.body)}`).toBe(200);
      return r.body!;
    };
    const id = String((await ok("POST", "/organization/create", { name: `o${k}`, slug: `org-${k}` })).id);
    const team = String((await ok("POST", "/organization/create-team", { name: `t${k}`, organizationId: id })).id);
    await ok("POST", "/organization/create-role", { organizationId: id, role: "auditor", permission: { member: ["update"] } });
    if (k !== OTHER) {
      await c.call(at(k), "addMember", { body: { userId: M.id, organizationId: id, role: "admin" } });
      // add-team-member reads the active organization (W's cookie cache, as set-active answers it).
      expect((await send(k, W.jar, "POST", "/organization/set-active", { organizationId: id }, { keep: true })).status).toBe(200);
      await ok("POST", "/organization/add-team-member", { teamId: team, userId: M.id });
    }
    orgs.push({ shard: k, id, team, owner: W.jar });
  }
  if (n === 4) await c.alarms({ all: true, rounds: 2 });
  // M's cookie cache with the first organization active (set-active-team reads it), as set-active answers it.
  const active = await send(H, M.jar, "POST", "/organization/set-active", { organizationId: orgs[0]!.id }, { keep: true });
  expect(active.status).toBe(200);
  /**
   * M deleted on H, with every cookie it holds; the delete answers 200. Answers the shards whose delivery from H had
   * been applied (its call ran at the target: `c.after`) when H answered, read in the answer's own turn.
   */
  const deleteM = async () => {
    const applied = applies(c, at(H));
    let atAnswer: number[] = [];
    const r = await send(H, M.jar, "POST", "/delete-user", { password: PASSWORD }, { answered: () => (atAnswer = applied.now()) });
    applied.stop();
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return atAnswer;
  };
  const [A, B] = [orgs[0]!, orgs[1]!];
  /** #404's endpoints and the ones it missed, as M with its cookie cache, each sent where the Worker sends it. */
  const endpoints: Record<string, () => ReturnType<typeof send>> = {
    "get-organization": () => send(A.shard, M.jar, "GET", `/organization/get-organization?organizationId=${A.id}`),
    "get-full-organization": () => send(A.shard, M.jar, "GET", `/organization/get-full-organization?organizationId=${A.id}`),
    "list-team-members": () => send(A.shard, M.jar, "GET", `/organization/list-team-members?teamId=${A.team}`),
    "set-active-team": () => send(H, M.jar, "POST", "/organization/set-active-team", { teamId: A.team }),
    "list-user-teams": () => send(H, M.jar, "GET", "/organization/list-user-teams"),
    "list-roles": () => send(A.shard, M.jar, "GET", `/organization/list-roles?organizationId=${A.id}`),
    "get-role": () => send(A.shard, M.jar, "GET", `/organization/get-role?organizationId=${A.id}&roleName=auditor`),
    "create-role": () => send(A.shard, M.jar, "POST", "/organization/create-role", { organizationId: A.id, role: "m-role", permission: { member: ["update"] } }),
    "update-role": () => send(A.shard, M.jar, "POST", "/organization/update-role", { organizationId: A.id, roleName: "auditor", data: { permission: { member: ["update", "delete"] } } }),
    "delete-role": () => send(A.shard, M.jar, "POST", "/organization/delete-role", { organizationId: A.id, roleName: "auditor" }),
    "set-active": () => send(H, M.jar, "POST", "/organization/set-active", { organizationId: B.id }),
  };
  /** Each endpoint's status and code, in order. */
  const outcomes = async () => {
    const out: Record<string, { status: number; code: string | null; teams?: unknown }> = {};
    for (const [name, call] of Object.entries(endpoints)) {
      const r = await call();
      out[name] = { status: r.status, code: r.code, ...(name === "list-user-teams" && r.status === 200 ? { teams: (r.body as unknown as Array<{ name: string }>).map((t) => t.name) } : {}) };
    }
    return out;
  };
  const members = (k: number) => Number(c.shards[at(k)]!.store.peek(`SELECT COUNT(*) AS n FROM "member" WHERE "userId" = ?`, M.id)[0]!.n);
  return { c, M, orgs, A, B, send, signUp, deleteM, endpoints, outcomes, members, at };
}

describe("#404 (D-100): a deleted user's member checks on O", () => {
  it("each endpoint answers 2xx before the delete and, right after it answers with no alarm run, N = 1's status and code (the delete's flush delivered to each referencing O, none to the other)", async () => {
    const live = await world(4);
    const alive = await live.outcomes();
    for (const [name, r] of Object.entries(alive)) expect(r.status, name).toBe(200);
    expect(alive["list-user-teams"]!.teams).toEqual(["t0", "t2"]);

    const one = await world(1);
    await one.deleteM();
    const atOne = await one.outcomes();
    // Every check reads a row the delete cascaded away at N = 1; list-user-teams answers no team.
    const not = (code: string, status = 403) => ({ status, code });
    expect(atOne).toEqual({
      "get-organization": not("USER_IS_NOT_A_MEMBER_OF_THE_ORGANIZATION"),
      "get-full-organization": not("USER_IS_NOT_A_MEMBER_OF_THE_ORGANIZATION"),
      "list-team-members": not("USER_IS_NOT_A_MEMBER_OF_THE_TEAM", 400),
      "set-active-team": not("USER_IS_NOT_A_MEMBER_OF_THE_TEAM"),
      "list-user-teams": { status: 200, code: null, teams: [] },
      "list-roles": not("YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION"),
      "get-role": not("YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION"),
      "create-role": not("YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION"),
      "update-role": not("YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION"),
      "delete-role": not("YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION"),
      "set-active": not("USER_IS_NOT_A_MEMBER_OF_THE_ORGANIZATION"),
    });

    const w = await world(4);
    const from = w.c.log.length;
    // Each referencing O's delivery applied before H answered (MIN-3: a flush not awaited is caught here).
    expect(await w.deleteM()).toEqual([...OS]);
    // The delete's deliveries from H: one to each referencing O, none to the other.
    const sent = w.c.log.slice(from).filter((l) => l.op === "deliver" && l.from === H);
    expect(sent.map((l) => `${l.to}:${l.outcome}`).sort()).toEqual(OS.map((k) => `${k}:ok`));
    for (const k of OS) expect(w.members(k), `O = ${k}`).toBe(0);
    expect(await w.outcomes()).toEqual(atOne);

    // Seeded: the delete's flush leaves userDeleted to the alarm; the first check after the answer passes.
    const seeded = await world(4, "flush-skip-deleted");
    await seeded.deleteM();
    expect((await seeded.endpoints["get-organization"]!()).status).toBe(200);
    await seeded.c.alarms({ all: true });
    expect(await seeded.outcomes()).toEqual(atOne);
  });

  it("one O's delivery held past the flush's deadline: the other O refuses at once, the held one until the alarm delivers (§6.2's residual window); the delete answers 200", async () => {
    const w = await world(4);
    const [held, other] = [w.B, w.A];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // The other O's delivery applied: the deadline fires then, the held one not yet delivered.
    let applied!: () => void;
    const otherApplied = new Promise<void>((r) => (applied = r));
    w.c.hold = (call) => (call.op === "deliver" && call.from === H && call.to === held.shard ? gate : undefined);
    w.c.after = (call) => (call.op === "deliver" && call.from === H && call.to === other.shard ? (applied(), undefined) : undefined);
    w.c.deadline = (of) => (of === "flush" ? otherApplied : undefined);
    // At H's answer: the other O's delivery applied, the held one not.
    expect(await w.deleteM()).toEqual([other.shard]);
    w.c.deadline = () => undefined;
    const getOrg = (o: typeof held) => w.send(o.shard, w.M.jar, "GET", `/organization/get-organization?organizationId=${o.id}`);
    expect(w.members(other.shard)).toBe(0);
    expect((await getOrg(other)).status).toBe(403);
    // The held O: the window, request after request, until the alarm delivers.
    for (let i = 0; i < 3; i++) expect((await getOrg(held)).status).toBe(200);
    release();
    await w.c.alarms({ all: true });
    expect((await getOrg(held)).status).toBe(403);
    expect(w.members(held.shard)).toBe(0);
  });

  it("a delete served for another shard (an adapter delete from X, served on H for X): every referencing O applied it before H answers X (seeded flush-served-k: left to the alarm)", async () => {
    const removed = async (seed?: "flush-served-k") => {
      const w = await world(4, seed);
      const X = OTHER;
      const ctx = await w.c.shards[X]!.auth.$context;
      const from = w.c.log.length;
      const applied = applies(w.c, H, (call) => call.op === "remote" && call.from === X && call.to === H);
      await w.c.shards[X]!.router!.inRequest(() => ctx.adapter.delete({ model: "user", where: [{ field: "id", value: w.M.id }] }));
      applied.stop();
      expect(w.c.log.slice(from).filter((l) => l.op === "remote").map((l) => `${l.from}>${l.to}`)).toEqual([`${X}>${H}`]);
      // The O's deliveries applied when H answered X's delete, read as it answered (MIN-3: a flush not awaited is caught).
      return { applied: applied.answered()?.filter((k) => k !== X), members: OS.map((k) => w.members(k)) };
    };
    expect(await removed()).toEqual({ applied: [...OS], members: [0, 0] });
    // The seed flushes only the pair to X: the O's wait for the alarm.
    expect(await removed("flush-served-k")).toEqual({ applied: [], members: [1, 1] });
  });

  it("a forged cookie cache (its MAC's first character changed) is refused at both N", async () => {
    const forged = async (n: 1 | 4) => {
      const w = await world(n);
      await w.deleteM();
      const name = [...w.M.jar.keys()].find((k) => k.endsWith("session_data"))!;
      const data = JSON.parse(Buffer.from(w.M.jar.get(name)!, "base64url").toString()) as { signature: string };
      const sig = data.signature;
      data.signature = (sig[0] === "A" ? "B" : "A") + sig.slice(1);
      w.M.jar.set(name, Buffer.from(JSON.stringify(data)).toString("base64url"));
      const r = await w.endpoints["get-organization"]!();
      return { status: r.status, code: r.code };
    };
    const one = await forged(1);
    expect(one.status).toBe(401);
    expect(await forged(4)).toEqual(one);
  });
});
