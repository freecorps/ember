/**
 * PR 5 review round (the security review's probes P2, P3, P3b, P5, P9 and the bots' findings on the client plugin),
 * one regression each. Node and workerd.
 */
import { describe, expect, it } from "vitest";
import { makeConvexId, type E2eeClientManifest } from "@freecorps/ember-server";
import { composePlugins, type ClientPlugin, type QuerySnapshot } from "@freecorps/ember-client";
import { checkLegacyImport, e2eeClient, e2eeMeta, legacyImportKey, legacyImportProof, legacyImportTree, type E2eeVerifiedOrg, type LegacyImportPair } from "../src/client-plugin.ts";
import { randomBytes } from "../src/crypto/index.ts";
import { E2eeKeyring, newScopeSecret, scopePublicKey, type KeyringExport } from "../src/keys.ts";
import { api, client, FILE_A, FILE_B, gatedProvider, manifest, server, SHARD, tick, until, world, type Msg } from "./client-world.ts";
import { rejectsWith } from "./helpers.ts";

function collect<T>() {
  const seen: QuerySnapshot<T>[] = [];
  return { seen, cb: (s: QuerySnapshot<T>) => seen.push(s), last: () => seen[seen.length - 1] };
}
function setup(o: { provider?: ReturnType<typeof gatedProvider>; cacheMaxEntries?: number; manifest?: E2eeClientManifest; maxKtAgeMs?: number; now?: () => number } = {}) {
  const w = world();
  const s = server();
  const e2ee = e2eeClient({
    manifest: o.manifest ?? manifest,
    ...(o.provider ? { provider: o.provider.provider } : {}),
    ...(o.cacheMaxEntries !== undefined ? { cacheMaxEntries: o.cacheMaxEntries } : {}),
    ...(o.maxKtAgeMs !== undefined ? { maxKtAgeMs: o.maxKtAgeMs } : {}),
    ...(o.now ? { now: o.now } : {}),
  });
  w.fill(e2ee.keyring);
  e2ee.unlock({ userId: "ana", org: w.verify() });
  const c = client(s, [e2ee.plugin]);
  return { w, s, e2ee, c };
}
const send = (c: ReturnType<typeof client>, subject: string, extra: Record<string, unknown> = {}) =>
  c.mutation(api.messages.send, { mailboxId: "mbx_1", folder: "inbox", subject, body: `body of ${subject}`, ...extra });
const code = (s: QuerySnapshot<unknown> | undefined) => (s?.error as { code?: string } | undefined)?.code;
const ktOf = (w: ReturnType<typeof world>, timestamp: number): E2eeVerifiedOrg => {
  const v = w.verify();
  return { ...v, ktStatus: "verified", entry: { chainGen: 1, latestSeq: v.state.seq, latestSigchainHash: v.state.head, entryTimestamp: 1, genTimestamp: 1 }, timestamp };
};

describe("PR 5 review: forged plaintext (S2, CodeRabbit)", () => {
  it("P2: a forged document of a required table with another or no _id is refused in a query that returns that table", async () => {
    const { s, c } = setup();
    const a = collect<Msg[]>();
    c.subscribe(api.messages.list, { mailboxId: "mbx_2" }, {}, a.cb);
    await until(() => a.last()?.status === "success");
    // Another prefix.
    s.mutateDirect(SHARD, "evil:insert", { table: "messages", doc: { _id: "zz_FORGED", mailboxId: "mbx_2", folder: "inbox", subject: "forged", body: "x" } });
    await until(() => a.last()?.status === "error");
    expect(code(a.last())).toBe("E2eeInvalidEnvelope");
    expect(JSON.stringify(a.seen.map((x) => x.value ?? null))).not.toContain("forged");
    // No _id of an .e2ee() table at all (the fake server names it `messages_<n>`).
    const b = collect<Msg[]>();
    const s2 = setup();
    s2.c.subscribe(api.messages.list, { mailboxId: "mbx_2" }, {}, b.cb);
    await until(() => b.last()?.status === "success");
    s2.s.mutateDirect(SHARD, "evil:insert", { table: "messages", doc: { mailboxId: "mbx_2", folder: "inbox", subject: "forged without id", body: "x" } });
    await until(() => b.last()?.status === "error");
    expect(code(b.last())).toBe("E2eeInvalidEnvelope");
    c.close();
    s2.c.close();
  });

  it("an object the query cannot place that carries no encrypted field name passes, with no badge (the documented limit)", () => {
    const { e2ee } = setup();
    const out = e2ee.decode([{ _id: "zz_1", mailboxId: "mbx_1", folder: "inbox" }], { kind: "query", fn: "messages:list", shard: SHARD }) as Msg[];
    expect(out[0]!.folder).toBe("inbox");
    expect(e2eeMeta(out[0])).toBeUndefined();
    // A query the manifest does not tie to a required table: not refused (e2eeMeta says it is not encrypted).
    const other = e2ee.decode([{ _id: "zz_1", subject: "x" }], { kind: "query", fn: "other:list", shard: SHARD }) as Array<{ subject: string }>;
    expect(e2eeMeta(other[0])).toBeUndefined();
  });

  it("a sealed document that also carries an encrypted field in clear is refused (CodeRabbit)", async () => {
    const { s, c } = setup();
    const a = collect<Msg[]>();
    c.subscribe(api.messages.list, { mailboxId: "mbx_1" }, {}, a.cb);
    const id = await send(c, "real");
    await until(() => a.last()?.value?.[0]?.subject === "real");
    // `attachments` is optional (absent from this envelope): the server adds it in clear beside `_e2ee`.
    s.mutateDirect(SHARD, "evil:set", { table: "messages", id, fields: { attachments: ["_storage_01HZZZZZZZZZZZZZZZZZZZZZZZ"] } });
    await until(() => a.last()?.status === "error");
    expect(code(a.last())).toBe("E2eeInvalidEnvelope");
    c.close();
  });
});

