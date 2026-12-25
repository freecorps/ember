/**
 * Encrypted bodies (`v.blob()` in an `.e2ee()` table, docs/design/blob-fields.md §10) on the real Worker, the org's Shard DO and
 * R2: an `EmberClient` with the plugin writes them, then the server lies: it edits its own SQLite and its own bucket, past every
 * check of the engine. Each lie is an error of the client, never a value, also for who opens the document with a grant.
 * What `ember export` reads of the shard goes to an empty one and opens there.
 */
import { env, SELF } from "cloudflare:test";
import { anyApi, EmberClient, type FunctionReference } from "@freecorps/ember-client";
import { e2eeClientManifest } from "@freecorps/ember-server";
import { bytesToBase64, decodeJson, encodeJson } from "@freecorps/ember-values";
import { describe, expect, it } from "vitest";
import { e2eeBlobs, openBody, type E2eeBody } from "../../src/blobs.ts";
import { e2eeClient } from "../../src/client-plugin.ts";
import { sha256 } from "../../src/crypto/index.ts";
import { envelopeContext, unwrapDek } from "../../src/envelope-crypto.ts";
import type { E2eeEnvelope } from "../../src/envelope.ts";
import { base64url, createGrant, type SignedGrant } from "../../src/grants.ts";
import { deriveScopeKeys } from "../../src/keys.ts";
import { verifyUserSigchain, type SignedLink } from "../../src/sigchain.ts";
import { kemPub, signer } from "../chains.ts";
import { schema } from "./worker.ts";
import { BASE, call, SelfWebSocket, sql, world, type Account, type World } from "./world.ts";

type Fields = { title: string; body?: unknown; maybe?: unknown };
type Page = { _id: string; title: string; body: E2eeBody; maybe: E2eeBody };
type Row = Record<string, any>;
const api = anyApi as unknown as { pages: { add: FunctionReference<"mutation", "public", Fields, string>; edit: FunctionReference<"mutation", "public", { id: string } & Fields, null>; get: FunctionReference<"query", "public", { id: string }, Page>; url: FunctionReference<"query", "public", { ref: unknown }, string> } };
const covered = { table: "pages", fields: ["title", "body", "maybe"], id: "id" };
const manifest = e2eeClientManifest(schema.manifest.tables, [{ name: "pages:add", e2ee: covered }, { name: "pages:edit", e2ee: covered }], { "pages:get": ["pages"] });

/** Everything that went over HTTP and the sockets, both ways. */
const wire: string[] = [];
const text = (b: ArrayBuffer | Uint8Array) => new TextDecoder("latin1").decode(b as Uint8Array);
class LoggedSocket extends SelfWebSocket {
  override send(data: string): void {
    wire.push(data);
    super.send(data);
  }
}
const selfFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  if (typeof init?.body === "string") wire.push(init.body);
  else if (init?.body) wire.push(text(init.body as Uint8Array));
  const r = await SELF.fetch(input as never, init as never);
  const b = await r.arrayBuffer();
  wire.push(text(b));
  return new Response(b, r);
}) as typeof fetch;

/** A signed-in member with their keys. */
async function member(w: World, who: Account) {
  const jwt = await who.jwt();
  const blobs = e2eeBlobs();
  const e2ee = e2eeClient({ manifest, blobs });
  const org = await w.verified(who);
  e2ee.keyring.addScope({ orgId: w.orgId, chainGen: 1, scope: `org:${w.orgId}`, epoch: 1 }, w.secret.slice(), "x25519");
  e2ee.unlock({ userId: who.id, org });
  const c = new EmberClient({ url: BASE, WebSocket: LoggedSocket, fetch: selfFetch, connectivity: null, defaultShard: w.shard, heartbeat: false, backoff: { initialMs: 5, maxMs: 20 }, auth: () => jwt, plugins: [e2ee.plugin] });
  const get = (id: string) => c.query(api.pages.get, { id });
  /** The reference alone goes to the server: the value has the key. */
  const read = async (b: E2eeBody) => openBody(await c.query(api.pages.url, { ref: { id: b.id, size: sizeOf(b) } }), b, { fetch: selfFetch });
  return { c, e2ee, org, get, read };
}
const sizeOf = (b: E2eeBody) => 68 + b.size + 16 * Math.max(1, Math.ceil(b.size / b.chunk));

