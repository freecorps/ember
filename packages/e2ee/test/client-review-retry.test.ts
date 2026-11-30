// The E2EE plugin over the client's `retry` and mutation order, as the second security re-check of PR 10 probed them
// (E1, E2, P4) plus N3: a `DocumentExists` on an id the plugin generated is sealed again under a fresh id only while
// the call is still the session's (a sign-out, an account switch or `discardPending` during the re-seal stops it), a
// call the encoder refuses never holds the sealed writes after it, and the refused envelope's opened fields leave the
// decrypt cache.
import { describe, expect, it } from "vitest";
import { FakeEmberServer, FakeFunctionError } from "@freecorps/ember-client/testing";
import { e2eeClient } from "../src/client-plugin.ts";
import { api, client, manifest, server, tick, world } from "./client-world.ts";

/** `notes:add` refuses the first id it sees with `DocumentExists` (another device's id in the same µs slot). */
function rig() {
  const ran: Array<{ id: string; who: unknown; ok: boolean }> = [];
  let first: string | undefined;
  const s = new FakeEmberServer({
    queries: { "notes:list": (db) => db.all("notes") },
    mutations: {
      "notes:add": (db, { id, ...doc }, ctx) => {
        const refuse = (first ??= id) === id;
        ran.push({ id, who: ctx.identity?.subject ?? null, ok: !refuse });
        if (refuse) throw new FakeFunctionError("DocumentExists", `insert(): ${id} already exists in notes`);
        return db.insert("notes", { _id: id, ...doc });
      },
    },
  });
  const w = world();
  const e2ee = e2eeClient({ manifest });
  w.fill(e2ee.keyring);
  e2ee.unlock({ userId: "ana", org: w.verify() });
  return { s, e2ee, ran, w };
}

const settle = (p: Promise<unknown>) => p.then((v) => ({ ok: v }), (e: { code?: string; message?: string }) => ({ err: e.code ?? e.message }));
/** Runs `during` right as the plugin's `retry` starts (the re-seal window). */
function duringRetry(e2ee: ReturnType<typeof rig>["e2ee"], during: () => void) {
  const orig = e2ee.plugin.retry!;
  (e2ee.plugin as { retry: typeof orig }).retry = (m, e) => {
    const r = orig.call(e2ee.plugin, m, e);
    if (r) during();
    return r;
  };
}

describe("E2EE client: retry under the session's changes", () => {
  it("discardPending during the re-seal: counted, the call rejects with `discarded`, and nothing is written (E2)", async () => {
    const { s, e2ee, ran } = rig();
    const c = client(s, [e2ee.plugin]);
    let n = -1;
    duringRetry(e2ee, () => void c.discardPending().then((x) => (n = x)));
    expect(await settle(c.mutation(api.notes.add, { text: "discard me" }))).toEqual({ err: "discarded" });
    await tick(50);
    expect(n).toBe(1);
    expect(ran.map((r) => r.ok)).toEqual([false]);
    expect(s.rows("org:acme", "notes")).toEqual([]);
    c.close();
  });

  it("an account switch during the re-seal: nothing is sent as the new identity (E1)", async () => {
    const { s, e2ee, ran } = rig();
    const c = client(s, [e2ee.plugin], { auth: () => "user:ana" });
    duringRetry(e2ee, () => c.setAuth(() => "user:bob"));
    expect(await settle(c.mutation(api.notes.add, { text: "secret" }))).toMatchObject({ err: expect.stringMatching(/E2eeLocked|DocumentExists/) });
    await tick(50);
    expect(ran).toHaveLength(1);
    expect(ran[0]!.who).toBe("ana");
    expect(s.rows("org:acme", "notes")).toEqual([]);
    c.close();
  });

  it("the refused envelope's opened fields leave the decrypt cache once it is sealed again (N3)", async () => {
    const { s, e2ee, ran } = rig();
    const c = client(s, [e2ee.plugin]);
    const id = await c.mutation(api.notes.add, { text: "collides once" });
    const refused = ran[0]!.id;
    expect(id).not.toBe(refused);
    const cached = [...(e2ee as unknown as { cache: Map<string, { docId: string }> }).cache.values()].map((e) => e.docId);
    expect(cached).toContain(id);
    expect(cached).not.toContain(refused);
    c.close();
  });

  it("a sealed call stays sealed on its retry after the org relaxed its policy and the user confirmed it (B1)", async () => {
    const { s, e2ee, w } = rig();
    const sent: Array<Record<string, unknown>> = [];
    const orig = e2ee.plugin.retry!;
    (e2ee.plugin as { retry: typeof orig }).retry = (m, e) => {
      sent.push(m.args);
      // The server holds its refusal until the org lets notes be in clear and the user confirms the relaxation.
      w.event({ type: "set_policy", enabled: false, modules: "all", suite: "classic", verificationMode: "tofu-alert", adminRecovery: false });
      e2ee.setOrg(w.verify(), { confirmed: true });
      return orig.call(e2ee.plugin, m, e);
    };
    const c = client(s, [e2ee.plugin]);
    await c.mutation(api.notes.add, { text: "TOP SECRET written under the encrypt policy" });
    expect(sent[0]!._e2ee).toBeDefined();
    const rows = s.rows("org:acme", "notes");
    expect(rows).toHaveLength(1);
    expect(rows[0]!._e2ee).toBeDefined();
    expect(JSON.stringify(rows)).not.toContain("TOP SECRET");
    // The relaxed policy still holds for a call made under it: that one goes in clear.
    await c.mutation(api.notes.add, { text: "written after the relaxation" });
    expect(s.rows("org:acme", "notes").find((r) => r.text === "written after the relaxation")?._e2ee).toBeUndefined();
    c.close();
  });
});