describe("PR 5 review: in flight across setOrg / verifyOrg (S1)", () => {
  it("P3: a seal in flight across setOrg goes out", async () => {
    const gp = gatedProvider();
    const { w, s, c, e2ee } = setup({ provider: gp });
    gp.hold({ seals: true });
    const p = send(c, "during setOrg");
    await until(() => gp.waiting > 0);
    e2ee.setOrg(w.verify());
    gp.release();
    const id = await p;
    expect(s.rows(SHARD, "messages").map((r) => r._id)).toEqual([id]);
    c.close();
  });

  it("P3b: a decryption in flight across setOrg is shown, and verifyOrg decodes again", async () => {
    const gp = gatedProvider();
    const w = world();
    const s = server();
    const e1 = e2eeClient({ manifest });
    w.fill(e1.keyring);
    e1.unlock({ userId: "ana", org: w.verify() });
    const c1 = client(s, [e1.plugin]);
    await send(c1, "hello");
    const e2 = e2eeClient({ manifest, provider: gp.provider });
    w.fill(e2.keyring);
    e2.unlock({ userId: "ana", org: w.verify() });
    const c2 = client(s, [e2.plugin]);
    gp.hold();
    const a = collect<Msg[]>();
    c2.subscribe(api.messages.list, { mailboxId: "mbx_1" }, {}, a.cb);
    await until(() => gp.waiting > 0);
    e2.setOrg(w.verify());
    gp.release();
    await until(() => a.last()?.value?.[0]?.subject === "hello");
    expect(a.seen.some((x) => x.status === "error")).toBe(false);
    // The same across verifyOrg (its refresh decodes again; the entry is a cache hit).
    const before = a.seen.length;
    await e2.verifyOrg(async () => ktOf(w, Date.now()));
    await until(() => a.seen.length > before);
    expect(a.last()!.value![0]!.subject).toBe("hello");
    c1.close();
    c2.close();
  });

  it("an older verification that completes after a newer one changes nothing (CodeRabbit)", async () => {
    const { w, e2ee } = setup();
    let releaseOld!: (v: E2eeVerifiedOrg) => void;
    const older = e2ee.verifyOrg(() => new Promise((r) => (releaseOld = r)));
    const newer = ktOf(w, Date.now());
    expect(await e2ee.verifyOrg(async () => newer)).toBe(newer);
    const stale = ktOf(w, Date.now() - 1000);
    releaseOld(stale);
    // Resolves with what the client enforces: the newer one.
    expect(await older).toBe(newer);
    expect(e2ee.getState().ktStatus).toBe("verified");
  });
});

describe("PR 5 review: writing (S3, CodeRabbit)", () => {
  it("P5: `_e2ee` that is not a valid envelope (null) never sends the plaintext beside it", async () => {
    const { s, c } = setup();
    await rejectsWith(c.mutation(api.messages.send, { mailboxId: "mbx_1", folder: "inbox", subject: "LEAKED-SUBJECT", body: "b", _e2ee: null } as never), "E2eeInvalidInput", { what: "envelope" });
    await tick(20);
    expect(JSON.stringify(s.rows(SHARD, "messages"))).not.toContain("LEAKED-SUBJECT");
    // A valid envelope with an encrypted field in clear beside it: refused too.
    const env = (await (setup().e2ee.seal({ mailboxId: "mbx_1", folder: "inbox", subject: "s", body: "b" }, { kind: "mutation", fn: "messages:send", shard: SHARD }).wireArgs as Promise<Record<string, unknown>>))._e2ee;
    await rejectsWith(c.mutation(api.messages.send, { mailboxId: "mbx_1", folder: "inbox", subject: "LEAKED-2", body: "b", _e2ee: env } as never), "E2eeInvalidInput", { what: "envelope" });
    expect(JSON.stringify(s.rows(SHARD, "messages"))).not.toContain("LEAKED-2");
    c.close();
  });

  it("a union file|string field puts only storage ids in _e2ee.files, never text (CodeRabbit)", async () => {
    const m: E2eeClientManifest = {
      tables: { docs: { prefix: "doc", mode: "required", scope: "org", fields: ["att"], wkms: ["scope-aes-gcm"], files: { att: { kind: "array", item: { kind: "union", members: [{ kind: "file" }, { kind: "string" }] } } } } },
      functions: { "docs:add": { table: "docs", fields: ["att"], id: "id" } },
    };
    const { e2ee } = setup({ manifest: m });
    const file = "_storage_01HZY3Q8W5V6X7Y8Z9A0B1C2D3";
    const r = e2ee.seal({ att: ["a secret note, with a comma", "short secret", file] }, { kind: "mutation", fn: "docs:add", shard: SHARD });
    const wire = (await r.wireArgs) as { _e2ee: { files?: string[] } };
    expect(wire._e2ee.files).toEqual([file]);
  });

  it("a table whose wkms lacks scope-aes-gcm is not sealed with the scope key (CodeRabbit)", () => {
    const m: E2eeClientManifest = {
      tables: { drop: { prefix: "drp", mode: "required", scope: "org", fields: ["body"], wkms: ["hpke-x25519"] } },
      functions: { "drop:add": { table: "drop", fields: ["body"], id: "id" } },
    };
    const { e2ee } = setup({ manifest: m });
    expect(() => e2ee.seal({ body: "x" }, { kind: "mutation", fn: "drop:add", shard: SHARD })).toThrow(expect.objectContaining({ code: "E2eeInvalidInput", data: expect.objectContaining({ what: "mode" }) }));
  });
});