const codeOf = async (p: Promise<unknown>): Promise<unknown> => p.then(() => "none", (e: { code?: string }) => e.code ?? String(e));
const HTML = "<p>the merger closes on Friday</p>";
const BIG = `${HTML}<p>nobody knows</p>`.repeat(900);
type Ref = { id: string; size: number };
type Stored = { _e2ee: Row; body?: unknown; maybe?: unknown };
/** The row as the shard has it: the envelope in its column, the references in `_json`. */
const stored = async (shard: string, id: string): Promise<Stored> => {
  const [r] = await sql<{ _e2ee: string; _json: string }>(shard, `SELECT "_e2ee", "_json" FROM "pages" WHERE "_id" = ?`, id);
  return { ...(decodeJson(r!._json) as object), _e2ee: decodeJson(r!._e2ee) as Row };
};
const set = (shard: string, id: string, { _e2ee, ...refs }: Stored) => sql(shard, `UPDATE "pages" SET "_e2ee" = ?, "_json" = ? WHERE "_id" = ?`, encodeJson(_e2ee), encodeJson(refs), id);
const objectOf = async (blob: string) => {
  const all = await env.EMBER_FILES.list({ prefix: "b/" });
  return all.objects.find((o) => o.key.includes(blob))?.key;
};
/** A page whose `body` is in R2 and whose `maybe` is in the shard, in place. */
async function onePage(w: World, m: Awaited<ReturnType<typeof member>>, title = "a", body = BIG, maybe = "small") {
  const id = await m.c.mutation(api.pages.add, { title, body, maybe });
  const doc = await m.get(id);
  await expect.poll(async () => (await sql<{ state: string }>(w.shard, `SELECT "state" FROM "_files" WHERE "id" = ?`, doc.body.id))[0]?.state, { timeout: 10_000 }).toBe("stored");
  return { id, doc, row: (await stored(w.shard, id)) as Stored & { body: Ref; maybe: Ref } };
}

