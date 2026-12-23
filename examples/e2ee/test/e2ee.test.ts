// The encrypted org end to end, on workerd with the app's real Worker: Better Auth accounts and organizations (Auth
// DO), the org's Shard DO with its own SQLite, R2, the email component and the ephemeral pairing channel. Every client
// is an `EmberClient` with the E2EE plugin driven by `web/src/secure.ts` (what the page runs). After each flow, the
// server's own storage is read directly (`runInDurableObject`): no plaintext of an encrypted field, ever, and no extra
// DO row on the common write path.
import { createExecutionContext, env, SELF } from "cloudflare:test";
import { decodeJson, encodeJson, EmberClient } from "@freecorps/ember-client";
import { idMicros, makeIdMicros } from "@freecorps/ember-server";
import { e2eeMeta } from "@freecorps/ember-e2ee/client";
import { signingPublicKey } from "@freecorps/ember-e2ee/crypto";
import { identityFor, inlineScryptRunner, type ScryptRunner } from "@freecorps/ember-e2ee/custody";
import { runClientMigration, type E2eeMigrationTransport } from "@freecorps/ember-e2ee/migrations";
import { afterEach, describe, expect, it } from "vitest";
import { api } from "../ember/_generated/api";
import { e2eeManifest } from "../ember/_generated/e2ee";
import { plain, type Doc, type Note } from "../web/src/secure.ts";
import worker from "./worker.ts";
import { BASE, device, dump, fastTestRunner, inspect, organization, PASSPHRASE, signUp, sql, type Account } from "./world.ts";

const MiB = 1024 * 1024;
const open: EmberClient[] = [];
afterEach(() => {
  for (const c of open.splice(0)) c.close();
});
const dev = (who: Account, o: { now?: () => number; runner?: ScryptRunner } = {}) => {
  const d = device(who, o);
  open.push(d.client);
  return d;
};

/** Ana (owner, chain admin) and Bob (member) in an encrypted org; notes start in clear (the policy encrypts `docs` only). */
async function encryptedOrg(o: { guests?: number; runner?: ScryptRunner } = {}) {
  const [ana, bob, ...guests] = await Promise.all([signUp("ana"), signUp("bob"), ...Array.from({ length: o.guests ?? 0 }, (_, i) => signUp(`guest${i}`))]);
  const orgId = await organization(ana, [bob, ...guests]);
  const devOpts = o.runner ? { runner: o.runner } : {};
  const a = dev(ana, devOpts);
  const b = dev(bob, devOpts);
  const kit = await a.me.onboard({ passphrase: PASSPHRASE, deviceName: "Ana's laptop" });
  await b.me.onboard({ passphrase: PASSPHRASE, deviceName: "Bob's laptop" });
  const g = guests.map((x) => dev(x, devOpts));
  for (const x of g) await x.me.onboard({ passphrase: PASSPHRASE });
  const root = await a.me.createOrg(orgId, { modules: ["docs"] });
  await a.me.addMember(orgId, bob.id);
  // Guests: in the org's chain (grants can target them), but no keybox: they read only what is shared with them.
  for (const x of guests) await a.me.addMember(orgId, x.id, { keys: false });
  await a.me.openOrg(orgId);
  await b.me.openOrg(orgId, { creatorUserId: ana.id });
  return { orgId, shard: `org:${orgId}` as const, ana, bob, guests, a, b, g, kit, root };
}

const marker = (s: string) => `${s}-${crypto.randomUUID().slice(0, 8)}`;

/** An org proves it owns `domain`: claims it, publishes the TXT record in the fake DNS (test/dns.ts), verifies it. */
async function verifiedDomain(me: ReturnType<typeof device>["me"], domain: string): Promise<void> {
  const rec = await me.claimDomain(domain);
  expect(rec.name).toBe(`_ember-mail.${domain}`);
  await fetch("https://dns.test/__txt", { method: "POST", body: JSON.stringify(rec) });
  await me.verifyDomain(domain);
}
const freshDomain = () => `acme-${crypto.randomUUID().slice(0, 8)}.test`;
const counts = async (shard: string) => {
  const rows = await sql<{ name: string }>(shard, `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'e2ee$%'`);
  const out: Record<string, number> = {};
  for (const { name } of rows) out[name] = (await sql<{ n: number }>(shard, `SELECT count(*) AS n FROM "${name}"`))[0]!.n;
  return out;
};