describe("PR 5 review: the cache and decoding (S4, N4, CodeRabbit)", () => {
  it("P9/S4: cacheMaxEntries smaller than a result: no spurious E2eeLocked", async () => {
    const { c } = setup({ cacheMaxEntries: 2 });
    const a = collect<Msg[]>();
    c.subscribe(api.messages.list, { mailboxId: "mbx_1" }, {}, a.cb);
    await send(c, "one");
    await send(c, "two");
    await send(c, "three");
    await until(() => a.last()?.value?.length === 3);
    expect(a.last()!.value!.map((x) => x.subject)).toEqual(["one", "two", "three"]);
    // A fresh decode of the 3 (2 cached, 1 miss: the miss evicts a hit of the first pass).
    const w2 = setup({ cacheMaxEntries: 2 });
    for (const x of ["one", "two", "three"]) await send(w2.c, x);
    const rows = w2.s.rows(SHARD, "messages");
    const e3 = e2eeClient({ manifest, cacheMaxEntries: 2 });
    w2.w.fill(e3.keyring);
    e3.unlock({ userId: "ana", org: w2.w.verify() });
    const call = { kind: "query" as const, fn: "messages:list", shard: SHARD };
    await e3.decode(rows.slice(1), call);
    const out = (await e3.decode(rows, call)) as Msg[];
    expect(out.map((x) => x.subject)).toEqual(["one", "two", "three"]);
    expect(e2eeClient({ manifest, cacheMaxEntries: 0 })).toBeDefined();
    c.close();
    w2.c.close();
  });

  it("cacheMaxEntries must be an integer >= 0 (CodeRabbit)", () => {
    for (const bad of [-1, Number.NaN, 1.5, Infinity]) expect(() => e2eeClient({ manifest, cacheMaxEntries: bad })).toThrow(expect.objectContaining({ code: "E2eeInvalidInput" }));
    for (const bad of [-1, Number.NaN]) expect(() => e2eeClient({ manifest, maxKtAgeMs: bad })).toThrow(expect.objectContaining({ code: "E2eeInvalidInput" }));
  });

  it("N4: a write's result decoded after a lock is E2eeLocked { result } (the write happened), a query's stays { locked }", async () => {
    const { s, c, e2ee } = setup();
    await send(c, "written");
    const rows = s.rows(SHARD, "messages");
    e2ee.lock();
    expect(() => e2ee.decode(rows, { kind: "mutation", fn: "messages:send", shard: SHARD })).toThrow(expect.objectContaining({ code: "E2eeLocked", data: { reason: "result" } }));
    expect(() => e2ee.decode(rows, { kind: "query", fn: "messages:list", shard: SHARD })).toThrow(expect.objectContaining({ code: "E2eeLocked", data: { reason: "locked" } }));
    c.close();
  });

  it("N4: the same for a decryption in flight across lock()", async () => {
    const gp = gatedProvider();
    const { w, e2ee } = setup({ provider: gp });
    const writer = setup();
    void w;
    await send(writer.c, "in flight");
    const rows = writer.s.rows(SHARD, "messages");
    gp.hold();
    const p = e2ee.decode(rows, { kind: "action", fn: "x:y", shard: SHARD }) as Promise<unknown>;
    await until(() => gp.waiting > 0);
    e2ee.lock();
    gp.release();
    await rejectsWith(p, "E2eeLocked", { reason: "result" });
    writer.c.close();
  });

  it("opens started before walk throws have a consumer (no unhandled rejection) (CodeRabbit)", async () => {
    const gp = gatedProvider();
    const { e2ee } = setup({ provider: gp });
    const writer = setup();
    await send(writer.c, "first");
    const [row] = writer.s.rows(SHARD, "messages");
    // The second document fails the scope check after the first one's open started.
    const moved = { ...row!, _id: "msg_OTHER", mailboxId: "mbx_2" };
    gp.hold();
    expect(() => e2ee.decode([row, moved], { kind: "query", fn: "messages:list", shard: SHARD })).toThrow(expect.objectContaining({ code: "E2eeInvalidEnvelope" }));
    // The started open now rejects (cancelled): handled.
    e2ee.lock();
    gp.release();
    await tick(20);
    writer.c.close();
  });

  it("a memoized `member` is not reused once its KT head is older than maxKtAgeMs (CodeRabbit)", async () => {
    let now = Date.now();
    const { w, c, e2ee } = setup({ maxKtAgeMs: 60_000, now: () => now });
    const a = collect<Msg[]>();
    c.subscribe(api.messages.list, { mailboxId: "mbx_1" }, {}, a.cb);
    await send(c, "x");
    await until(() => a.last()?.value?.length === 1);
    await e2ee.verifyOrg(async () => ktOf(w, now));
    await until(() => e2eeMeta(a.last()!.value![0])?.provenance === "member");
    now += 60_001;
    // The next value of the query (the unchanged first document is a memo hit): no longer member.
    await send(c, "y");
    await until(() => a.last()?.value?.length === 2);
    expect(a.last()!.value!.map((m) => e2eeMeta(m)?.provenance)).toEqual(["legacy-import", "legacy-import"]);
    c.close();
  });

  it("N3: a closed client is no longer refreshed by the E2EE client", async () => {
    const { e2ee, c } = setup();
    const hosts = (e2ee as unknown as { hosts: Set<unknown> }).hosts;
    expect(hosts.size).toBe(1);
    c.close();
    expect(hosts.size).toBe(0);
    e2ee.lock();
  });
});