describe("encrypted bodies on workerd", () => {
  it("written, read and edited by two members; no text and no key in SQLite, in R2 or on the wire", async () => {
    const w = await world();
    const [ana, bob] = [await member(w, w.anaA), await member(w, w.bobA)];
    const { id, doc } = await onePage(w, ana);
    const seen = await bob.get(id);
    expect([seen.title, await bob.read(seen.body), await bob.read(seen.maybe)]).toEqual(["a", BIG, "small"]);
    await bob.c.mutation(api.pages.edit, { id, title: "b", body: seen.body, maybe: "other" });
    // Ana's copy of `maybe` is the one that was replaced: refused, and taken with what the document has now.
    expect(await codeOf(ana.c.mutation(api.pages.edit, { id, title: "c", body: doc.body, maybe: doc.maybe }))).toBe("E2eeBodyConflict");
    const now = await ana.get(id);
    expect([now.title, now.body.id, await ana.read(now.maybe)]).toEqual(["b", doc.body.id, "other"]);
    await ana.c.mutation(api.pages.edit, { id, title: "c", body: now.body, maybe: now.maybe });
    expect((await bob.get(id)).title).toBe("c");

    const tables = (await sql<{ name: string }>(w.shard, `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf%' AND name NOT LIKE 'sqlite%'`)).map((x) => x.name);
    const db = await Promise.all(tables.map(async (x) => (await sql(w.shard, `SELECT * FROM "${x}"`)).flatMap((r) => Object.values(r).map((c) => (c instanceof ArrayBuffer ? text(c) : String(c)))).join("\n")));
    const r2 = await Promise.all((await env.EMBER_FILES.list()).objects.map(async (o) => o.key + text(await (await env.EMBER_FILES.get(o.key))!.arrayBuffer())));
    const all = [...wire, ...db, ...r2].join("\n");
    expect(all).toContain(doc.body.id);
    const key = (b: E2eeBody) => [text(b.key), bytesToBase64(b.key), base64url(b.key)];
    for (const secret of ["merger", "nobody knows", "small", ...[doc.body, doc.maybe, now.maybe].flatMap(key)]) expect(all.includes(secret), secret.slice(0, 12)).toBe(false);
    ana.c.close();
    bob.c.close();
  });

  it("the server changes its rows and its objects: an error each time, through a grant as well", async () => {
    const w = await world();
    const [ana, bob] = [await member(w, w.anaA), await member(w, w.bobA)];
    const [a, b] = [await onePage(w, ana), await onePage(w, ana, "b", `${BIG}!`, "other")];
    const plain = await ana.c.mutation(api.pages.add, { title: "no body" });
    // Ana shares the first page with Bob, who opens it with the grant alone.
    const item = { shard: w.shard, table: "pages", docId: a.id };
    const envelope = a.row._e2ee as unknown as E2eeEnvelope;
    const { scopeKey } = deriveScopeKeys(w.secret, "x25519", { orgId: w.orgId, chainGen: 1, scope: `org:${w.orgId}`, epoch: 1 });
    const dek = await unwrapDek(envelopeContext(item, envelope), envelope, { wkm: "scope-aes-gcm", scopeKey });
    const { grant } = await createGrant({ org: w.orgId, item, kc: envelope.kc, dek, to: { kind: "user", userId: w.bob.id, keyVersion: 1, userKey: kemPub(w.bob.userKey) }, grantor: { userId: w.ana.id, signer: signer(w.ana.device) }, now: Date.now(), verifiedOrg: ana.org });
    await call("mutation", "pages:share", { docId: a.id, grant }, w.shard, w.anaA);
    const links = (await call("query", "chain:userLinks", { userId: w.ana.id }, "global:main", w.bobA)) as { links: SignedLink[] };
    const grantor = verifyUserSigchain(links.links, { verificationMode: "tofu-alert", userId: w.ana.id }).state;
    const reader = e2eeClient({ manifest, blobs: e2eeBlobs() });
    reader.unlock({ userId: w.bob.id, org: bob.org });
    const byGrant = async () =>
      reader.openShared<Page>((await call("query", "pages:get", { id: a.id }, w.shard, w.bobA)) as Row, {
        item,
        grantor,
        key: { kind: "user", userId: w.bob.id, keyVersion: 1, kem: "x25519", secretKey: w.bob.userKey.secretKey },
        now: Date.now(),
        verifiedOrg: bob.org,
        fetch: async () => {
          const r = (await call("query", "pages:item", { shard: w.shard, docId: a.id, target: `user:${w.bob.id}` }, w.shard, w.bobA)) as { envelope: E2eeEnvelope; grants: SignedGrant[] };
          return { doc: item, envelope: r.envelope, grant: r.grants[0]! };
        },
      });
    const both = [["scope", () => bob.get(a.id)], ["grant", byGrant]] as const;
    const bodies = async (d: Page) => [await bob.read(d.body), await bob.read(d.maybe)];
    for (const [, open] of both) expect(await bodies(await open())).toEqual([BIG, "small"]);

    // What the document says is wrong: it does not open.
    const { body, maybe, _e2ee } = a.row;
    const refused: Record<string, Stored> = {
      "a reference removed": { _e2ee, maybe },
      "null in its place": { ...a.row, body: null },
      "text in its place": { ...a.row, body: "forged" },
      "two fields of different sizes swapped": { _e2ee, body: maybe, maybe: body },
      "a body of another size": { ...a.row, body: b.row.body },
      "a size that is not the body's": { ...a.row, body: { ...body, size: 9 } },
      "another document's envelope": { ...a.row, _e2ee: b.row._e2ee },
      "another document's row": b.row,
    };
    for (const [name, row] of Object.entries(refused)) {
      await set(w.shard, a.id, row);
      for (const [how, open] of both) expect(await codeOf(open()), `${name} (${how})`).toMatch(/^E2ee(InvalidEnvelope|DecryptFailed|KeyMissing)$/);
    }
    // A reference, or text, where the envelope has no body.
    const bare = await stored(w.shard, plain);
    for (const x of [body, "forged"]) {
      await set(w.shard, plain, { ...bare, body: x });
      expect(await codeOf(bob.get(plain))).toBe("E2eeInvalidEnvelope");
    }
    // The names are the server's own: a lie there does not hide the body, and an edit that would keep it is not sent.
    for (const bodies of [{ ..._e2ee.bodies, body: _e2ee.bodies.maybe }, { body: _e2ee.bodies.maybe, maybe: _e2ee.bodies.body }]) {
      await set(w.shard, a.id, { ...a.row, _e2ee: { ..._e2ee, bodies } });
      for (const [, open] of both) {
        const d = await open();
        expect([await bob.read(d.body), d.body.resend]).toEqual([BIG, true]);
        if (open !== byGrant) expect(await codeOf(bob.c.mutation(api.pages.edit, { id: a.id, title: "x", body: d.body, maybe: d.maybe }))).toBe("E2eeInvalidInput");
      }
    }

    // What the row points at is another body, of the same size: the document opens, the body does not.
    const twin = await onePage(w, ana, "c", BIG.replace("Friday", "Monday"), "SMALL");
    await set(w.shard, a.id, { ...twin.row, _e2ee });
    for (const [, open] of both) {
      const d = await open();
      expect(d.body.id).toBe(twin.doc.body.id);
      expect([await codeOf(bob.read(d.body)), await codeOf(bob.read(d.maybe))]).toEqual(["E2eeDecryptFailed", "E2eeDecryptFailed"]);
    }
    await set(w.shard, a.id, a.row);

    // The bytes themselves, in R2 and in the shard.
    const [at, other] = [(await objectOf(a.doc.body.id))!, (await objectOf(twin.doc.body.id))!];
    const good = new Uint8Array(await (await env.EMBER_FILES.get(at))!.arrayBuffer());
    const flipped = good.slice();
    flipped[good.length - 1]! ^= 1;
    for (const bytes of [good.slice(0, -1), good.slice(0, 68), new Uint8Array(0), flipped, new Uint8Array(await (await env.EMBER_FILES.get(other))!.arrayBuffer()), new TextEncoder().encode(BIG)]) {
      await env.EMBER_FILES.put(at, bytes);
      for (const [, open] of both) expect(await codeOf(bob.read((await open()).body))).toMatch(/^E2ee(DecryptFailed|InvalidInput)$/);
    }
    await env.EMBER_FILES.put(at, good);
    await sql(w.shard, `UPDATE "_ember_blobs_kept" SET "bytes" = (SELECT "bytes" FROM "_ember_blobs_kept" WHERE "id" = ?) WHERE "id" = ?`, twin.doc.maybe.id, a.doc.maybe.id);
    for (const [, open] of both) {
      const d = await open();
      expect([await bob.read(d.body), await codeOf(bob.read(d.maybe))]).toEqual([BIG, "E2eeDecryptFailed"]);
    }
    for (const m of [ana, bob]) m.c.close();
  });

  it("what `ember export` reads of the shard, imported into an empty one: the documents open as before", async () => {
    const w = await world();
    const ana = await member(w, w.anaA);
    const { id, row: was } = await onePage(w, ana);
    const to = `org:empty-${crypto.randomUUID()}`;
    const admin = async (method: string, path: string, body?: unknown) => {
      const r = await SELF.fetch(`${BASE}/api/_ember/import/${path}`, { method, headers: { authorization: "Bearer admin-secret" }, ...(body === undefined ? {} : { body: body instanceof Uint8Array ? body : encodeJson(body) }) });
      expect(r.status, path).toBe(200);
      return r.headers.get("content-type")?.includes("json") ? (decodeJson(await r.text()) as Row).value : new Uint8Array(await r.arrayBuffer());
    };
    const at = (shard: string, more: Record<string, string | number> = {}) => new URLSearchParams({ shard, blobs: "1", ...more } as Record<string, string>);
    const page = async (table: string) => (await admin("GET", `export?${at(w.shard, { table, after: 0, limit: 100 })}`)).docs as Row[];
    const [docs, rows] = [await page("pages"), await page("_blobs")];
    await admin("POST", "begin", { shard: to, tables: ["pages"], blobs: true });
    const { need } = await admin("POST", "bodies", { shard: to, rows });
    const sent = [];
    for (const r of rows.filter((x) => need.includes(x.id))) {
      const bytes = await admin("GET", `body?${at(w.shard, { id: r.id })}`);
      const digest = [...sha256(bytes)].map((x) => x.toString(16).padStart(2, "0")).join("");
      sent.push({ ...r, key: (await admin("PUT", `body?${at(to, { id: r.id, sha256: digest })}`, bytes)).key });
    }
    expect(await admin("POST", "bodies", { shard: to, rows: sent })).toEqual({ written: 1, need: [] });
    // One whose names are not those of its references is refused, by id; nothing else is.
    const wrong = { ...docs[0]!, _id: docs[0]!._id.replace(/.$/, (x: string) => (x === "0" ? "1" : "0")), _e2ee: { ...docs[0]!._e2ee, bodies: { body: docs[0]!._e2ee.bodies.body } } };
    const batch = await admin("POST", "batch", { shard: to, table: "pages", docs: [...docs, wrong] });
    expect([batch.written, batch.invalid.map((x: Row) => x.id)]).toEqual([1, [wrong._id]]);
    expect((await admin("POST", "finish", { shard: to })).missingFiles).toBeUndefined();
    expect(await stored(to, id)).toEqual(was);
    // (In an empty environment the shard has the name it had. Here the name is the other one's, so the client is told the first.)
    const row = (await call("query", "pages:get", { id }, to, w.anaA)) as Row;
    const [doc] = (await ana.e2ee.decode([row], { kind: "query", fn: "pages:get", shard: w.shard })) as Page[];
    const read = async (b: E2eeBody) => openBody((await call("query", "pages:url", { ref: { id: b.id, size: sizeOf(b) } }, to, w.anaA)) as string, b, { fetch: selfFetch });
    expect([doc!.title, await read(doc!.body), await read(doc!.maybe)]).toEqual(["a", BIG, "small"]);
    expect(await codeOf(ana.e2ee.decode([row], { kind: "query", fn: "pages:get", shard: to }))).not.toBe("none");
    ana.c.close();
  });
});