describe("an encrypted org on workerd", () => {
  it("org creation and sigchain, unlock on a new device (passphrase and Recovery Key), encrypted documents", async () => {
    const w = await encryptedOrg({ runner: inlineScryptRunner });
    // The chain both members verified: ana admin, both members, epoch 1 of the org scope, the signed policy.
    const org = w.b.me.org!;
    expect(org.state.admins.has(w.ana.id)).toBe(true);
    expect([...org.state.members.keys()].sort()).toEqual([w.ana.id, w.bob.id].sort());
    expect(org.state.scopes.get(w.shard)!.epoch).toBe(1);
    expect(org.effectivePolicy).toMatchObject({ enabled: true, modules: ["docs"], suite: "classic" });

    // Ana writes in clear; the plugin seals { title, body } bound to the generated id.
    const title = marker("Q3-board-minutes");
    const body = marker("acquisition-target-is-Globex");
    const id = (await w.a.client.mutation(plain(api.docs.add), { title, body }, { shard: w.shard }));
    const seen = (await w.b.client.query(api.docs.list, {}, { shard: w.shard })) as unknown as Doc[];
    expect(seen.map((d) => [d._id, d.title, d.body])).toEqual([[id, title, body]]);
    expect(e2eeMeta(seen[0])).toMatchObject({ encrypted: true, mode: "e2ee", scope: w.shard, epoch: 1 });

    // The server's database: the row holds `_e2ee` and no column for title or body; neither text appears anywhere.
    const [row] = await sql<Record<string, unknown>>(w.shard, `SELECT * FROM "docs" WHERE "_id" = ?`, id);
    expect(row).toHaveProperty("_e2ee");
    expect(Object.keys(row!)).not.toContain("title");
    expect(Object.keys(row!)).not.toContain("body");
    const db = await dump(w.shard);
    expect(db).not.toContain(title);
    expect(db).not.toContain(body);

    // A new device of ana's: nothing local, the vault unlocked with the passphrase, checked against her chain.
    const laptop2 = dev(w.ana, { runner: inlineScryptRunner });
    await laptop2.me.unlock({ passphrase: PASSPHRASE });
    await laptop2.me.openOrg(w.orgId, { creatorUserId: w.ana.id });
    expect(((await laptop2.client.query(api.docs.get, { id }, { shard: w.shard })) as unknown as Doc).title).toBe(title);
    // And with the Recovery Key instead (the kit shown once at onboarding); a wrong passphrase fails.
    const laptop3 = dev(w.ana, { runner: inlineScryptRunner });
    await expect(laptop3.me.unlock({ passphrase: "not the passphrase" })).rejects.toMatchObject({ code: "E2eeDecryptFailed" });
    await laptop3.me.unlock({ recoveryKey: w.kit.recoveryKey });
    await laptop3.me.openOrg(w.orgId, { creatorUserId: w.ana.id });
    expect(((await laptop3.client.query(api.docs.get, { id }, { shard: w.shard })) as unknown as Doc).body).toBe(body);

    // lock(): keys zeroized, the decrypted cache purged; the next read is E2eeLocked, never plaintext.
    laptop3.me.lock();
    await expect(laptop3.client.query(api.docs.get, { id }, { shard: w.shard })).rejects.toMatchObject({ code: "E2eeLocked" });
  });

  it("0 extra DO rows on the common path: an encrypted write costs what a write in clear costs, and no e2ee row", async () => {
    const w = await encryptedOrg();
    // The same table ("optional" notes), the same fields: one note in clear, then (policy encrypts notes) one sealed.
    const c0 = await counts(w.shard);
    const i0 = await inspect(w.shard);
    await w.a.client.mutation(plain(api.notes.add), { folder: "inbox", text: "a note in clear" }, { shard: w.shard });
    const i1 = await inspect(w.shard);
    const c1 = await counts(w.shard);
    await w.a.me.setPolicy(w.orgId, "all");
    await w.a.me.refreshOrg();
    const c2 = await counts(w.shard);
    const i2 = await inspect(w.shard);
    const sealedId = (await w.a.client.mutation(plain(api.notes.add), { folder: "inbox", text: "a sealed note" }, { shard: w.shard }));
    const i3 = await inspect(w.shard);
    const c3 = await counts(w.shard);
    const plainRows = i1.rows.written - i0.rows.written;
    const sealedRows = i3.rows.written - i2.rows.written;
    // Exactly: the note in clear writes its document, its `by_folder` entry, the search index's filter entry and the
    // full-text row of `text`; the sealed one the same rows minus that full-text row (the server cannot index what it
    // cannot read). Nothing else: the DEK travels inside `_e2ee.wk`.
    // And in both, the two rows of the transaction guard (runtime `turn-guard.ts`, #493).
    expect(plainRows).toBe(4 + 2);
    expect(sealedRows).toBe(plainRows - 1);
    // Each write on its own adds no row to the component's tables (no per-document key, grant or keybox).
    expect(c1).toEqual(c0);
    expect(c3).toEqual(c2);
    const [sealed] = await sql<Record<string, unknown>>(w.shard, `SELECT "text", "_e2ee" FROM "notes" WHERE "_id" = ?`, sealedId);
    expect(sealed!.text ?? null).toBeNull();
    expect(sealed!._e2ee).toBeTruthy();
  });

  it("ids the plugin generates on the real engine: a slot taken by another member is retried under a fresh id (S1, N3)", async () => {
    const w = await encryptedOrg();
    // Ana's device writes a burst in ONE millisecond (a frozen clock): its ids take consecutive µs slots.
    const t0 = Date.now();
    const burst = dev(w.ana, { now: () => t0 });
    await burst.me.unlock({ passphrase: PASSPHRASE });
    await burst.me.openOrg(w.orgId, { creatorUserId: w.ana.id });
    const first = (await burst.client.mutation(plain(api.notes.add), { folder: "burst", text: "n0" }, { shard: w.shard })) as string;
    const us = idMicros(first)!;
    expect(Math.floor(us / 1000)).toBe(t0);
    // Bob, a member, sees that id and writes notes with ids of his own choosing in the next slots (µs + 1 .. + 3).
    const prefix = first.slice(0, first.lastIndexOf("_"));
    const squat = [1, 2, 3].map((k) => makeIdMicros(prefix, us + k, Math.random));
    for (const id of squat) await w.b.client.mutation(plain(api.notes.add), { id: id as never, folder: "burst", text: "squatter" }, { shard: w.shard });
    // Ana's next writes would take exactly those slots: the engine refuses each (`DocumentExists`), the plugin seals
    // it again under a fresh id, and every write lands.
    const ids = (await Promise.all([1, 2, 3].map((i) => burst.client.mutation(plain(api.notes.add), { folder: "burst", text: `n${i}` }, { shard: w.shard })))) as string[];
    expect(new Set([first, ...ids, ...squat]).size).toBe(7);
    const listed = (await w.b.client.query(api.notes.list, { folder: "burst" }, { shard: w.shard })) as unknown as Note[];
    expect(listed.filter((n) => n.text !== "squatter").map((n) => n.text).sort()).toEqual(["n0", "n1", "n2", "n3"]);
    // An id the app gave is never replaced: taken, the call fails as it is.
    await expect(w.a.client.mutation(plain(api.notes.add), { id: squat[0] as never, folder: "burst", text: "mine" }, { shard: w.shard })).rejects.toMatchObject({ code: "DocumentExists" });
  });

  it("first contact with an org's chain needs an anchor; lock() drops the device keys and the open org", async () => {
    const w = await encryptedOrg();
    // A user who never set up encryption: `NoEncryptedAccount` (the one case the page offers "set up"), unlike a chain
    // that fails verification or a network error.
    const carol = await signUp("carol");
    await expect(dev(carol).me.userChain(carol.id)).rejects.toMatchObject({ code: "NoEncryptedAccount" });
    // A new device without a pin: no anchor → refused (a chain of the server's choosing is never pinned); the root
    // key id the creator shares out of band, or the creator, anchors it.
    const fresh = dev(w.bob);
    await fresh.me.unlock({ passphrase: PASSPHRASE });
    await expect(fresh.me.openOrg(w.orgId)).rejects.toThrow(/first contact/);
    await expect(fresh.me.openOrg(w.orgId, { expectRootKeyId: new Uint8Array(32).fill(7) })).rejects.toMatchObject({ code: "E2eeSigchainInvalid" });
    const other = dev(w.bob);
    await other.me.unlock({ passphrase: PASSPHRASE });
    await other.me.openOrg(w.orgId, { expectRootKeyId: w.root });
    expect(other.me.shard).toBe(w.shard);
    // A lock() during the last keybox open (here: right before its key goes in the keyring the lock cleared) installs
    // nothing, assigns no org and leaves the plugin locked (CodeRabbit).
    const racing = dev(w.bob);
    await racing.me.unlock({ passphrase: PASSPHRASE });
    const keyring = racing.me.e2ee.keyring;
    const add = keyring.addScope.bind(keyring);
    keyring.addScope = (...a: Parameters<typeof add>) => (racing.me.lock(), add(...a));
    await expect(racing.me.openOrg(w.orgId, { expectRootKeyId: w.root })).rejects.toThrow(/locked/);
    expect(keyring.scopeSecret({ orgId: w.orgId, chainGen: 1, scope: w.shard, epoch: 1 })).toBeUndefined();
    expect(racing.me.e2ee.locked).toBe(true);
    expect(racing.me.org).toBeNull();
    expect(() => racing.me.shard).toThrow(/no org open/);
    // lock(): the device's secret keys (this onboarding device's) zeroized and dropped, no org open any more (`shard`
    // throws), and what needs the Master Key or the org says "locked" instead of a TypeError.
    const device = w.a.me.device!;
    expect(device.enc.secretKey.some((x) => x !== 0)).toBe(true);
    w.a.me.lock();
    expect(device.enc.secretKey.every((x) => x === 0)).toBe(true);
    expect(device.signing.secretKey.every((x) => x === 0)).toBe(true);
    expect(w.a.me.device).toBeNull();
    expect(() => w.a.me.shard).toThrow(/no org open/);
    await expect(w.a.me.joinPairing("qr")).rejects.toThrow(/locked/);
    await expect(w.a.me.openShared("docs_x" as never, w.ana.id)).rejects.toThrow(/locked/);
    await expect(w.a.me.refreshOrg()).rejects.toThrow(/locked/);
  });

  it("a lock() once createOrg uploaded the links still publishes the creator's keybox: the org opens after an unlock (S4)", async () => {
    const ana = await signUp("ana");
    const orgId = await organization(ana);
    const a = dev(ana);
    await a.me.onboard({ passphrase: PASSPHRASE });
    // The lock lands right after the chain is uploaded and verified, before the keybox is published.
    const verify = a.me.verifyOrg.bind(a.me);
    a.me.verifyOrg = async (...args: Parameters<typeof verify>) => {
      const v = await verify(...args);
      a.me.verifyOrg = verify;
      a.me.lock();
      return v;
    };
    await expect(a.me.createOrg(orgId)).rejects.toThrow(/locked/);
    // Nothing installed on this device: no key, no org, the plugin locked.
    expect(a.me.e2ee.keyring.scopeSecret({ orgId, chainGen: 1, scope: `org:${orgId}`, epoch: 1 })).toBeUndefined();
    expect(a.me.org).toBeNull();
    expect(a.me.e2ee.locked).toBe(true);
    // The creator's keybox is on the server: after an unlock the org opens with its epoch key and writes sealed.
    await a.me.unlock({ passphrase: PASSPHRASE });
    await a.me.openOrg(orgId, { creatorUserId: ana.id });
    const title = marker("after-lock");
    const id = await a.client.mutation(plain(api.docs.add), { title, body: "sealed" }, { shard: a.me.shard });
    expect(String(id)).toMatch(/^docs_/);
    expect(await dump(a.me.shard)).not.toContain(title);
  });

  it("createOrg is atomic (bootstrapOrg): a refused keybox stores no link either, and createOrg simply runs again", async () => {
    const ana = await signUp("ana");
    const orgId = await organization(ana);
    const a = dev(ana);
    await a.me.onboard({ passphrase: PASSPHRASE });
    // The keybox part of the one call is refused (here: a box the server rejects): the links in that call go with it.
    const mutation = a.client.mutation.bind(a.client) as unknown as (r: unknown, x: unknown, o?: unknown) => Promise<unknown>;
    a.client.mutation = ((ref: unknown, args: Record<string, unknown>, o: unknown) => {
      if (args && Array.isArray(args.links) && Array.isArray(args.boxes)) {
        a.client.mutation = mutation as typeof a.client.mutation;
        return mutation(ref, { ...args, boxes: (args.boxes as Record<string, unknown>[]).map((b) => ({ ...b, wrapped: new Uint8Array(0) })) }, o);
      }
      return mutation(ref, args, o);
    }) as unknown as typeof a.client.mutation;
    await expect(a.me.createOrg(orgId)).rejects.toMatchObject({ code: "E2eeBadRequest" });
    expect(a.me.org).toBeNull();
    expect(await a.client.query(api.e2ee.orgLinks, {}, { shard: `org:${orgId}` as const })).toBeNull();
    expect(await counts(`org:${orgId}`)).toMatchObject({ "e2ee$org_sigchain": 0, "e2ee$scope_keyboxes": 0 });
    // Nothing half-made: the same call again creates the org, with its keybox.
    await a.me.createOrg(orgId);
    a.me.lock();
    await a.me.unlock({ passphrase: PASSPHRASE });
    await a.me.openOrg(orgId, { creatorUserId: ana.id });
    expect(await counts(`org:${orgId}`)).toMatchObject({ "e2ee$org_sigchain": 4, "e2ee$scope_keyboxes": 1 });
  });

  it("lock() during an in-flight onboard() or unlock(): nothing adopted, the keyring locked and empty, the secrets zeroized", async () => {
    // Every buffer zero-filled meanwhile, as it was right before (what a wipe wiped).
    const wiped: Uint8Array[] = [];
    const fill = Uint8Array.prototype.fill;
    const spy = function (this: Uint8Array, ...args: Parameters<Uint8Array["fill"]>) {
      if (args[0] === 0 && args.length === 1 && this.byteLength > 0 && this.some((x) => x !== 0)) wiped.push(new Uint8Array(this));
      return fill.apply(this, args);
    };
    const ana = await signUp("ana");
    // onboard: the lock lands once the chain is uploaded, while the vault slots are stored.
    const a = dev(ana);
    const mutation = a.client.mutation.bind(a.client) as unknown as (r: unknown, x: unknown, o?: unknown) => Promise<unknown>;
    a.client.mutation = ((ref: unknown, args: Record<string, unknown>, o: unknown) => {
      if (args && Array.isArray(args.slots)) a.me.lock();
      return mutation(ref, args, o);
    }) as unknown as typeof a.client.mutation;
    Uint8Array.prototype.fill = spy as typeof fill;
    try {
      await expect(a.me.onboard({ passphrase: PASSPHRASE })).rejects.toThrow(/locked/);
    } finally {
      Uint8Array.prototype.fill = fill;
    }
    expect(a.me.umk).toBeNull();
    expect(a.me.identity).toBeNull();
    expect(a.me.device).toBeNull();
    expect(a.me.e2ee.locked).toBe(true);
    expect(a.me.e2ee.keyring.size).toBe(0);
    // The chain it uploaded names the keys that were wiped: the Master Key (it derives that chain) and its master key.
    const chain = (await a.me.userChain(ana.id)).state;
    const umk = wiped.find((b) => b.length === 32 && identityFor(b, chain) !== null);
    expect(umk).toBeDefined();
    const master = identityFor(umk!, chain)!;
    expect(wiped.some((b) => b.length === master.master.secretKey.length && b.every((x, i) => x === master.master.secretKey[i]))).toBe(true);
    // The device's keys too (its signing key is in the chain's add_device).
    const deviceKeys = [...chain.devices.values()].map((d) => d.signingKey.publicKey);
    expect(wiped.some((b) => deviceKeys.some((pk) => { try { return signingPublicKey("classic", b).every((x, i) => x === pk[i]); } catch { return false; } }))).toBe(true);

    // unlock on another device: the lock lands while the vault is opened (scrypt): the Master Key never stays.
    wiped.length = 0;
    // eslint-disable-next-line prefer-const
    let b: ReturnType<typeof dev>;
    b = dev(ana, {
      runner: async (job) => {
        const k = await fastTestRunner(job);
        b.me.lock(); // locked while the vault is opened: the key it derives still comes back
        return k;
      },
    });
    // The slots were stored before the first lock (the mutation ran): the vault opens.
    Uint8Array.prototype.fill = spy as typeof fill;
    try {
      await expect(b.me.unlock({ passphrase: PASSPHRASE })).rejects.toThrow(/locked/);
    } finally {
      Uint8Array.prototype.fill = fill;
    }
    expect(b.me.umk).toBeNull();
    expect(b.me.identity).toBeNull();
    expect(b.me.e2ee.keyring.size).toBe(0);
    expect(wiped.some((x) => x.length === 32 && x.every((v, i) => v === umk![i]))).toBe(true);
    // Unlocked for real afterwards (a device without the hook): the same Master Key.
    const c = dev(ana);
    await c.me.unlock({ passphrase: PASSPHRASE });
    expect(c.me.umk).toEqual(umk);
  });

  it("lock() while the chain is uploading: the vault slots still go (the account stays unlockable), nothing adopted", async () => {
    const cy = await signUp("cy");
    const a = dev(cy);
    const mutation = a.client.mutation.bind(a.client) as unknown as (r: unknown, x: unknown, o?: unknown) => Promise<unknown>;
    const sent: string[] = [];
    a.client.mutation = ((ref: unknown, args: Record<string, unknown>, o: unknown) => {
      // Locked as the FIRST link goes out.
      if (args && "link" in args && sent.length === 0) a.me.lock();
      sent.push(args && Array.isArray(args.slots) ? "slots" : "link");
      return mutation(ref, args, o);
    }) as unknown as typeof a.client.mutation;
    await expect(a.me.onboard({ passphrase: PASSPHRASE })).rejects.toThrow(/locked/);
    // Every link, then the slots: an account published without them could never be unlocked.
    expect(sent).toEqual(["link", "link", "slots"]);
    expect(a.me.umk).toBeNull();
    expect(a.me.identity).toBeNull();
    expect(a.me.device).toBeNull();
    expect(a.me.e2ee.keyring.size).toBe(0);
    // Another device opens the vault with the passphrase.
    const b = dev(cy);
    await b.me.unlock({ passphrase: PASSPHRASE });
    expect(b.me.identity).not.toBeNull();
  });

  it("refreshOrg tells the plugin a weakening is confirmed only when the user confirmed it in that call", async () => {
    const w = await encryptedOrg();
    await w.a.me.setPolicy(w.orgId, "all");
    await w.b.me.refreshOrg();
    // The admin weakens the policy back (notes in clear). Bob is asked and says no: notes stay sealed.
    await w.a.me.setPolicy(w.orgId, ["docs"]);
    await w.b.me.refreshOrg({ confirm: () => false });
    expect(w.b.me.e2ee.getState().policy?.modules).toBe("all");
    // His pin took the change in another call (the confirmation was not this one): the plugin is not told "confirmed".
    await w.b.me.verifyOrg(w.orgId, { confirm: () => true });
    await expect(w.b.me.refreshOrg({ confirm: () => false })).rejects.toMatchObject({ code: "E2eePolicyRefused" });
    expect(w.b.me.e2ee.getState().policy?.modules).toBe("all");
    const id = (await w.b.client.mutation(plain(api.notes.add), { folder: "inbox", text: "still sealed" }, { shard: w.shard })) as string;
    expect((await sql<Record<string, unknown>>(w.shard, `SELECT "_e2ee" FROM "notes" WHERE "_id" = ?`, id))[0]!._e2ee).toBeTruthy();
  });

  it("encrypted files in R2 (EMBERF2): upload, whole and range reads; nothing in clear in the bucket", async () => {
    const w = await encryptedOrg();
    const secret = marker("PAYROLL-2026");
    const content = new Uint8Array(2 * MiB + 777);
    const m = new TextEncoder().encode(secret);
    for (let i = 0; i < content.length; i++) content[i] = i % 4096 < m.length ? m[i % 4096]! : (i * 31) & 0xff;
    const ref = await w.a.me.uploadFile(content, { name: "payroll.xlsx", type: "application/vnd.ms-excel", fetch: fetchSelf as typeof fetch });
    const id = (await w.a.client.mutation(plain(api.docs.add), { title: "Payroll", body: "see attachment", file: ref }, { shard: w.shard }));
    // The file id is bound in `_e2ee.files` (refcount, GC) while its key, name and type stay inside the envelope.
    expect((await sql(w.shard, `SELECT refcount FROM _files WHERE id = ?`, ref.id))[0]).toMatchObject({ refcount: 1 });
    const objects = (await env.EMBER_FILES.list()).objects;
    // The loop below checks something: the upload is in the bucket.
    expect(objects.length).toBeGreaterThan(0);
    for (const o of objects) {
      const raw = new TextDecoder("latin1").decode(new Uint8Array(await (await env.EMBER_FILES.get(o.key))!.arrayBuffer()));
      expect(raw).not.toContain(secret);
      expect(raw).not.toContain("payroll.xlsx");
    }
    // Bob reads the document, then the file, whole (every chunk + SHA-256) and by range (only the chunks covered).
    const doc = (await w.b.client.query(api.docs.get, { id }, { shard: w.shard })) as unknown as Doc;
    expect(doc.file).toMatchObject({ name: "payroll.xlsx", size: content.length });
    const selfFetch = ((u: RequestInfo | URL, i?: RequestInit) => fetchSelf(u, i)) as typeof fetch;
    const whole = await w.b.me.readFile(doc.file!, { fetch: selfFetch });
    expect(whole.length).toBe(content.length);
    expect(whole.every((x, i) => x === content[i])).toBe(true);
    const s = MiB - 50;
    expect(await w.b.me.readRange(doc.file!, s, s + 100, { fetch: selfFetch })).toEqual(content.slice(s, s + 100));
  });

  it("O(1) sharing: one grant row, no object re-uploaded; a guest without the org key opens the document and its file", async () => {
    const w = await encryptedOrg({ guests: 1 });
    const [guest] = w.g;
    const content = new TextEncoder().encode(marker("contract-draft").repeat(5000));
    const ref = await w.a.me.uploadFile(content, { name: "contract.pdf", type: "application/pdf", fetch: fetchSelf as typeof fetch });
    const id = (await w.a.client.mutation(plain(api.docs.add), { title: "Contract", body: "for the guest", file: ref }, { shard: w.shard }));
    // The guest is in the chain but holds no key of the org scope: the document does not open for them.
    await guest!.me.openOrg(w.orgId, { creatorUserId: w.ana.id });
    await expect(guest!.client.query(api.docs.get, { id }, { shard: w.shard })).rejects.toMatchObject({ code: "E2eeKeyMissing" });

    const before = { grants: (await counts(w.shard))["e2ee$e2ee_grants"] ?? 0, objects: (await env.EMBER_FILES.list()).objects.length, files: (await sql<{ n: number }>(w.shard, `SELECT count(*) AS n FROM _files`))[0]!.n };
    const i0 = await inspect(w.shard);
    const doc = (await w.a.client.query(api.docs.get, { id }, { shard: w.shard })) as unknown as Doc;
    await w.a.me.share(doc, w.guests[0]!.id);
    const i1 = await inspect(w.shard);
    expect((await counts(w.shard))["e2ee$e2ee_grants"]).toBe(before.grants + 1);
    expect((await env.EMBER_FILES.list()).objects.length).toBe(before.objects);
    expect((await sql<{ n: number }>(w.shard, `SELECT count(*) AS n FROM _files`))[0]!.n).toBe(before.files);
    // The grant's whole cost in DO rows (5: the grant, its index entries, the item's grantsVersion; 2: the transaction
    // guard, #493), whatever the file's size.
    expect(i1.rows.written - i0.rows.written).toBe(5 + 2);

    const shared = await guest!.me.openShared(id, w.ana.id);
    expect(shared).toMatchObject({ title: "Contract", body: "for the guest" });
    const selfFetch = ((u: RequestInfo | URL, i?: RequestInit) => fetchSelf(u, i)) as typeof fetch;
    const bytes = await guest!.me.readFile(shared.file!, { fetch: selfFetch });
    expect(bytes.length).toBe(content.length);
  });

  it("zero-access email intake: sealed to the org's public key before anything is stored; members open it", async () => {
    const w = await encryptedOrg();
    const mailbox = `support-${crypto.randomUUID().slice(0, 6)}`;
    const domain = freshDomain();
    const address = `${mailbox}@${domain}`;
    await verifiedDomain(w.a.me, domain);
    await w.a.me.connectMailbox(mailbox, address);
    // Bob (a member, not an admin) cannot connect a mailbox.
    await expect(w.b.me.connectMailbox(`x-${mailbox}`, `x-${address}`)).rejects.toThrow();

    const subject = marker("Merger-term-sheet");
    const text = marker("valuation-is-4.2B");
    const raw = [
      "Authentication-Results: mx.cloudflare.net; dkim=pass header.d=globex.test; dmarc=pass header.from=globex.test; spf=pass",
      "From: Hank <hank@globex.test>",
      `To: ${address}`,
      `Subject: ${subject}`,
      `Message-ID: <${crypto.randomUUID()}@globex.test>`,
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="xx"',
      "",
      "--xx",
      "Content-Type: text/plain; charset=utf-8",
      "",
      text,
      "--xx",
      'Content-Type: application/pdf; name="terms.pdf"',
      'Content-Disposition: attachment; filename="terms.pdf"',
      "Content-Transfer-Encoding: base64",
      "",
      btoa(`%PDF-1.4 ${text}`),
      "--xx--",
      "",
    ].join("\r\n");
    const bytes = new TextEncoder().encode(raw);
    let rejected: string | null = null;
    const msg = { from: "hank@globex.test", to: address, headers: new Headers(), raw: new Response(bytes).body!, rawSize: bytes.length, setReject: (r: string) => void (rejected = r), forward: async () => ({}), reply: async () => ({}) };
    await worker.email!(msg as never, env as never, createExecutionContext());
    expect(rejected).toBeNull();

    // The component's shard (global:main) and the bucket hold no byte of the content.
    const db = await dump("global:main");
    expect(db).not.toContain(subject);
    expect(db).not.toContain(text);
    expect(db).toContain("hank@globex.test"); // routing metadata stays in clear (by design)
    // The message's attachment went to the bucket: the loop below checks something.
    const stored = (await env.EMBER_FILES.list()).objects;
    expect(stored.length).toBeGreaterThan(0);
    for (const o of stored) {
      const blob = new TextDecoder("latin1").decode(new Uint8Array(await (await env.EMBER_FILES.get(o.key))!.arrayBuffer()));
      expect(blob).not.toContain(text);
    }
    // A member opens it with the org scope's private key: zero-access provenance, never "member".
    const inbox = await w.b.me.inbox(mailbox);
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({ subject, provenance: "zero-access" });
    expect(inbox[0]!.text).toContain(text);
    expect(inbox[0]!.attachments.map((x) => x.filename)).toEqual(["terms.pdf"]);
  });

  it("the inbox pages: 31 threads all reach the member (the component pages 30 at a time)", async () => {
    const w = await encryptedOrg();
    const mailbox = `paged-${crypto.randomUUID().slice(0, 6)}`;
    const domain = freshDomain();
    const address = `${mailbox}@${domain}`;
    await verifiedDomain(w.a.me, domain);
    await w.a.me.connectMailbox(mailbox, address);
    for (let i = 0; i < 31; i++) {
      const raw = [`From: Hank <hank${i}@globex.test>`, `To: ${address}`, `Subject: thread ${i}`, `Message-ID: <${crypto.randomUUID()}@globex.test>`, "Content-Type: text/plain; charset=utf-8", "", `body ${i}`, ""].join("\r\n");
      const bytes = new TextEncoder().encode(raw);
      const msg = { from: `hank${i}@globex.test`, to: address, headers: new Headers(), raw: new Response(bytes).body!, rawSize: bytes.length, setReject: () => {}, forward: async () => ({}), reply: async () => ({}) };
      await worker.email!(msg as never, env as never, createExecutionContext());
    }
    const inbox = await w.b.me.inbox(mailbox);
    expect(inbox.map((m) => m.subject).sort()).toEqual(Array.from({ length: 31 }, (_, i) => `thread ${i}`).sort());
  });

  it("a zero-access mailbox needs a domain the org proved it owns, the org scope's CURRENT key, and a name no other org holds", async () => {
    const w = await encryptedOrg();
    const domain = freshDomain();
    const code = async (p: Promise<unknown>) => {
      try {
        await p;
        return "ok";
      } catch (e) {
        return (e as { code?: string }).code ?? String(e);
      }
    };
    // No claim, a claim without its TXT record, a TXT record with another value: not verified, nothing connected.
    expect(await code(w.a.me.connectMailbox("sales", `sales@${domain}`))).toBe("DomainUnverified");
    const rec = await w.a.me.claimDomain(domain);
    expect(await code(w.a.me.verifyDomain(domain))).toBe("DomainUnverified");
    await fetch("https://dns.test/__txt", { method: "POST", body: JSON.stringify({ name: rec.name, value: "ember-mail-verify=not-the-token" }) });
    expect(await code(w.a.me.verifyDomain(domain))).toBe("DomainUnverified");
    // Bob is a member, not an admin: he claims nothing.
    expect(await code(w.b.me.claimDomain(freshDomain()))).toBe("NotOrgAdmin");
    await fetch("https://dns.test/__txt", { method: "POST", body: JSON.stringify(rec) });
    await w.a.me.verifyDomain(domain);
    // A key that is not the org scope's current one (made up, or of another epoch) is refused before anything is written.
    const org = w.a.me.org!;
    const k = org.state.scopes.get(w.shard)!;
    const bogus = new Uint8Array(32).fill(9);
    expect(await code(w.a.client.action(api.mail.connect, { orgId: w.orgId, name: "sales", address: `sales@${domain}`, epoch: k.epoch, wkm: "hpke-x25519", publicKey: bogus }))).toBe("KeyMismatch");
    expect(await code(w.a.client.action(api.mail.connect, { orgId: w.orgId, name: "sales", address: `sales@${domain}`, epoch: k.epoch + 1, wkm: "hpke-x25519", publicKey: k.epochs.get(k.epoch)!.publicKey }))).toBe("KeyMismatch");
    expect(await code(w.a.client.action(api.mail.connect, { orgId: w.orgId, name: "sales", address: `sales@${domain}`, epoch: k.epoch, wkm: "hpke-x25519-mlkem768", publicKey: k.epochs.get(k.epoch)!.publicKey }))).toBe("KeyMismatch");
    expect(await dump("global:main")).not.toContain(`sales@${domain}`);
    await w.a.me.connectMailbox("sales", `sales@${domain}`);
    // Another org: its admin cannot claim this domain, nor connect an address on it, nor take the mailbox name with an
    // address on a domain of its own (the email component's mailbox is never rewritten for it).
    const eve = await signUp("eve");
    const orgId2 = await organization(eve);
    const e = dev(eve);
    await e.me.onboard({ passphrase: PASSPHRASE });
    await e.me.createOrg(orgId2);
    await e.me.openOrg(orgId2, { creatorUserId: eve.id });
    expect(await code(e.me.claimDomain(domain))).toBe("DomainTaken");
    expect(await code(e.me.connectMailbox("sales2", `sales2@${domain}`))).toBe("DomainUnverified");
    const evil = freshDomain();
    await verifiedDomain(e.me, evil);
    expect(await code(e.me.connectMailbox("sales", `sales@${evil}`))).toBe("MailboxTaken");
    expect(await dump("global:main")).not.toContain(`sales@${evil}`);
    await e.me.connectMailbox("eve-desk", `desk@${evil}`);
  });

  it("mixed search and the .e2ee() toggle: notes in clear, then encrypted by policy, then the old ones migrated", async () => {
    const w = await encryptedOrg();
    const word = `kiwi${crypto.randomUUID().slice(0, 6)}`;
    // Notes in clear (the signed policy leaves module `notes` in clear): the server's FTS finds them.
    for (const t of [`${word} in clear one`, `${word} in clear two`]) await w.a.client.mutation(plain(api.notes.add), { folder: "inbox", text: t }, { shard: w.shard });
    expect(((await w.b.client.query(api.notes.search, { text: word, folder: "inbox" }, { shard: w.shard })) as unknown as Note[]).length).toBe(2);
    // ON: the admin signs a stronger policy; every client then seals new notes.
    await w.a.me.setPolicy(w.orgId, "all");
    await w.a.me.refreshOrg();
    await w.b.me.refreshOrg();
    const sealedId = (await w.b.client.mutation(plain(api.notes.add), { folder: "inbox", text: `${word} sealed by bob` }, { shard: w.shard }));
    // Members read the three; the server's index only ever had the two in clear (it never saw the sealed text).
    const all = (await w.a.client.query(api.notes.list, { folder: "inbox" }, { shard: w.shard })) as unknown as Note[];
    expect(all.map((n) => n.text).sort()).toEqual([`${word} in clear one`, `${word} in clear two`, `${word} sealed by bob`].sort());
    expect(all.map((n) => e2eeMeta(n)?.encrypted ?? false).sort()).toEqual([false, false, true]);
    expect(((await w.a.client.query(api.notes.search, { text: word, folder: "inbox" }, { shard: w.shard })) as unknown as Note[]).map((n) => n._id)).not.toContain(sealedId);
    expect(await dump(w.shard)).not.toContain("sealed by bob");

    // The old notes in clear move to encrypted: the client runner (`ember e2ee migrate --direction encrypt
    // --key-file`), sealing each into `scope-aes-gcm` with the admin's keys on the admin's machine. Its functions are
    // internal: the CLI reaches them through the admin runner (`POST /api/_ember/run`, the deploy's admin token) as
    // the signed-in operator; the transport carries envelopes, never a key.
    const run = async (fn: string, args: Record<string, unknown>) => {
      const res = await SELF.fetch(`${BASE}/api/_ember/run`, { method: "POST", headers: { authorization: "Bearer admin-secret", "content-type": "application/json" }, body: encodeJson({ fn, args, shard: w.shard, as: { subject: w.ana.id } }) });
      const body = decodeJson(await res.text()) as { ok: boolean; value?: unknown; error?: { code: string; message: string } };
      if (!body.ok) throw Object.assign(new Error(`${fn}: ${body.error?.code}: ${body.error?.message}`), body.error);
      return body.value;
    };
    const transport: E2eeMigrationTransport = { query: run, mutation: run, action: run };
    const st = await runClientMigration({
      transport,
      module: "e2eeMigrate",
      manifest: e2eeManifest,
      table: "notes",
      direction: "encrypt",
      shard: w.shard,
      keyring: w.a.me.e2ee.keyring,
      org: w.a.me.org!,
      refreshOrg: () => w.a.me.verifyOrg(w.orgId),
      // This install has no Key Transparency log: the signed `legacy_import` is not waited on by a witness.
      legacy: { signer: w.a.me.signer, kt: false },
    });
    expect(st).toMatchObject({ state: "done", changed: 2 });
    expect((await sql<{ n: number }>(w.shard, `SELECT count(*) AS n FROM "notes" WHERE "_e2ee" IS NULL`))[0]!.n).toBe(0);
    // Every note encrypted now: the server's index finds none of them; members still read them all, the migrated ones
    // marked as imported content (the server held them in clear: their author is not verified).
    expect(await w.a.client.query(api.notes.search, { text: word, folder: "inbox" }, { shard: w.shard })).toEqual([]);
    const after = (await w.b.client.query(api.notes.list, { folder: "inbox" }, { shard: w.shard })) as unknown as Note[];
    expect(after.map((n) => n.text).sort()).toEqual(all.map((n) => n.text).sort());
    expect(after.every((n) => e2eeMeta(n)?.encrypted === true)).toBe(true);
    expect(after.filter((n) => n._id !== sealedId).map((n) => e2eeMeta(n)?.provenance)).toEqual(["legacy-import", "legacy-import"]);
  });

  it("device pairing (QR + SAS over the shard's ephemeral channel): the new device gets the Master Key, nothing stored", async () => {
    const w = await encryptedOrg();
    const id = (await w.a.client.mutation(plain(api.docs.add), { title: "for the phone", body: "paired" }, { shard: w.shard }));
    const phone = dev(w.ana);
    const shard = w.shard;
    // Both sockets on the org shard (the channel lives there); nothing of the pairing is written to its SQLite.
    for (const c of [phone.client, w.a.client]) await c.query(api.e2ee.orgLinks, {}, { shard });
    const before = await inspect(shard);
    const n = phone.me.startPairing({ deviceName: "Ana's phone" });
    const e = await w.a.me.joinPairing(n.qr, { askIntervalMs: 50 });
    const [sasN, sasE] = await Promise.all([n.sas, e.sas]);
    expect(sasN).toEqual(sasE); // the user compares the 6 digits / emoji on both screens
    n.confirm(true);
    e.confirm(true);
    const [paired] = await Promise.all([n.result, e.result]);
    expect(paired.status).toBe("complete");
    const after = await inspect(shard);
    expect(after.rows.written).toBe(before.rows.written);
    const chain = await phone.me.userChain(w.ana.id);
    expect([...chain.state.devices.values()].map((d) => d.name).sort()).toEqual(["Ana's laptop", "Ana's phone"]);
    phone.me.adoptUmk(paired.umk, chain.state, paired.device);
    await phone.me.openOrg(w.orgId, { creatorUserId: w.ana.id });
    expect(((await phone.client.query(api.docs.get, { id }, { shard: w.shard })) as unknown as Doc).body).toBe("paired");
  });
});

/** The Worker under test as a `fetch` (file downloads go through it). */
const fetchSelf = (input: RequestInfo | URL, init?: RequestInit) => SELF.fetch(String(input instanceof Request ? input.url : input), init as never);