describe("PR 5 review: importSecrets checks another tab's export (S5, Mira)", () => {
  const good = (): KeyringExport => ({ scopes: [{ orgId: "acme", chainGen: 1, scope: "org:acme", epoch: 1, kem: "x25519", secret: new Uint8Array(32).fill(1) }], userKeys: [], signers: [] });
  it("refuses a malformed export and imports nothing of it", () => {
    const bad: unknown[] = [
      null,
      { scopes: [], userKeys: [] },
      { ...good(), scopes: [{ ...good().scopes[0]!, kem: "rsa" }] },
      { ...good(), scopes: [{ ...good().scopes[0]!, secret: new Uint8Array(31) }] },
      { ...good(), scopes: [{ ...good().scopes[0]!, epoch: -1 }] },
      { ...good(), scopes: [{ ...good().scopes[0]!, orgId: 7 }] },
      { ...good(), scopes: [good().scopes[0], null] },
      { ...good(), userKeys: [{ keyVersion: 1, kem: "x25519", secretKey: "secret" }] },
      { ...good(), signers: [{ name: "dev", suite: "rsa", secretKey: new Uint8Array(32) }] },
    ];
    for (const x of bad) {
      const k = new E2eeKeyring();
      expect(() => E2eeKeyring.importSecrets(k, x as KeyringExport)).toThrow(expect.objectContaining({ code: "E2eeInvalidInput", data: expect.objectContaining({ what: "tab" }) }));
      expect(k.size).toBe(0);
      // Zeroizing what was refused never throws.
      E2eeKeyring.zeroizeExport((x ?? { scopes: [], userKeys: [], signers: [] }) as KeyringExport);
    }
    // Another org or generation than the asker's own: refused.
    expect(() => E2eeKeyring.importSecrets(new E2eeKeyring(), good(), { orgId: "evil", chainGen: 1 })).toThrow(expect.objectContaining({ code: "E2eeInvalidInput" }));
    const k = new E2eeKeyring();
    E2eeKeyring.importSecrets(k, good(), { orgId: "acme", chainGen: 1 });
    expect(k.size).toBe(1);
  });

  it("a valid scope followed by a bad one (generation 0, a ref the derivation refuses) imports nothing, replaces nothing (CodeRabbit)", () => {
    const ref = { orgId: "acme", chainGen: 1, scope: "org:acme", epoch: 1 };
    for (const second of [{ ...good().scopes[0]!, scope: "org:b", chainGen: 0 }, { ...good().scopes[0]!, scope: "\ud800" }]) {
      const k = new E2eeKeyring();
      k.addScope(ref, new Uint8Array(32).fill(9), "x25519");
      expect(() => E2eeKeyring.importSecrets(k, { ...good(), scopes: [good().scopes[0]!, second] })).toThrow(expect.objectContaining({ code: "E2eeInvalidInput", data: expect.objectContaining({ what: "tab" }) }));
      expect(k.size).toBe(1);
      expect(k.scopeSecret(ref)).toEqual(new Uint8Array(32).fill(9));
    }
  });

  it("exportSecrets with `only` carries the scopes of that org and generation, no User Key nor signer", () => {
    const k = new E2eeKeyring();
    E2eeKeyring.importSecrets(k, { ...good(), scopes: [...good().scopes, { ...good().scopes[0]!, orgId: "other" }] });
    k.addUserKey(1, "x25519", new Uint8Array(32).fill(2));
    k.addSigner("dev", "classic", new Uint8Array(32).fill(3));
    const x = E2eeKeyring.exportSecrets(k, { orgId: "acme", chainGen: 1 });
    expect(x.scopes.map((s) => s.orgId)).toEqual(["acme"]);
    expect(x.userKeys).toEqual([]);
    expect(x.signers).toEqual([]);
    const all = E2eeKeyring.exportSecrets(k, { orgId: "acme", chainGen: 1, all: true });
    expect([all.scopes.length, all.userKeys.length, all.signers.length]).toEqual([1, 1, 1]);
  });
});

describe("PR 5 review: legacy_import proofs (P6, Mira)", () => {
  it("P6: no absence proof is forged by reinterpreting (index, size) of real leaves", () => {
    let forged = 0;
    for (let n = 1; n <= 9; n++) {
      const pairs: LegacyImportPair[] = Array.from({ length: n }, (_, i) => ({ docId: `d${i}`, digest: randomBytes(32) }));
      const t = legacyImportTree(pairs);
      const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
      const byKey = new Map(pairs.map((p) => [hex(legacyImportKey(p)), p]));
      for (let j = 0; j < n; j++) {
        const target = byKey.get(hex(t.keys[j]!))!;
        for (let i = -1; i < j; i++)
          for (let k = j + 1; k <= n; k++) {
            const L = i >= 0 ? { key: t.keys[i]!, path: t.tree.inclusion(i) } : undefined;
            const R = k < n ? { key: t.keys[k]!, path: t.tree.inclusion(k) } : undefined;
            if (!L && !R) continue;
            for (let size = 1; size <= 4 * n + 4; size++)
              for (let a = -1; a < size; a++) {
                const left = L && a >= 0 ? { index: a, ...L } : undefined;
                const right = R && a + 1 < size ? { index: a + 1, ...R } : undefined;
                if ((L && !left) || (R && !right)) continue;
                if (checkLegacyImport(t.root, target, { kind: "absence", size, ...(left ? { left } : {}), ...(right ? { right } : {}) }) === "absent") forged++;
              }
          }
      }
    }
    expect(forged).toBe(0);
  });

  it("a path element that is not a 32-byte hash proves nothing (null, never a throw)", () => {
    const pairs: LegacyImportPair[] = [1, 2, 3, 4].map((i) => ({ docId: `d${i}`, digest: new Uint8Array(32).fill(i) }));
    const t = legacyImportTree(pairs);
    const other = { docId: "zz", digest: new Uint8Array(32).fill(9) };
    const proof = legacyImportProof(t, other);
    expect(checkLegacyImport(t.root, other, proof)).toBe("absent");
    const side = proof.kind === "absence" ? (proof.left ? "left" : "right") : "left";
    for (const bad of ["x".repeat(64), new Uint8Array(31), null, 7]) {
      const p = structuredClone(proof) as unknown as Record<string, { path: unknown[] }>;
      p[side]!.path = [...p[side]!.path.slice(0, -1), bad];
      expect(checkLegacyImport(t.root, other, p)).toBeNull();
    }
  });
});