/**
 * Runs `during` once the plugin's `retry` has opened the refused call's fields and before the client seals its
 * replacement (the gap between the two: the Ember token, so `identityGen`, does not move).
 */
function afterRetryOpened(e2ee: ReturnType<typeof rig>["e2ee"], during: () => void) {
  const orig = e2ee.plugin.retry!;
  (e2ee.plugin as { retry: typeof orig }).retry = (m, e) => {
    const r = orig.call(e2ee.plugin, m, e);
    return r && r.then((x) => (during(), x));
  };
}

describe("E2EE client: a retry stays the E2EE identity's it was sealed as (r4736082130)", () => {
  it("lock, then unlock ANOTHER org in the retry gap: refused with E2eeLocked, nothing written (org A's fields never sealed under B)", async () => {
    const { s, e2ee, ran } = rig();
    const b = world({ orgId: "globex" });
    const c = client(s, [e2ee.plugin]);
    afterRetryOpened(e2ee, () => {
      e2ee.lock();
      b.fill(e2ee.keyring);
      e2ee.unlock({ userId: "ana", org: b.verify() });
    });
    expect(await settle(c.mutation(api.notes.add, { text: "org A only" }))).toEqual({ err: "E2eeLocked" });
    await tick(50);
    expect(ran.map((r) => r.ok)).toEqual([false]);
    expect(s.rows("org:acme", "notes")).toEqual([]);
    expect(s.rows("org:globex", "notes")).toEqual([]);
    c.close();
  });

  it("ANOTHER org unlocked while the call is in flight (before the refusal): refused with E2eeLocked, nothing written", async () => {
    const { s, e2ee, ran } = rig();
    const b = world({ orgId: "globex" });
    const c = client(s, [e2ee.plugin]);
    const orig = e2ee.plugin.retry!;
    (e2ee.plugin as { retry: typeof orig }).retry = (m, e) => {
      e2ee.lock();
      b.fill(e2ee.keyring);
      e2ee.unlock({ userId: "ana", org: b.verify() });
      return orig.call(e2ee.plugin, m, e);
    };
    expect(await settle(c.mutation(api.notes.add, { text: "org A only" }))).toEqual({ err: "E2eeLocked" });
    await tick(50);
    expect(ran).toHaveLength(1);
    expect(s.rows("org:acme", "notes")).toEqual([]);
    c.close();
  });

  it("lock, then unlock the SAME org in the retry gap: the same identity, the replacement goes (sealed under that org)", async () => {
    const { s, e2ee, ran, w } = rig();
    const c = client(s, [e2ee.plugin]);
    afterRetryOpened(e2ee, () => {
      e2ee.lock();
      w.fill(e2ee.keyring);
      e2ee.unlock({ userId: "ana", org: w.verify() });
    });
    const id = await c.mutation(api.notes.add, { text: "same org again" });
    expect(ran.map((r) => r.ok)).toEqual([false, true]);
    const rows = s.rows("org:acme", "notes");
    expect(rows.map((r) => r._id)).toEqual([id]);
    expect((rows[0]!._e2ee as { scope: string }).scope).toBe("org:acme");
    expect(JSON.stringify(rows)).not.toContain("same org again");
    c.close();
  });
});

describe("E2EE client: the order of sealed writes", () => {
  it("a call the encoder refuses (a function in its args) never holds the sealed writes after it (P4)", async () => {
    const s = server();
    const w = world();
    const e2ee = e2eeClient({ manifest });
    w.fill(e2ee.keyring);
    e2ee.unlock({ userId: "ana", org: w.verify() });
    const c = client(s, [e2ee.plugin]);
    c.subscribe(api.notes.list, {}, {}, () => {});
    await tick(50);
    const a = await settle(c.mutation(api.notes.add, { text: "t", extra: () => 1 } as never));
    expect(a).toMatchObject({ err: expect.any(String) });
    const b = settle(c.mutation(api.notes.add, { text: "later" }));
    expect(await Promise.race([b, tick(2000).then(() => "stuck")])).toMatchObject({ ok: expect.any(String) });
    expect(s.rows("org:acme", "notes")).toHaveLength(1);
    expect(JSON.stringify(s.rows("org:acme", "notes"))).not.toContain("later");
    c.close();
  });
});