/** Fix round 2 (the security re-check's SF1, N1–N4, and CodeRabbit), one regression each. */
describe("PR 5 re-check: forged plaintext under another table's _id (SF1)", () => {
  for (const [label, doc] of [
    ["an optional table's prefix (note_), the required table's field", { _id: "note_01HZZZZZZZZZZZZZZZZZZZZZZZ", subject: "FORGED" }],
    ["another required table's prefix (inb_), a field that table does not encrypt", { _id: "inb_01HZZZZZZZZZZZZZZZZZZZZZZZ", subject: "FORGED" }],
  ] as const) {
    it(`a listed query refuses ${label}`, async () => {
      const { s, c } = setup();
      const a = collect<Msg[]>();
      c.subscribe(api.messages.list, { mailboxId: "mbx_1" }, {}, a.cb);
      await send(c, "real");
      await until(() => a.last()?.value?.length === 1);
      s.mutateDirect(SHARD, "evil:insert", { table: "messages", doc: { mailboxId: "mbx_1", folder: "inbox", ...doc } });
      await until(() => a.last()?.status === "error");
      expect(code(a.last())).toBe("E2eeInvalidEnvelope");
      expect(JSON.stringify(a.seen.map((x) => x.value ?? null))).not.toContain("FORGED");
      c.close();
    });
  }

  it("an optional table's document in clear with its OWN encrypted fields still passes in a listed query", () => {
    const { e2ee } = setup();
    const out = e2ee.decode([{ _id: "note_01HZZZZZZZZZZZZZZZZZZZZZZZ", mailboxId: "mbx_1", text: "a plain note" }], { kind: "query", fn: "messages:list", shard: SHARD }) as Array<{ text: string }>;
    expect(out[0]!.text).toBe("a plain note");
    expect(e2eeMeta(out[0])).toMatchObject({ encrypted: false, mode: "plaintext", table: "notes" });
  });
});

describe("PR 5 re-check: file ids (N1, N2)", () => {
  const m: E2eeClientManifest = {
    tables: { docs: { prefix: "doc", mode: "required", scope: "org", fields: ["att", "either"], wkms: ["scope-aes-gcm"], files: { att: { kind: "array", item: { kind: "file" } }, either: { kind: "union", members: [{ kind: "file" }, { kind: "string" }] } } } },
    functions: { "docs:add": { table: "docs", fields: ["att", "either"], id: "id" } },
  };
  const call = { kind: "mutation", fn: "docs:add", shard: SHARD } as const;

  it("N1: text at a plain v.file() position is refused, never listed in _e2ee.files in clear", async () => {
    const { s, c } = setup();
    await rejectsWith(c.mutation(api.messages.send, { mailboxId: "mbx_1", folder: "inbox", subject: "x", body: "y", attachments: ["my password is hunter2"] }), "E2eeInvalidInput", { what: "id", reason: "format" });
    await tick(20);
    expect(JSON.stringify(s.rows(SHARD, "messages"))).not.toContain("hunter2");
    const { e2ee } = setup({ manifest: m });
    expect(() => e2ee.seal({ att: ["_storage_not-a-ulid"] }, call)).toThrow(expect.objectContaining({ code: "E2eeInvalidInput" }));
    c.close();
  });

  it("N2: a Convex id an import kept counts as a storage id, at a plain position and inside a union (the server's isStorageId)", async () => {
    const { e2ee } = setup({ manifest: m });
    const convex = makeConvexId(7, () => 0.5);
    const ember = "_storage_01HZY3Q8W5V6X7Y8Z9A0B1C2D3";
    const wire = (await e2ee.seal({ att: [ember], either: convex }, call).wireArgs) as { _e2ee: { files?: string[] } };
    expect(wire._e2ee.files).toEqual([ember, convex].sort());
    // Text in the union is still never listed.
    const text = (await e2ee.seal({ att: [convex], either: "a short secret" }, call).wireArgs) as { _e2ee: { files?: string[] } };
    expect(text._e2ee.files).toEqual([convex]);
  });
});

describe("PR 5 re-check: org changes (N3, N4, CodeRabbit)", () => {
  it("N3: a seal in flight across a verifyOrg that rotates the scope is sealed again under the new epoch", async () => {
    const gp = gatedProvider();
    const { w, s, c, e2ee } = setup({ provider: gp });
    gp.hold({ seals: true });
    const p = send(c, "after a member was removed");
    await until(() => gp.waiting > 0);
    const sec = newScopeSecret();
    w.event({ type: "rotate_scope_epoch", scope: "mailbox:mbx_1", epoch: 2, publicKey: scopePublicKey(sec, "x25519", w.ref("mailbox:mbx_1", 2)) });
    e2ee.keyring.addScope(w.ref("mailbox:mbx_1", 2), sec, "x25519");
    await e2ee.verifyOrg(async () => w.verify());
    gp.release();
    await p;
    await until(() => s.rows(SHARD, "messages").length === 1);
    expect((s.rows(SHARD, "messages")[0]!._e2ee as { epoch: number }).epoch).toBe(2);
    c.close();
  });

  it("N3: without the new epoch's key, that seal fails (E2eeKeyMissing) and sends nothing", async () => {
    const gp = gatedProvider();
    const { w, s, c, e2ee } = setup({ provider: gp });
    gp.hold({ seals: true });
    const p = send(c, "after a member was removed");
    await until(() => gp.waiting > 0);
    w.event({ type: "rotate_scope_epoch", scope: "mailbox:mbx_1", epoch: 2, publicKey: scopePublicKey(newScopeSecret(), "x25519", w.ref("mailbox:mbx_1", 2)) });
    await e2ee.verifyOrg(async () => w.verify());
    gp.release();
    await rejectsWith(p, "E2eeKeyMissing");
    await tick(20);
    expect(s.rows(SHARD, "messages")).toEqual([]);
    c.close();
  });

  it("N4: unlock() with another identity tells the onLock listeners (what `syncE2eeQueryCache` purges TanStack on)", () => {
    const { w, e2ee } = setup();
    const reasons: string[] = [];
    e2ee.onLock((r) => reasons.push(r));
    // The same identity again: nothing purged.
    e2ee.unlock({ userId: "ana", org: w.verify() });
    expect(reasons).toEqual([]);
    e2ee.unlock({ userId: "bob", org: w.verify() });
    expect(reasons).toEqual(["identityChanged"]);
    expect(e2ee.locked).toBe(false);
  });

  it("an obsolete verification is ignored before the downgrade check: it resolves with the newer org (CodeRabbit)", async () => {
    const { w, e2ee } = setup();
    let releaseOld!: (v: E2eeVerifiedOrg) => void;
    const older = e2ee.verifyOrg(() => new Promise((r) => (releaseOld = r)));
    const newer = ktOf(w, Date.now());
    expect(await e2ee.verifyOrg(async () => newer)).toBe(newer);
    const v = w.verify();
    // The older one saw E2EE off (weaker than what is enforced now): it is obsolete, not a downgrade.
    releaseOld({ ...v, effectivePolicy: { ...v.effectivePolicy, enabled: false } });
    expect(await older).toBe(newer);
    // A current downgrade still needs confirmation.
    expect(() => e2ee.setOrg({ ...v, effectivePolicy: { ...v.effectivePolicy, enabled: false } })).toThrow(expect.objectContaining({ code: "E2eePolicyRefused" }));
  });
});

describe("PR 5 re-check 2: a sealed document's clear fields (B1, SF-B)", () => {
  const list = { kind: "query", fn: "messages:list", shard: SHARD } as const;
  /** Another client of the same world (its keys). */
  const other = (w: ReturnType<typeof world>, o: { cacheMaxEntries?: number } = {}) => {
    const e = e2eeClient({ manifest, ...o });
    w.fill(e.keyring);
    e.unlock({ userId: "ana", org: w.verify() });
    return e;
  };

  it("B1: a forged document in a genuine sealed document's clear field is refused (P-SF1a)", async () => {
    const { w, s, c } = setup();
    const a = collect<Msg[]>();
    c.subscribe(api.messages.list, { mailboxId: "mbx_1" }, {}, a.cb);
    const id = await send(c, "real");
    await until(() => a.last()?.value?.length === 1 && a.last()!.value![0]!.subject === "real");
    s.mutateDirect(SHARD, "evil:set", { table: "messages", id, fields: { quoted: { _id: "msg_01HZZZZZZZZZZZZZZZZZZZZZZZ", subject: "FORGED", body: "FORGED" } } });
    await until(() => a.last()?.status === "error");
    expect(code(a.last())).toBe("E2eeInvalidEnvelope");
    expect(JSON.stringify(a.seen.map((x) => x.value ?? null))).not.toContain("FORGED");
    // Deeper, without an `_id`, in an array of a sealed document's clear field: the same.
    const row = s.rows(SHARD, "messages")[0]!;
    const { quoted: _q, ...genuine } = row;
    expect(() => other(w).decode([{ ...genuine, also: [{ x: { subject: "FORGED2" } }] }], list)).toThrow(expect.objectContaining({ code: "E2eeInvalidEnvelope" }));
    c.close();
  });

  it("B1: a sealed document nested in another's clear field is opened (and authenticated)", async () => {
    const { w, s, c } = setup();
    const a = collect<Array<Msg & { quoted?: Msg; also?: Msg[] }>>();
    c.subscribe(api.messages.list, { mailboxId: "mbx_1" }, {}, a.cb);
    const first = await send(c, "first");
    await send(c, "second");
    const second = s.rows(SHARD, "messages")[1]!;
    s.mutateDirect(SHARD, "evil:set", { table: "messages", id: first, fields: { quoted: second, also: [second] } });
    await until(() => a.last()?.value?.[0]?.quoted !== undefined);
    const top = a.last()!.value![0]!;
    expect(top.subject).toBe("first");
    expect(top.quoted).toMatchObject({ subject: "second", body: "body of second" });
    expect(top.also![0]).toMatchObject({ subject: "second" });
    expect(e2eeMeta(top.quoted)).toMatchObject({ encrypted: true, table: "messages" });
    expect((top.quoted as Record<string, unknown>)._e2ee).toBeUndefined();
    // The same wire value decoded again: the same nested object (memoized).
    const e = other(w);
    const rows = s.rows(SHARD, "messages");
    const once = (await e.decode(rows, list)) as (typeof top)[];
    expect(once[0]!.quoted).toMatchObject({ subject: "second" });
    expect((e.decode(rows, list) as (typeof top)[])[0]!.quoted).toBe(once[0]!.quoted);
    // A nested envelope tampered with fails authentication (same keys): the whole result is the error.
    const env = second._e2ee as { ct: Uint8Array };
    const ct = env.ct.slice();
    ct[0]! ^= 1;
    await expect(other(w).decode([{ ...rows[0]!, quoted: { ...second, _e2ee: { ...env, ct } } }], list)).rejects.toMatchObject({ code: "E2eeDecryptFailed" });
    c.close();
  });

  it("S4 with nesting: cacheMaxEntries 0, an outer and a nested miss both open in one decode", async () => {
    const { w, s, c } = setup();
    const first = await send(c, "first");
    await send(c, "second");
    const second = s.rows(SHARD, "messages")[1]!;
    s.mutateDirect(SHARD, "evil:set", { table: "messages", id: first, fields: { quoted: second } });
    await until(() => s.rows(SHARD, "messages")[0]!.quoted !== undefined);
    const out = (await other(w, { cacheMaxEntries: 0 }).decode(s.rows(SHARD, "messages"), list)) as Array<Msg & { quoted: Msg }>;
    expect(out.map((x) => x.subject)).toEqual(["first", "second"]);
    expect(out[0]!.quoted.subject).toBe("second");
    c.close();
  });

  it("SF-B: an optional table's exemption holds only in a query that lists that table (P-SF1b)", () => {
    const notesBody: E2eeClientManifest = { ...manifest, tables: { ...manifest.tables, notes: { ...manifest.tables.notes!, fields: ["text", "body"] } } };
    const forged = [{ _id: "note_01HZZZZZZZZZZZZZZZZZZZZZZZ", mailboxId: "mbx_1", folder: "inbox", body: "FORGED" }];
    // `messages:list` lists only messages: a note in clear carrying `body` is a relabelled forgery.
    expect(() => setup({ manifest: notesBody }).e2ee.decode(forged, list)).toThrow(expect.objectContaining({ code: "E2eeInvalidEnvelope" }));
    // A query that lists notes too: the note's own field in clear is its legitimate plaintext.
    const both: E2eeClientManifest = { ...notesBody, queries: { "messages:list": ["messages", "notes"] } };
    const out = setup({ manifest: both }).e2ee.decode(forged, list) as Array<{ body: string }>;
    expect(out[0]!.body).toBe("FORGED");
    expect(e2eeMeta(out[0])).toMatchObject({ encrypted: false, mode: "plaintext", table: "notes" });
  });
});

describe("PR 5 re-check 2: sealing (CodeRabbit, nit)", () => {
  it("one snapshot of the fields for every attempt, `_e2ee.files` and the writer's cache (args changed meanwhile, scope rotated)", async () => {
    const gp = gatedProvider();
    const { w, s, c, e2ee } = setup({ provider: gp });
    gp.hold({ seals: true });
    const attachments = [FILE_A];
    const p = send(c, "with a file", { attachments });
    await until(() => gp.waiting > 0);
    // The app changes its args while the first attempt is sealing, then the scope rotates: the retry seals again.
    attachments.push(FILE_B);
    const sec = newScopeSecret();
    w.event({ type: "rotate_scope_epoch", scope: "mailbox:mbx_1", epoch: 2, publicKey: scopePublicKey(sec, "x25519", w.ref("mailbox:mbx_1", 2)) });
    e2ee.keyring.addScope(w.ref("mailbox:mbx_1", 2), sec, "x25519");
    await e2ee.verifyOrg(async () => w.verify());
    gp.release();
    await p;
    await until(() => s.rows(SHARD, "messages").length === 1);
    const row = s.rows(SHARD, "messages")[0]!;
    expect((row._e2ee as { epoch: number; files?: string[] }).epoch).toBe(2);
    expect((row._e2ee as { files?: string[] }).files).toEqual([FILE_A]);
    // What another client opens is what `files` lists, and what the writer's cache holds.
    const other = e2eeClient({ manifest });
    w.fill(other.keyring);
    other.keyring.addScope(w.ref("mailbox:mbx_1", 2), sec, "x25519");
    other.unlock({ userId: "ana", org: w.verify() });
    const call = { kind: "query", fn: "messages:list", shard: SHARD } as const;
    expect(((await other.decode([row], call)) as Msg[])[0]!.attachments).toEqual([FILE_A]);
    expect((e2ee.decode([row], call) as Msg[])[0]!.attachments).toEqual([FILE_A]);
    c.close();
  });

  it("a sealExtras that throws leaves no seal key behind unzeroized", () => {
    const w = world();
    const e2ee = e2eeClient({
      manifest,
      sealExtras: () => {
        throw new Error("blind index failed");
      },
    });
    w.fill(e2ee.keyring);
    e2ee.unlock({ userId: "ana", org: w.verify() });
    const keys: Array<{ key: { scopeKey: Uint8Array } } | undefined> = [];
    const orig = e2ee.keyring.sealKey.bind(e2ee.keyring);
    e2ee.keyring.sealKey = ((...a: Parameters<typeof orig>) => {
      const k = orig(...a);
      keys.push(k as never);
      return k;
    }) as typeof orig;
    expect(() => e2ee.seal({ mailboxId: "mbx_1", folder: "inbox", subject: "s", body: "b" }, { kind: "mutation", fn: "messages:send", shard: SHARD })).toThrow("blind index failed");
    expect(keys.every((k) => !k || k.key.scopeKey.every((b) => b === 0))).toBe(true);
  });
});

describe("PR 5 re-check 3 (CodeRabbit on 337efcee)", () => {
  const list = { kind: "query", fn: "messages:list", shard: SHARD } as const;

  it("an `_e2ee` that is no envelope, on an object of no known table, is walked as clear data", () => {
    const { e2ee } = setup();
    for (const doc of [{ _id: "zz_01HZZZZZZZZZZZZZZZZZZZZZZZ", _e2ee: { body: "FORGED" } }, { _e2ee: { x: [{ subject: "FORGED" }] } }])
      expect(() => e2ee.decode([doc], list)).toThrow(expect.objectContaining({ code: "E2eeInvalidEnvelope" }));
  });

  it("a valid envelope of a table the manifest does not know is handed out as it is", async () => {
    const { s, c, e2ee } = setup();
    await send(c, "real");
    const env = s.rows(SHARD, "messages")[0]!._e2ee;
    const doc = { _id: "zz_01HZZZZZZZZZZZZZZZZZZZZZZZ", _e2ee: env };
    expect((e2ee.decode([doc], list) as unknown[])[0]).toBe(doc);
    c.close();
  });

  it("confirm: a scope rotated after the seal (the mutation still queued) seals it again under the new epoch", async () => {
    const { w, e2ee } = setup();
    const call = { kind: "mutation", fn: "messages:send", shard: SHARD } as const;
    const m = e2ee.seal({ mailboxId: "mbx_1", folder: "inbox", subject: "queued", body: "b" }, call);
    const w1 = await m.wireArgs;
    expect((w1._e2ee as { epoch: number }).epoch).toBe(1);
    // Unchanged epoch: sent as they are (undefined), synchronously.
    expect(m.confirm!(w1)).toBeUndefined();
    const sec = newScopeSecret();
    w.event({ type: "rotate_scope_epoch", scope: "mailbox:mbx_1", epoch: 2, publicKey: scopePublicKey(sec, "x25519", w.ref("mailbox:mbx_1", 2)) });
    e2ee.keyring.addScope(w.ref("mailbox:mbx_1", 2), sec, "x25519");
    await e2ee.verifyOrg(async () => w.verify());
    const again = m.confirm!(w1);
    expect(again).toBeInstanceOf(Promise);
    const w2 = await again!;
    expect((w2._e2ee as { epoch: number }).epoch).toBe(2);
    expect(w2.id).toBe(w1.id);
    expect(m.confirm!(w2)).toBeUndefined();
    // Without the new epoch's key: no send (E2eeKeyMissing).
    const w3 = await e2ee.seal({ mailboxId: "mbx_1", folder: "inbox", subject: "x", body: "y" }, call).wireArgs;
    const m4 = e2ee.seal({ mailboxId: "mbx_1", folder: "inbox", subject: "x", body: "y" }, call);
    const w4 = await m4.wireArgs;
    void w3;
    w.event({ type: "rotate_scope_epoch", scope: "mailbox:mbx_1", epoch: 3, publicKey: scopePublicKey(newScopeSecret(), "x25519", w.ref("mailbox:mbx_1", 3)) });
    await e2ee.verifyOrg(async () => w.verify());
    await rejectsWith(Promise.resolve().then(() => m4.confirm!(w4)!), "E2eeKeyMissing");
  });

  it("confirm through the client: a mutation sealed while an earlier one holds the queue goes out under the epoch current at its turn", async () => {
    const w = world();
    const s = server();
    const e2ee = e2eeClient({ manifest });
    w.fill(e2ee.keyring);
    e2ee.unlock({ userId: "ana", org: w.verify() });
    // A plugin before the E2EE one holds the first mutation's args: the second is sealed at once and waits its turn.
    let releaseFirst!: () => void;
    const slow: ClientPlugin = {
      name: "slow",
      mutationArgs: (a) => (a.subject === "first" ? { wireArgs: new Promise<Record<string, unknown>>((r) => (releaseFirst = () => r(a))) } : { wireArgs: a }),
    };
    const c = client(s, [composePlugins(slow, e2ee.plugin)]);
    const one = send(c, "first");
    const two = send(c, "second");
    await tick(20);
    expect(s.rows(SHARD, "messages")).toEqual([]);
    // A member is removed meanwhile: the scope rotates.
    const sec = newScopeSecret();
    w.event({ type: "rotate_scope_epoch", scope: "mailbox:mbx_1", epoch: 2, publicKey: scopePublicKey(sec, "x25519", w.ref("mailbox:mbx_1", 2)) });
    e2ee.keyring.addScope(w.ref("mailbox:mbx_1", 2), sec, "x25519");
    e2ee.setOrg(w.verify());
    releaseFirst();
    await Promise.all([one, two]);
    await until(() => s.rows(SHARD, "messages").length === 2);
    expect(s.rows(SHARD, "messages").map((r) => [(r._e2ee as { epoch: number }).epoch])).toEqual([[2], [2]]);
    c.close();
  });

  it("sealExtras gets a copy of its own: bytes it changes later change neither the seal nor the writer's cache", async () => {
    const m: E2eeClientManifest = {
      tables: { blobs: { prefix: "blob", mode: "required", scope: "org", fields: ["data"], wkms: ["scope-aes-gcm"] } },
      functions: { "blobs:add": { table: "blobs", fields: ["data"], id: "id" } },
      queries: { "blobs:list": ["blobs"] },
    };
    const w = world();
    let kept: Record<string, unknown> | undefined;
    const e2ee = e2eeClient({ manifest: m, sealExtras: ({ fields }) => void (kept = fields as Record<string, unknown>) });
    w.fill(e2ee.keyring);
    e2ee.unlock({ userId: "ana", org: w.verify() });
    const wire = await e2ee.seal({ data: new Uint8Array([1, 2, 3]) }, { kind: "mutation", fn: "blobs:add", shard: SHARD }).wireArgs;
    (kept!.data as Uint8Array)[0] = 99;
    const doc = { _id: wire.id, _e2ee: wire._e2ee };
    const call = { kind: "query", fn: "blobs:list", shard: SHARD } as const;
    expect([...((e2ee.decode([doc], call) as Array<{ data: Uint8Array }>)[0]!.data)]).toEqual([1, 2, 3]);
    const other = e2eeClient({ manifest: m });
    w.fill(other.keyring);
    other.unlock({ userId: "ana", org: w.verify() });
    expect([...((await other.decode([doc], call)) as Array<{ data: Uint8Array }>)[0]!.data]).toEqual([1, 2, 3]);
  });
});

describe("PR 5 re-check 3 (security)", () => {
  it("confirm after a lock and a new unlock drops the mutation: the epoch it held is stale", async () => {
    const { w, e2ee } = setup();
    const call = { kind: "mutation", fn: "messages:send", shard: SHARD } as const;
    const m = e2ee.seal({ mailboxId: "mbx_1", folder: "inbox", subject: "queued", body: "b" }, call);
    const w1 = await m.wireArgs;
    e2ee.lock();
    // A member removed while locked: the scope rotates, then the user unlocks again with the new key.
    const sec = newScopeSecret();
    w.event({ type: "rotate_scope_epoch", scope: "mailbox:mbx_1", epoch: 2, publicKey: scopePublicKey(sec, "x25519", w.ref("mailbox:mbx_1", 2)) });
    w.fill(e2ee.keyring);
    e2ee.keyring.addScope(w.ref("mailbox:mbx_1", 2), sec, "x25519");
    e2ee.unlock({ userId: "ana", org: w.verify() });
    await rejectsWith(Promise.resolve().then(() => m.confirm!(w1)!), "E2eeLocked");
  });

  it("a cyclic or absurdly deep result is a typed refusal, not a stack overflow", () => {
    const { e2ee } = setup();
    const list = { kind: "query", fn: "messages:list", shard: SHARD } as const;
    const cyc: Record<string, unknown> = { a: 1 };
    cyc.self = cyc;
    let deep: unknown = 1;
    for (let i = 0; i < 5000; i++) deep = [deep];
    for (const v of [[cyc], deep]) expect(() => e2ee.decode(v, list)).toThrow(expect.objectContaining({ code: "E2eeInvalidEnvelope" }));
  });
});
