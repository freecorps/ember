import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CfClient, CloudflareApiError } from "../src/deploy/cf.ts";
import { EMBER_AUTH_JWKS_BUDGET, embeddedJwks, embeddedJwksNote } from "../src/auth-jwks.ts";
import { generations, keysStatus, keysStatusExitCode, planRotation, PRUNE_LOSS, rotateKeys, type RotateKind } from "../src/keys.ts";
import { emberCommand, type CommandTarget } from "../src/ember-command.ts";
import { main } from "../src/main.ts";
import { cleanup, sampleProject } from "./helpers.ts";

describe("key rotation by secret generation", () => {
  it("plans the next generation and drops the ones older than the current", () => {
    expect(planRotation(["EMBER_ADMIN_TOKEN"], "EMBER_STORAGE_SECRET")).toEqual({ next: "EMBER_STORAGE_SECRET_R0", remove: [] });
    expect(planRotation(["EMBER_STORAGE_SECRET"], "EMBER_STORAGE_SECRET")).toEqual({ next: "EMBER_STORAGE_SECRET_R1", remove: [] });
    expect(planRotation(["EMBER_STORAGE_SECRET", "EMBER_STORAGE_SECRET_R1"], "EMBER_STORAGE_SECRET")).toEqual({ next: "EMBER_STORAGE_SECRET_R2", remove: ["EMBER_STORAGE_SECRET"] });
    expect(planRotation(["EMBER_AUTH_SECRET", "EMBER_AUTH_SECRET_R1", "EMBER_AUTH_SECRET_R2"], "EMBER_AUTH_SECRET", true)).toEqual({ next: "EMBER_AUTH_SECRET_R3", remove: ["EMBER_AUTH_SECRET_R1"] });
    expect(generations(["EMBER_AUTH_SECRET_R10", "EMBER_AUTH_SECRET_R9", "EMBER_AUTH_SECRETX"], "EMBER_AUTH_SECRET").map((g) => g.gen)).toEqual([9, 10]);
  });

  it("rotates files + auth secret, then mints and publishes a JWT key", async () => {
    const calls: string[] = [];
    let names = ["EMBER_ADMIN_TOKEN", "EMBER_AUTH_SECRET", "EMBER_AUTH_JWKS", "EMBER_STORAGE_SECRET", "EMBER_STORAGE_SECRET_R1"];
    const client = {
      call: async (method: string, path: string, body?: any) => {
        calls.push(`${method} ${path}${body?.name ? ` ${body.name}` : ""}`);
        if (method === "GET") return names.map((name) => ({ name, type: "secret_text" }));
        if (method === "PUT") names = [...new Set([...names, body.name])];
        if (method === "DELETE") names = names.filter((n) => !path.endsWith(`/${n}`));
        return null;
      },
    } as any;
    const fetchImpl = (async (u: URL | string, init?: RequestInit) => {
      const p = new URL(String(u)).pathname;
      // The runtime confirms the generation its key material is wrapped under (#217): the newest bound one.
      const wrappedUnder = Math.max(0, ...generations(names, "EMBER_AUTH_SECRET").map((g) => g.gen));
      if (p === "/api/_ember/keys/rotate-once") {
        const { rotationId } = JSON.parse(String(init?.body)) as { rotationId: string };
        return Response.json({ ok: true, kids: ["old", "new"], keys: [{ kid: "old" }, { kid: "new" }], wrappedUnder, rotationId }, { status: init?.method === "POST" ? 200 : 405 });
      }
      if (p === "/api/_ember/auth/status") return Response.json({ ok: true, grantKey: "absent", wrappedUnder });
      if (p === "/api/auth/jwks") return Response.json({ keys: [{ kid: "old" }, { kid: "new" }] });
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    await expect(rotateKeys({ client, worker: "w", url: "https://w.example", adminToken: "a", kinds: ["auth-secret"], fetch: fetchImpl, sleep: async () => {} })).rejects.toThrow(/--yes/);
    const r = await rotateKeys({ client, worker: "w", url: "https://w.example", adminToken: "a", kinds: ["files", "auth-secret"], yes: true, fetch: fetchImpl, log: () => {}, sleep: async () => {} });
    expect(r.files).toEqual({ added: "EMBER_STORAGE_SECRET_R2", removed: ["EMBER_STORAGE_SECRET"] });
    expect(r.authSecret).toEqual({ added: "EMBER_AUTH_SECRET_R1", removed: [] });
    expect(r.jwt).toEqual({ kids: ["old", "new"], jwksSecret: true, wrappedUnder: 1 });
    expect(calls).toContain("PUT /workers/scripts/w/secrets EMBER_AUTH_JWKS");
    expect(calls).toContain("DELETE /workers/scripts/w/secrets/EMBER_STORAGE_SECRET");
    expect(names.sort()).toEqual(["EMBER_ADMIN_TOKEN", "EMBER_AUTH_JWKS", "EMBER_AUTH_SECRET", "EMBER_AUTH_SECRET_R1", "EMBER_STORAGE_SECRET_R1", "EMBER_STORAGE_SECRET_R2"]);
  });

  it("EMBER_AUTH_JWKS is the Auth DO's set from the rotation's answer, never the public /api/auth/jwks (a cached copy)", async () => {
    const puts: Record<string, string> = {};
    const client = {
      call: async (method: string, _path: string, body?: any) => {
        if (method === "PUT") puts[body.name] = body.text;
        return method === "GET" ? [{ name: "EMBER_AUTH_JWKS", type: "secret_text" }] : null;
      },
    } as any;
    const reads: string[] = [];
    const fetchImpl = (async (u: URL | string) => {
      const p = new URL(String(u)).pathname;
      reads.push(p);
      if (p === "/api/_ember/auth/status") return Response.json({ ok: true, grantKey: "absent", wrappedUnder: 0 });
      if (p === "/api/_ember/keys/rotate-once") return Response.json({ ok: true, kids: ["old", "new"], keys: [{ kid: "old" }, { kid: "new" }] });
      // The serving isolate's cache, still the set embedded at deploy.
      if (p === "/api/auth/jwks") return Response.json({ keys: [{ kid: "old" }] });
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    const r = await rotateKeys({ client, worker: "w", url: "https://w.example", adminToken: "a", kinds: ["jwt"], fetch: fetchImpl, log: () => {}, sleep: async () => {} });
    expect(r.jwt).toEqual({ kids: ["old", "new"], jwksSecret: true });
    expect(JSON.parse(puts.EMBER_AUTH_JWKS!)).toEqual({ keys: [{ kid: "old" }, { kid: "new" }] });
    expect(reads).not.toContain("/api/auth/jwks");
  });

  /** A real-sized Ed25519 key as Better Auth publishes it (≈ 134 bytes: a 43-character `x`, a 32-character kid). */
  const edKey = (i: number) => ({ alg: "EdDSA", crv: "Ed25519", kty: "OKP", x: `${String(i).padStart(6, "0")}${"x".repeat(37)}`, kid: `${String(i).padStart(6, "0")}${"k".repeat(26)}` });
  const rotateAnswering = async (answer: Record<string, unknown>) => {
    const puts: Record<string, string> = {};
    const client = {
      call: async (method: string, _path: string, body?: any) => {
        if (method === "PUT") puts[body.name] = body.text;
        return method === "GET" ? [{ name: "EMBER_AUTH_JWKS", type: "secret_text" }] : null;
      },
    } as any;
    const fetchImpl = (async (u: URL | string) => {
      const p = new URL(String(u)).pathname;
      if (p === "/api/_ember/auth/status") return Response.json({ ok: true, grantKey: "absent", wrappedUnder: 0 });
      if (p === "/api/_ember/keys/rotate-once") return Response.json({ ok: true, ...answer });
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    const lines: string[] = [];
    const r = await rotateKeys({ client, worker: "w", url: "https://w.example", adminToken: "a", kinds: ["jwt"], fetch: fetchImpl, log: (l) => lines.push(l), sleep: async () => {} });
    return { r, puts, lines };
  };

  it("EMBER_AUTH_JWKS holds the newest keys that fit under 5 KB (#298), newest first, with a warning for the rest", async () => {
    // 150 keys newest first, as an Auth DO with #298 answers them (`order: "newest-first"`).
    const keys = Array.from({ length: 150 }, (_, i) => edKey(i));
    expect(Buffer.byteLength(JSON.stringify(keys[0]))).toBe(134);
    const { r, puts, lines } = await rotateAnswering({ kids: keys.map((k) => k.kid), keys, order: "newest-first" });
    expect(r.jwt?.jwksSecret).toBe(true);
    expect(r.jwt?.kids).toHaveLength(150);
    const text = puts.EMBER_AUTH_JWKS!;
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(EMBER_AUTH_JWKS_BUDGET);
    expect(EMBER_AUTH_JWKS_BUDGET).toBeLessThan(5_000);
    const written = (JSON.parse(text) as { keys: Array<{ kid: string }> }).keys;
    // As many as fit, and one more would not.
    expect(written).toEqual(keys.slice(0, written.length));
    expect(written.length).toBe(35);
    expect(Buffer.byteLength(JSON.stringify({ keys: keys.slice(0, written.length + 1) }))).toBeGreaterThan(EMBER_AUTH_JWKS_BUDGET);
    expect(lines.join("\n")).toMatch(/EMBER_AUTH_JWKS refreshed from the Auth DO \(35 keys\)/);
    expect(lines.join("\n")).toMatch(/warning: EMBER_AUTH_JWKS holds the 35 newest of 150 keys \(Cloudflare caps a secret at 5 KB\); the Worker verifies a token signed with another key through the Auth DO/);
  });

  it("an answer without `order` keeps its first and its last key whatever its order, then the others from the end (#298)", async () => {
    // Where the signing key is in a set that does not say its order: the first row (table order after #298 moved it
    // there: Better Auth's own /jwks, a rollback to an older runtime), the first key (a newer Auth DO behind an older
    // runtime, which drops `order`: newest first), or the last row (an older Auth DO, table order: oldest first; a newer
    // Worker in front of it adds no mark, which only the Auth DO that ordered the set gives).
    const keys = Array.from({ length: 80 }, (_, i) => edKey(i));
    const signing = edKey(999);
    const origins = {
      "Better Auth's own /jwks after #298 (table order, signing key moved first)": [signing, ...keys],
      "a rollback to an older runtime after #298 ran (table order)": [signing, ...keys],
      "a newer Auth DO behind an older runtime (newest first, the mark dropped)": [signing, ...[...keys].reverse()],
      "an older Auth DO, whatever Worker is in front (table order, oldest first)": [...keys, signing],
    };
    for (const [origin, set] of Object.entries(origins)) {
      const { puts, lines } = await rotateAnswering({ kids: set.map((k) => k.kid), keys: set });
      const written = (JSON.parse(puts.EMBER_AUTH_JWKS!) as { keys: Array<{ kid: string }> }).keys;
      expect(written.map((k) => k.kid), origin).toContain(signing.kid);
      expect(written[0], origin).toEqual(set[0]);
      expect(written.at(-1), origin).toEqual(set.at(-1));
      // The first, then the last 34: in the set's own order.
      expect(written, origin).toEqual([set[0], ...set.slice(set.length - 34)]);
      expect(lines.join("\n"), origin).toMatch(/warning: EMBER_AUTH_JWKS holds 35 of 81 keys \(the set came without its order: its first and last, then from the end\)/);
    }
  });

  it("a set that fits is written whole, newest first, with no warning", async () => {
    const keys = Array.from({ length: 3 }, (_, i) => edKey(i));
    const { puts, lines } = await rotateAnswering({ kids: keys.map((k) => k.kid), keys, order: "newest-first" });
    expect(JSON.parse(puts.EMBER_AUTH_JWKS!)).toEqual({ keys });
    expect(lines.join("\n")).not.toMatch(/EMBER_AUTH_JWKS holds/);
  });

  it("embeddedJwks: the budget is in UTF-8 bytes, not string length; nothing fits → nothing written, and the note says so", () => {
    const keys = [edKey(1), edKey(2)];
    expect(embeddedJwks({ keys, order: "newest-first" }, 100)).toEqual({ text: null, kept: 0, total: 2, ordered: true });
    const one = JSON.stringify({ keys: [keys[0]] });
    expect(embeddedJwks({ keys, order: "newest-first" }, Buffer.byteLength(one))).toEqual({ text: one, kept: 1, total: 2, ordered: true });
    // `{"keys":[{"kid":"éééééééééé"}]}`: 31 characters, 41 bytes.
    const wide = { keys: [{ kid: "é".repeat(10) }] };
    expect(JSON.stringify(wide).length).toBe(31);
    expect(embeddedJwks(wide, 35).kept).toBe(0);
    expect(embeddedJwks(wide, 40).kept).toBe(0);
    expect(embeddedJwks(wide, 41)).toEqual({ text: JSON.stringify(wide), kept: 1, total: 1, ordered: false });
    // The note matches what is written: nothing, the newest, or the first and last then from the end.
    expect(embeddedJwksNote(embeddedJwks({ keys, order: "newest-first" }, 100))).toBe(
      "no key fits in EMBER_AUTH_JWKS (Cloudflare caps a secret at 5 KB): it was not written; the Worker verifies through the Auth DO",
    );
    expect(embeddedJwksNote(embeddedJwks({ keys, order: "newest-first" }, Buffer.byteLength(one)))).toBe(
      "EMBER_AUTH_JWKS holds the 1 newest of 2 keys (Cloudflare caps a secret at 5 KB); the Worker verifies a token signed with another key through the Auth DO",
    );
    expect(embeddedJwksNote(embeddedJwks({ keys }))).toBeNull();
  });

  it("no key of the answer fits: EMBER_AUTH_JWKS is not written, and the warning says so (never that it was refreshed)", async () => {
    const huge = { kid: "huge", kty: "OKP", x: "x".repeat(6_000) };
    const { r, puts, lines } = await rotateAnswering({ kids: ["huge"], keys: [huge], order: "newest-first" });
    expect(puts.EMBER_AUTH_JWKS).toBeUndefined();
    expect(r.jwt?.jwksSecret).toBe(false);
    expect(lines.join("\n")).not.toMatch(/refreshed/);
    expect(lines.join("\n")).toMatch(/warning: no key fits in EMBER_AUTH_JWKS \(Cloudflare caps a secret at 5 KB\): it was not written/);
  });

  it("an older runtime's answer carries no keys: EMBER_AUTH_JWKS is left as it is, with a warning, and the public /jwks is not read", async () => {
    const calls: string[] = [];
    const client = {
      call: async (method: string, path: string, body?: any) => {
        calls.push(`${method} ${path}${body?.name ? ` ${body.name}` : ""}`);
        return method === "GET" ? [{ name: "EMBER_AUTH_JWKS", type: "secret_text" }] : null;
      },
    } as any;
    const reads: string[] = [];
    const fetchImpl = (async (u: URL | string) => {
      const p = new URL(String(u)).pathname;
      reads.push(p);
      if (p === "/api/_ember/keys/rotate") return Response.json({ ok: true, kids: ["old", "new"] });
      if (p === "/api/auth/jwks") return Response.json({ keys: [{ kid: "old" }] });
      return Response.json({ ok: false, error: { code: "not_found", message: "not found" } }, { status: 404 });
    }) as typeof fetch;
    const lines: string[] = [];
    const r = await rotateKeys({ client, worker: "w", url: "https://w.example", adminToken: "a", kinds: ["jwt"], fetch: fetchImpl, log: (l) => lines.push(l), sleep: async () => {} });
    expect(r.jwt).toEqual({ kids: ["old", "new"], jwksSecret: false });
    expect(calls).not.toContain("PUT /workers/scripts/w/secrets EMBER_AUTH_JWKS");
    expect(lines.join("\n")).toMatch(/carries no keys .*EMBER_AUTH_JWKS not refreshed/);
    expect(reads).not.toContain("/api/auth/jwks");
  });

  /**
   * A fake deployment for `--auth-secret` (#217, D-b12): the Cloudflare secrets, and an Auth DO whose readable key
   * material is wrapped under the newest generation bound to the version that answers. `stale`: that many status reads
   * still answer the previous generation (a rollout in progress). `confirms: false`: a runtime whose rotation does not
   * answer `wrappedUnder`. `statusEndpoint`: an older runtime (`missing`) or auth package (`unsupported`).
   * `grantKey: "unreadable"`: from the start, or (`"after-rotation"`) from the rotation on. `racer`: another run's
   * generation, written between this run's listing and its write. The new runtime serves `keys/rotate-once`; its Auth
   * DO applies a rotation id once, one call at a time. An older runtime (`older`: every call; `olderCalls`: those
   * rotation calls, counted from 0, as in a rollout or a rollback) has no `keys/rotate-once` (404 `not_found`, nothing
   * minted), and its `keys/rotate` ignores the id, mints at every call and answers no keys. The public `/api/auth/jwks`
   * is the serving isolate's cache, which keeps the set embedded at deploy.
   *
   * `prune` (default true): the run passes `--prune-old-generations`, so the tests of the confirmation that gates a
   * deletion see one; `prune: false` is the default rotation, which deletes nothing (#299).
   */
  function deployment(o: {
    names: string[];
    prune?: boolean;
    /** The Cloudflare API refuses every secret write (the Worker at its cap on variables and secrets). */
    putFails?: "cap" | "network" | "gateway";
    /** The Cloudflare API refuses deleting this secret (a prune that fails half way). */
    deleteFails?: string;
    /** The status of that refusal (default 500). */
    deleteStatus?: number;
    stale?: number;
    confirms?: boolean;
    statusEndpoint?: "missing" | "unsupported" | "unauthorized";
    grantKey?: "unreadable" | "after-rotation";
    racer?: string;
    /**
     * What the new runtime answers each rotation call, in order (then "ok"): "500"/"lost" fail before the Auth DO is
     * reached; "commit-500"/"lost-committed" after it applied the call; "lost-in-flight" drops the connection while
     * the Auth DO is still applying it; "400" refuses it.
     */
    answers?: Array<"commit-500" | "500" | "lost-committed" | "lost" | "lost-in-flight" | "400">;
    older?: boolean;
    olderCalls?: (n: number) => boolean;
    /** auth/status after the rotation: refused for good (`forbidden`) or never answering (`network`). */
    statusFails?: "forbidden" | "network";
    /** N Auth shards (#217 c6a): the status answers with each shard's lines (shards 0 and 1). */
    sharded?: boolean;
    /**
     * #217 c6c, at N Auth shards: `missing`, shards that never answer auth/status (from the start, or only `after` the
     * rotation); `lagging`, a shard whose key material stays a generation behind; `inconsistent`, a status that names
     * a missing shard yet answers the newest generation at the top (never trusted); `noFeature`, a runtime without
     * `keys/rotate-shards`; `clearsAfter`, the missing shards answer again after that many reads past the rotation (S6
     * on #419); `noLines`, `GET keys/rotate-emergency` answers without each shard's line (an auth package before c6c).
     */
    shards?: { missing?: number[]; after?: boolean; lagging?: number; inconsistent?: boolean; noFeature?: boolean; clearsAfter?: number; noLines?: boolean };
    /** What the Auth DO says is encrypted under older generations (#299; default: nothing); null: an older auth package. */
    encrypted?: Record<string, unknown> | null;
    /** The same once the rotation is through, read by read, the last one from then on. */
    encryptedAfter?: Array<Record<string, unknown> | null>;
    /** auth/status never answers (a network failure from the first read). */
    statusDown?: boolean;
    /**
     * C-1 on #419, at N Auth shards: the rotation answers each shard's line (as the runtime does at level 38), and the
     * status the serving isolate's static set: `k0` until EMBER_AUTH_JWKS is written, then the written set after `lag`
     * reads; `source: "settings"`, the app's own `jwks` (never the secret's).
     */
    serve?: { lag?: number; source?: "settings"; strays?: number[] };
  }) {
    let names = [...o.names, "EMBER_AUTH_JWKS"];
    const log: string[] = [];
    const puts: Record<string, string> = {};
    let stale = o.stale ?? 0;
    let lists = 0;
    let rotated = false;
    let calls = 0;
    const minted: string[] = [];
    const ids: unknown[] = [];
    const answers = [...(o.answers ?? [])];
    let postReads = 0;
    let servedKids = ["k0"];
    let serveLag = o.serve?.lag ?? 0;
    let afterWrite = 0;
    const served = () => {
      if (!o.serve) return {};
      // `strays`: reads after the write (0-based) answered by an isolate of a version that set `jwks` in code (D-1).
      if (puts.EMBER_AUTH_JWKS && o.serve.strays?.includes(afterWrite++)) return { staticJwks: fp(["code"]), staticSource: "settings" };
      if (o.serve.source !== "settings" && puts.EMBER_AUTH_JWKS && serveLag-- <= 0) servedKids = (JSON.parse(puts.EMBER_AUTH_JWKS) as { keys: Array<{ kid: string }> }).keys.map((k) => k.kid);
      return { staticJwks: fp(servedKids), staticSource: o.serve.source ?? "env" };
    };
    const client = {
      call: async (method: string, path: string, body?: any) => {
        if (method === "GET") {
          // The racer writes its generation after this run's first listing.
          if (o.racer && ++lists === 2) names = [...names, o.racer];
          return names.map((name) => ({ name, type: "secret_text" }));
        }
        log.push(`${method} ${body?.name ?? path.split("/").pop()}`);
        if (method === "PUT" && o.putFails === "network") throw new TypeError("fetch failed");
        if (method === "PUT" && o.putFails === "gateway") throw new CloudflareApiError("PUT /workers/scripts/w/secrets", 504, []);
        if (method === "DELETE" && o.deleteFails && path.endsWith(`/${o.deleteFails}`)) throw new CloudflareApiError(`DELETE /workers/scripts/w/secrets/${o.deleteFails}`, o.deleteStatus ?? 500, []);
        if (method === "PUT" && o.putFails) throw new CloudflareApiError("PUT /workers/scripts/w/secrets", 400, [{ code: 10053, message: "too many environment variables and secrets" }]);
        if (method === "PUT") {
          names = [...new Set([...names, body.name])];
          puts[body.name] = body.text;
        }
        if (method === "DELETE") names = names.filter((n) => !path.endsWith(`/${n}`));
        return null;
      },
    } as any;
    const newest = () => Math.max(0, ...generations(names, "EMBER_AUTH_SECRET").map((g) => g.gen));
    const grantKey = () => (o.grantKey === "unreadable" || (o.grantKey === "after-rotation" && rotated) ? "unreadable" : "ok");
    // The Auth DO: one rotation at a time; an id applied once, replayed after.
    const applied = new Set<string>();
    let queue: Promise<unknown> = Promise.resolve();
    const authDo = (id: string | undefined, older: boolean, slow = false) => {
      const run = queue.then(async () => {
        if (slow) await new Promise((r) => setTimeout(r, 20));
        const replayed = id !== undefined && applied.has(id);
        if (!replayed) {
          rotated = true;
          minted.push(`k${minted.length + 1}`);
          if (id !== undefined) applied.add(id);
        }
        const kids = ["k0", ...minted];
        return {
          kids,
          ...(older ? {} : { keys: kids.map((kid) => ({ kid })) }),
          ...(o.confirms === false ? {} : { wrappedUnder: newest() }),
          ...(replayed ? { replayed: true } : {}),
          ...(id === undefined ? {} : { rotationId: id }),
          ...(o.serve ? { shards: [{ shard: 0, wrappedUnder: newest(), kids: [...kids].reverse(), order: "newest-first" }, { shard: 1, wrappedUnder: newest(), kids: [], order: "newest-first" }] } : {}),
        };
      });
      queue = run.catch(() => undefined);
      return run;
    };
    const fetchImpl = (async (u: URL | string, init?: RequestInit) => {
      const p = new URL(String(u)).pathname;
      if ((p === "/api/_ember/keys/rotate-once" || p === "/api/_ember/keys/rotate") && init?.method === "POST") {
        const older = o.older === true || (o.olderCalls?.(calls) ?? false);
        calls++;
        const sent = (JSON.parse(String(init.body ?? "{}")) as { rotationId?: unknown }).rotationId;
        ids.push(sent);
        if (p === "/api/_ember/keys/rotate-once" && older) {
          log.push("rotate → 404 (older runtime)");
          return Response.json({ ok: false, error: { code: "not_found", message: "not found" } }, { status: 404 });
        }
        // `keys/rotate`: the route the dashboard and older CLIs use; an older runtime's ignores the id.
        log.push(p === "/api/_ember/keys/rotate" ? "rotate (keys/rotate)" : "rotate");
        const id = typeof sent === "string" && !older ? sent : undefined;
        const a = answers.shift() ?? "ok";
        if (a === "lost") throw new TypeError("fetch failed: socket hang up");
        if (a === "500") return Response.json({ ok: false, error: { code: "internal", message: "Durable Object reset because its code was updated" } }, { status: 500 });
        if (a === "400") return Response.json({ ok: false, error: { code: "bad_request", message: "rotationId must be 16 to 128 characters of [A-Za-z0-9_-]" } }, { status: 400 });
        if (a === "lost-in-flight") {
          void authDo(id, older, true);
          throw new TypeError("fetch failed: socket hang up");
        }
        const answer = await authDo(id, older);
        if (a === "lost-committed") throw new TypeError("fetch failed: socket hang up");
        if (a === "commit-500") return Response.json({ ok: false, error: { code: "internal", message: "Durable Object reset because its code was updated" } }, { status: 500 });
        return Response.json({ ok: true, ...answer });
      }
      if (p === "/api/auth/jwks") {
        log.push("GET /api/auth/jwks");
        return Response.json({ keys: [{ kid: "k0" }] });
      }
      if (p === "/api/_ember/keys/rotate-emergency" && (init?.method ?? "GET") === "GET") {
        log.push("keys read");
        const kids = ["k0", ...minted];
        return Response.json({ ok: true, keys: kids.map((kid) => ({ kid })), ...(o.shards?.noLines ? {} : { shards: [0, 1].map((shard) => ({ shard, kids: [] })) }) });
      }
      if (p === "/api/_ember/auth/status") {
        if (o.statusDown) {
          log.push("status ✗ network");
          throw new TypeError("fetch failed: getaddrinfo ENOTFOUND w.example");
        }
        if (o.statusEndpoint === "missing") return Response.json({ ok: false, error: { code: "not_found", message: "not found" } }, { status: 404 });
        if (o.statusEndpoint === "unauthorized") return Response.json({ ok: false, error: { code: "unauthorized", message: "bad admin token" } }, { status: 401 });
        if (o.statusEndpoint === "unsupported") return Response.json({ ok: false, error: { code: "auth_status_unsupported", message: "update it" } }, { status: 501 });
        if (rotated && o.statusFails) {
          log.push(`status ✗ ${o.statusFails}`);
          if (o.statusFails === "network") throw new TypeError("fetch failed: getaddrinfo ENOTFOUND w.example");
          return Response.json({ ok: false, error: { code: "forbidden", message: "bad admin token" } }, { status: 403 });
        }
        const wrappedUnder = stale > 0 && rotated ? (stale--, newest() - 1) : newest();
        log.push(`status → ${wrappedUnder}${grantKey() === "unreadable" ? " unreadable" : ""}`);
        const after = rotated && o.encryptedAfter;
        const is = after ? (after.length > 1 ? after.shift()! : after[0]!) : o.encrypted;
        const encrypted = is === null || !newest() ? {} : { encrypted: { newest: newest(), under: {}, state: "done", ...is } };
        if (o.shards) {
          const cleared = o.shards.clearsAfter !== undefined && rotated && postReads++ >= o.shards.clearsAfter;
          const missing = (o.shards.after && !rotated) || cleared ? [] : (o.shards.missing ?? []);
          const lines = [0, 1].filter((k) => !missing.includes(k)).map((shard) => ({ shard, wrappedUnder: shard === o.shards!.lagging && rotated ? newest() - 1 : wrappedUnder }));
          const top = missing.length && !o.shards.inconsistent ? null : Math.min(...lines.map((l) => l.wrappedUnder));
          return Response.json({ ok: true, grantKey: grantKey(), wrappedUnder: top, ...encrypted, shards: lines, ...(missing.length ? { missingShards: missing.map((shard) => ({ shard, error: "did not answer in time" })) } : {}), ...served() });
        }
        return Response.json({ ok: true, grantKey: grantKey(), wrappedUnder, ...encrypted, ...(o.sharded ? { shards: [{ shard: 0 }, { shard: 1 }] } : {}) });
      }
      if (p === "/api/_ember/capabilities") {
        log.push("capabilities");
        return Response.json({ ok: true, level: 38, features: ["auth/status", "keys/rotate-once", "keys/rotate-emergency", ...(o.shards?.noFeature ? [] : ["keys/rotate-shards"])] });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    const logs: string[] = [];
    const rotate = (kinds: Array<"auth-secret" | "jwt"> = ["auth-secret"]) =>
      rotateKeys({ client, worker: "w", url: "https://w.example", adminToken: "a", kinds, yes: true, ...(o.prune !== false && kinds.includes("auth-secret") ? { pruneOldGenerations: true } : {}), fetch: fetchImpl, log: (l) => void logs.push(l), sleep: async () => {} });
    const jwksSecret = () => (JSON.parse(puts.EMBER_AUTH_JWKS!) as { keys: Array<{ kid: string }> }).keys.map((k) => k.kid);
    return { client, fetchImpl, rotate, log, logs, ids, jwksSecret, names: () => names, minted: () => minted };
  }
  const R123 = ["EMBER_AUTH_SECRET", "EMBER_AUTH_SECRET_R1", "EMBER_AUTH_SECRET_R2"];

  it("#299: --auth-secret three times keeps every generation by default: no deletion, each older one named as kept", async () => {
    const d = deployment({ names: ["EMBER_AUTH_SECRET"], prune: false });
    for (const n of [1, 2, 3]) {
      d.log.length = 0;
      d.logs.length = 0;
      const r = await d.rotate();
      expect(r.authSecret).toEqual({ added: `EMBER_AUTH_SECRET_R${n}`, removed: [] });
      expect(r.jwt?.wrappedUnder).toBe(n);
      expect(d.log).toEqual([`status → ${n - 1}`, `PUT EMBER_AUTH_SECRET_R${n}`, "rotate", "PUT EMBER_AUTH_JWKS", `status → ${n}`]);
      const older = ["EMBER_AUTH_SECRET", ...Array.from({ length: n - 1 }, (_, i) => `EMBER_AUTH_SECRET_R${i + 1}`)];
      expect(d.logs.join("\n")).toContain(`auth-secret: kept ${older.join(", ")} bound: they decrypt what Better Auth encrypted under them (2FA secrets and backup codes, OAuth tokens under encryptOAuthTokens; #299)`);
      expect(d.logs.join("\n")).not.toMatch(/prune|unreadable/);
    }
    expect(d.names().sort()).toEqual(["EMBER_AUTH_JWKS", "EMBER_AUTH_SECRET", "EMBER_AUTH_SECRET_R1", "EMBER_AUTH_SECRET_R2", "EMBER_AUTH_SECRET_R3"]);
  });

  it("#299: --prune-old-generations needs --auth-secret and --yes, and warns up front, naming what becomes unreadable", async () => {
    const d = deployment({ names: R123 });
    const base = { client: d.client, worker: "w", url: "https://w.example", adminToken: "a", fetch: d.fetchImpl, log: () => {}, sleep: async () => {} };
    await expect(rotateKeys({ ...base, kinds: ["auth-secret"], pruneOldGenerations: true })).rejects.toThrow(
      /^--prune-old-generations deletes older EMBER_AUTH_SECRET generations: .*two-factor TOTP secrets and backup codes.*account\.encryptOAuthTokens.*; pass --yes to proceed$/,
    );
    await expect(rotateKeys({ ...base, kinds: ["jwt"], yes: true, pruneOldGenerations: true })).rejects.toThrow(/--prune-old-generations goes with --auth-secret/);
    await expect(rotateKeys({ ...base, kinds: ["jwt"], emergency: true, yes: true, pruneOldGenerations: true })).rejects.toThrow(/--prune-old-generations goes with --auth-secret/);
    expect(d.log).toEqual([]);
    const r = await d.rotate();
    expect(r.authSecret).toEqual({ added: "EMBER_AUTH_SECRET_R3", removed: ["EMBER_AUTH_SECRET_R1"] });
    expect(d.logs[0]).toBe(`  warning: --prune-old-generations: EMBER_AUTH_SECRET_R1 will be deleted once the Auth DO confirms EMBER_AUTH_SECRET_R3; ${PRUNE_LOSS}`);
    expect(d.logs.join("\n")).toContain(`auth-secret: pruned EMBER_AUTH_SECRET_R1 (--prune-old-generations): ${PRUNE_LOSS}`);
    expect(d.logs.join("\n")).toContain("auth-secret: kept EMBER_AUTH_SECRET, EMBER_AUTH_SECRET_R2 bound");
    // keys status refuses it (a rotate flag).
    await expect(main(["keys", "status", "--prune-old-generations"])).rejects.toThrow(/takes no --prune-old-generations/);
  });

  it("#299: a Worker at Cloudflare's cap on variables and secrets: refused, nothing deleted, nobody signed out, and the message says how to make room", async () => {
    for (const prune of [false, true]) {
      const d = deployment({ names: R123, putFails: "cap", prune });
      const err = await d.rotate().then(() => null, (e: Error) => e);
      expect(err?.message).toMatch(/^keys rotate --auth-secret: EMBER_AUTH_SECRET_R3 could not be written \(.*too many environment variables.*\); the auth secret was not changed and nobody was signed out\. The Worker had 4 secrets bound \(vars not counted\), 3 of them EMBER_AUTH_SECRET generations, all kept\. If Cloudflare refused it for the Worker's limit on variables and secrets \(64 on Workers Free, 128 on Workers Paid/);
      expect(err?.message).toMatch(/No generation is deleted to make room/);
      expect(d.log.filter((l) => l.startsWith("DELETE") || l === "rotate")).toEqual([]);
      expect(d.names()).toEqual(expect.arrayContaining(R123));
    }
    // No answer from Cloudflare: the write may have landed, so the message never says nothing changed.
    const lost = await deployment({ names: R123, putFails: "network", prune: false }).rotate().then(() => null, (e: Error) => e);
    expect(lost?.message).toMatch(/EMBER_AUTH_SECRET_R3 could not be written \(fetch failed\); it may have been written: check with `ember keys status`/);
    expect(lost?.message).not.toMatch(/nobody was signed out/);
    // A 5xx answer (an edge timeout can come after the write landed) is no proof of a refusal (Gitar 4933190794).
    const gateway = await deployment({ names: R123, putFails: "gateway", prune: false }).rotate().then(() => null, (e: Error) => e);
    expect(gateway?.message).toMatch(/EMBER_AUTH_SECRET_R3 could not be written \(.*504.*\); it may have been written: check with `ember keys status`/);
    expect(gateway?.message).not.toMatch(/the auth secret was not changed|nobody was signed out/);
  });

  it("#299: --prune-old-generations with nothing due warns of no loss; a deletion that fails names what was deleted and what stays bound", async () => {
    const none = deployment({ names: ["EMBER_AUTH_SECRET"] });
    await none.rotate();
    expect(none.logs[0]).toBe("  --prune-old-generations: no generation is due for deletion once the Auth DO confirms EMBER_AUTH_SECRET_R1");
    expect(none.logs.join("\n")).not.toContain(PRUNE_LOSS);
    const d = deployment({ names: ["EMBER_AUTH_SECRET", "EMBER_AUTH_SECRET_R1", "EMBER_AUTH_SECRET_R2", "EMBER_AUTH_SECRET_R3"], deleteFails: "EMBER_AUTH_SECRET_R2" });
    const err = await d.rotate().then(() => null, (e: Error) => e);
    // A 5xx: the failed one may have been deleted, so it is not named as bound (Gitar 4933366094).
    expect(err?.message).toMatch(/^keys rotate --auth-secret: the rotation is confirmed and EMBER_AUTH_SECRET_R4 signs, but pruning failed \(.*500.*\): deleted EMBER_AUTH_SECRET_R1; EMBER_AUTH_SECRET_R2 may or may not have been deleted \(`ember keys status` lists the generations bound\); Do not run --auth-secret again/);
    expect(err?.message).not.toMatch(/still bound/);
    // A 4xx is only the last answer of the client's own retries (#586): the same.
    const refused = deployment({ names: ["EMBER_AUTH_SECRET", "EMBER_AUTH_SECRET_R1", "EMBER_AUTH_SECRET_R2", "EMBER_AUTH_SECRET_R3"], deleteFails: "EMBER_AUTH_SECRET_R1", deleteStatus: 403 });
    const err4 = await refused.rotate().then(() => null, (e: Error) => e);
    expect(err4?.message).toMatch(/\(.*403.*\): EMBER_AUTH_SECRET_R1 may or may not have been deleted \(`ember keys status` lists the generations bound\); still bound: EMBER_AUTH_SECRET_R2\. That is safe/);
    expect(d.names()).toEqual(expect.arrayContaining(["EMBER_AUTH_SECRET", "EMBER_AUTH_SECRET_R2", "EMBER_AUTH_SECRET_R3", "EMBER_AUTH_SECRET_R4"]));
    expect(d.names()).not.toContain("EMBER_AUTH_SECRET_R1");
  });

  it("#299: --prune-old-generations is refused before any change while something needs a generation it would delete, or that is not known", async () => {
    const at = Date.parse("2027-01-07T10:00:00Z");
    const cases: Array<[Record<string, unknown> | null, RegExp]> = [
      [{ under: { 1: 12, 2: 3 }, state: "waiting", movesAt: at }, /something still needs them: 12 values under EMBER_AUTH_SECRET_R1\. The Auth object moves them to generation 2 from 2027-01-07T10:00Z on.*`ember keys status` shows none/],
      [{ under: { 1: 1 }, state: "moving" }, /1 value under EMBER_AUTH_SECRET_R1\. The Auth object moves them to generation 2 now/],
      [{ under: { 1: 4 } }, /something still needs them: 4 values under EMBER_AUTH_SECRET_R1/], // (which it can read)
      [{ under: {}, state: "counting" }, /still counting/],
      [{ newest: 1 }, /runs with generation 1 as its newest, not 2/],
      [null, /does not say what is still encrypted under them \(an older/],
      [{ inCookies: true }, /`account\.storeAccountCookie` is on: .*turn the option off, deploy, wait until the last of these cookies has ended/],
    ];
    for (const [encrypted, why] of cases) {
      const d = deployment({ names: [...R123, "EMBER_STORAGE_SECRET"], encrypted });
      const err = await rotateKeys({ client: d.client, worker: "w", url: "https://w.example", adminToken: "a", kinds: ["files", "auth-secret"], yes: true, pruneOldGenerations: true, fetch: d.fetchImpl, log: () => {}, sleep: async () => {} }).then(() => null, (e: Error) => e);
      expect(err?.message).toMatch(why);
      expect(err?.message).toMatch(/^--prune-old-generations would delete EMBER_AUTH_SECRET_R1, and .*nothing was changed/);
      expect(d.log).toEqual(["status → 2"]);
      // The rotation that deletes nothing goes on.
      const kept = deployment({ names: R123, encrypted, prune: false });
      expect((await kept.rotate()).authSecret).toEqual({ added: "EMBER_AUTH_SECRET_R3", removed: [] });
    }
    // What is under a generation that stays (the previous one, generation 0) is no reason to refuse.
    const stays = deployment({ names: R123, encrypted: { under: { 0: 4, 2: 9 }, state: "waiting", movesAt: at } });
    expect((await stays.rotate()).authSecret?.removed).toEqual(["EMBER_AUTH_SECRET_R1"]);
    // Nothing decrypts these any more: said, and no reason to keep it.
    const lost = deployment({ names: R123, encrypted: { under: { 1: 2 }, unreadable: [1] } });
    expect((await lost.rotate()).authSecret?.removed).toEqual(["EMBER_AUTH_SECRET_R1"]);
    expect(lost.logs[0]).toMatch(/warning: 2 values under EMBER_AUTH_SECRET_R1 .*no bound secret decrypts them/);
  });

  it("#299: --prune-old-generations deletes by a look made with the new generation: what was written under an old one since keeps it bound", async () => {
    const waiting = (under: Record<string, number>) => ({ under, state: "waiting", movesAt: 1 });
    const run = async (...encryptedAfter: Array<Record<string, unknown> | null>) => {
      const d = deployment({ names: R123, encryptedAfter: [waiting({ 2: 5 }), ...encryptedAfter] }); // (the first answer is the confirmation's)
      const { removed } = (await d.rotate()).authSecret!;
      const deleted = d.log.filter((l) => l.startsWith("DELETE"));
      expect([removed, deleted.length, d.names().includes("EMBER_AUTH_SECRET_R1")]).toEqual(removed.length ? [["EMBER_AUTH_SECRET_R1"], 1, false] : [[], 0, true]);
      return removed.length ? "deleted" : d.logs.find((l) => l.includes("NOT pruned"));
    };
    expect(await run(waiting({ 2: 5 }))).toBe("deleted");
    // An instance from before the rotation, one that has not read every row, one that did not say: asked again.
    expect(await run({ newest: 2 }, { state: "counting" }, null, waiting({ 2: 5 }))).toBe("deleted");
    // A token refresh that was under way while its row moved.
    const line = await run({ state: "counting" }, waiting({ 1: 1, 2: 5 }));
    expect(line).toMatch(/something needs them: 1 value under EMBER_AUTH_SECRET_R1\. EMBER_AUTH_SECRET_R1 stays bound, which is safe/);
    expect(line).toMatch(/do not run it again now, it would sign everyone out again.*once `ember keys status` shows nothing under them, the next rotation with --prune-old-generations deletes them/);
    expect(await run({ state: "counting" })).toMatch(/NOT pruned: the Auth object is still counting/);
    expect(await run({ newest: 2 })).toMatch(/NOT pruned: the Auth object still runs with generation 2/);
    expect(await run(null)).toMatch(/NOT pruned: the Auth object does not say/);
    // What nothing decrypts is no reason, however many; what can be read is, though the preflight had the same number of lost
    // ones: the generation's old value was bound again (the rotation's look is the first with it).
    const before = { under: { 1: 4 }, unreadable: [1] };
    for (const [after, removed] of [[{ under: { 1: 6 }, unreadable: [1] }, ["EMBER_AUTH_SECRET_R1"]], [{ under: { 1: 4 } }, []], [{ under: { 1: 1 } }, []]] as const) {
      const d = deployment({ names: R123, encrypted: before, encryptedAfter: [{ ...waiting({}), ...after }] });
      expect((await d.rotate()).authSecret!.removed).toEqual(removed);
    }
  });

  it("#299: --prune-old-generations waits up to five minutes for a count of many accounts, and says so", async () => {
    const run = async (counts: number) => {
      const d = deployment({ names: R123, encryptedAfter: [{}, ...Array.from({ length: counts }, () => ({ state: "counting" })), {}] });
      return [(await d.rotate()).authSecret!.removed.length, d.logs.filter((l) => /still counting .*; waiting, up to 5 minutes/.test(l)).length];
    };
    expect(await run(60)).toEqual([1, 5]);
    expect(await run(61)).toEqual([0, 5]);
  });

  it("#299: keys status says how much is under which generation, and what happens to it", async () => {
    const said = async (encrypted: Record<string, unknown> | null) => {
      const d = deployment({ names: R123, encrypted });
      const lines: string[] = [];
      const st = await keysStatus({ client: d.client, worker: "w", url: "https://w.example", adminToken: "a", fetch: d.fetchImpl, log: (l) => void lines.push(l) });
      return [lines.filter((l) => /OAuth tokens|moving|no bound secret/.test(l)).map((l) => l.trim()), st.encrypted, keysStatusExitCode(st)] as const;
    };
    const what = "2FA secrets, OAuth tokens and other encrypted values";
    const waiting = { newest: 2, under: { 0: 1, 1: 12 }, state: "waiting", movesAt: Date.parse("2027-01-07T10:00:00Z") };
    expect(await said(waiting)).toEqual([[`${what}: 1 under generation 0, 12 under generation 1`, "moving to generation 2 from 2027-01-07T10:00Z on: do not delete older generations before"], waiting, 0]);
    expect((await said({ under: { 1: 12 }, state: "moving" }))[0]).toEqual([`${what}: 12 under generation 1`, "moving to generation 2 now: do not delete older generations yet"]);
    expect((await said({ under: { 1: 12 }, state: "counting" }))[0]).toEqual([`${what}: still being counted (so far 12 under generation 1)`]);
    expect((await said({}))[0]).toEqual([`${what}: none under another generation than 2`]);
    expect((await said({ under: { 1: 2 }, unreadable: [1], countedAt: Date.now() - 3 * 3_600_000 }))[0]).toEqual([`${what}: 2 under generation 1 (counted 3h ago)`, "no bound secret decrypts those under generation 1 (it was deleted or overwritten): they are left as they are"]);
    expect((await said({ inCookies: true }))[0]).toEqual([`${what}: none under another generation than 2`, expect.stringMatching(/^the browsers have encrypted OAuth tokens too .*no older generation can be pruned while that is on$/)]);
    expect((await said(null))[0]).toEqual([expect.stringMatching(/^2FA secrets and OAuth tokens: not known under which generation/)]);
  });

  /** The real `CfClient` over the deployment's secrets: `failing` answers these statuses (0: no answer), in order, whether or not the call was applied by the first. */
  function throughCfClient(d: ReturnType<typeof deployment>, failing: { call: string; statuses: number[]; landed: boolean; listFails?: boolean }) {
    const answered: number[] = [];
    const api = async (u: URL | string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const path = new URL(String(u)).pathname;
      const body = init?.body ? (JSON.parse(String(init.body)) as { name: string; text: string }) : undefined;
      const answer = (status: number, result: unknown = null) => Response.json({ success: status < 400, errors: status < 400 ? [] : [{ code: 1, message: "no" }], result }, { status });
      if (method === "GET" && failing.listFails && answered.length) return answer(403);
      if (`${method} ${body?.name ?? path.split("/").pop()}` !== failing.call) return answer(200, await d.client.call(method, path, body));
      if (failing.landed && !answered.length) await d.client.call(method, path, body);
      answered.push(failing.statuses[answered.length]!);
      if (answered.at(-1) === 0) throw new TypeError("fetch failed");
      return answer(answered.at(-1)!);
    };
    const client = new CfClient({ accountId: "acct", token: "token", fetch: api as typeof fetch, sleep: async () => {} });
    const lines: string[] = [];
    const rotate = (kinds: RotateKind | RotateKind[], prune = false, target?: CommandTarget) =>
      rotateKeys({ client, worker: "w", url: "https://w.example", adminToken: "a", kinds: [kinds].flat(), yes: true, pruneOldGenerations: prune, ...(target ? { target } : {}), fetch: d.fetchImpl, log: (l) => void lines.push(l), sleep: async () => {} });
    return { rotate, answered, lines, api };
  }

  it("#586: a write that landed with a 502 and then got a 429 from the client's own retries is found, and the rotation goes on", async () => {
    const d = deployment({ names: R123 });
    const c = throughCfClient(d, { call: "PUT EMBER_AUTH_SECRET_R3", statuses: [502, 429, 429, 429], landed: true });
    const r = await c.rotate("auth-secret", true);
    expect(c.answered).toEqual([502, 429, 429, 429]);
    expect(r.authSecret).toEqual({ added: "EMBER_AUTH_SECRET_R3", removed: ["EMBER_AUTH_SECRET_R1"] });
    expect(r.jwt?.wrappedUnder).toBe(3);
    expect(c.lines.join("\n")).toMatch(/the write of EMBER_AUTH_SECRET_R3 failed \(.*429.*\), but EMBER_AUTH_SECRET_R3 is there/);

    // --files: another run would have deleted the generation that signed until now.
    const f = deployment({ names: ["EMBER_STORAGE_SECRET", "EMBER_STORAGE_SECRET_R1"] });
    const files = throughCfClient(f, { call: "PUT EMBER_STORAGE_SECRET_R2", statuses: [502, 403], landed: true });
    expect((await files.rotate("files")).files).toEqual({ added: "EMBER_STORAGE_SECRET_R2", removed: ["EMBER_STORAGE_SECRET"] });
    expect(f.names().sort()).toEqual(["EMBER_AUTH_JWKS", "EMBER_STORAGE_SECRET_R1", "EMBER_STORAGE_SECRET_R2"]);
  });

  it("#586: nothing is said to be unchanged unless Cloudflare refused the write and the list lacks it", async () => {
    const put = "PUT EMBER_AUTH_SECRET_R3";
    // Refused, and not there.
    const no = throughCfClient(deployment({ names: R123 }), { call: put, statuses: [403], landed: false });
    await expect(no.rotate("auth-secret")).rejects.toThrow(/the auth secret was not changed and nobody was signed out/);
    // Refused last, but the list cannot be read; or never answered with a refusal.
    for (const failing of [
      { call: put, statuses: [502, 403], landed: true, listFails: true },
      { call: put, statuses: [502, 502, 502, 502], landed: false },
    ]) {
      const d = deployment({ names: R123 });
      const e = (await throughCfClient(d, failing).rotate("auth-secret", true).catch((x: Error) => x)) as Error;
      expect(e.message).toContain("it may have been written: check with `ember keys status` before anything else. If EMBER_AUTH_SECRET_R3 is bound, it signs and everyone was signed out: finish with `ember keys rotate --jwt`, not with another --auth-secret");
      expect(e.message).toContain("If it is not, wait a minute and look again; only then run `ember keys rotate --auth-secret --prune-old-generations --yes`.");
      expect(e.message).not.toMatch(/was not changed|nobody was signed out/);
      expect(d.log.filter((l) => l.startsWith("DELETE") || l === "rotate")).toEqual([]);
    }
    const files = throughCfClient(deployment({ names: ["EMBER_STORAGE_SECRET", "EMBER_STORAGE_SECRET_R1"] }), { call: "PUT EMBER_STORAGE_SECRET_R2", statuses: [502, 403], landed: true, listFails: true });
    await expect(files.rotate("files")).rejects.toThrow(/EMBER_STORAGE_SECRET_R2 could not be written .*it may have been written: .*another run would delete the generation that signed the download URLs already out\. If it is not, wait a minute and look again; only then run `ember keys rotate --files`$/);
    // Every attempt but the last may have landed, and the list does not show it (yet): not a refusal.
    for (const [kind, name, statuses] of [["auth-secret", "EMBER_AUTH_SECRET_R3", [502, 429, 429, 429]], ["files", "EMBER_STORAGE_SECRET_R0", [500, 403]], ["files", "EMBER_STORAGE_SECRET_R0", [0, 403]]] as const) {
      const c = throughCfClient(deployment({ names: R123 }), { call: `PUT ${name}`, statuses: [...statuses], landed: false });
      const e = (await c.rotate(kind).catch((x: Error) => x)) as Error;
      expect(c.answered).toEqual(statuses);
      expect(e.message).toContain(`${name} could not be written`);
      expect(e.message).toContain("it may have been written");
      expect(e.message).not.toContain("was not changed");
    }
    // A 429 is a refusal: nothing was applied by any attempt.
    const limited = throughCfClient(deployment({ names: R123 }), { call: "PUT EMBER_STORAGE_SECRET_R0", statuses: [429, 429, 429, 429], landed: false });
    await expect(limited.rotate("files")).rejects.toThrow(/; EMBER_STORAGE_SECRET was not changed\. Once the cause is fixed, run `ember keys rotate --files`$/);
  });

  // The second kind of a run fails after the first finished: running the whole command again would rotate the first twice
  // (and, with a prune, delete the key that signed until the first run).
  const BOUND = [...R123, "EMBER_STORAGE_SECRET", "EMBER_STORAGE_SECRET_R1", "EMBER_TOKEN_SECRET", "EMBER_TOKEN_SECRET_R1"];
  const FINISHED = { tokens: "--tokens (EMBER_TOKEN_SECRET_R2 signs)", files: "--files (EMBER_STORAGE_SECRET_R2 signs)" };
  it.each([
    // The kinds, whether to prune, the call that is refused, the secret named as unchanged, the command for what is left.
    { kinds: ["tokens", "files"], prune: true, put: "EMBER_STORAGE_SECRET_R2", unchanged: "EMBER_STORAGE_SECRET was not changed", rest: "ember keys rotate --files --env staging" },
    { kinds: ["tokens", "files"], prune: false, put: "EMBER_STORAGE_SECRET_R2", unchanged: "EMBER_STORAGE_SECRET was not changed", rest: "ember keys rotate --files --env staging" },
    { kinds: ["files", "auth-secret"], prune: true, put: "EMBER_AUTH_SECRET_R3", unchanged: "the auth secret was not changed", rest: "ember keys rotate --auth-secret --prune-old-generations --yes --env staging" },
    { kinds: ["files", "auth-secret"], prune: false, put: "EMBER_AUTH_SECRET_R3", unchanged: "the auth secret was not changed", rest: "ember keys rotate --auth-secret --yes --env staging" },
    { kinds: ["tokens", "auth-secret"], prune: false, put: "EMBER_AUTH_SECRET_R3", unchanged: "the auth secret was not changed", rest: "ember keys rotate --auth-secret --yes --env staging" },
  ] as Array<{ kinds: ["tokens" | "files", RotateKind]; prune: boolean; put: string; unchanged: string; rest: string }>)("$kinds, prune $prune: the second is refused; the error names what finished and only the command for the rest", async ({ kinds, prune, put, unchanged, rest }) => {
    const d = deployment({ names: BOUND });
    const e = (await throughCfClient(d, { call: `PUT ${put}`, statuses: [403], landed: false }).rotate(kinds, prune, { env: "staging" }).catch((x: Error) => x)) as Error;
    expect(e.message).toContain(unchanged);
    expect(e.message).toContain(`run \`${rest}\``);
    expect(e.message).toContain(`. Finished in this run, not to be repeated: ${FINISHED[kinds[0]]}`);
    expect(e.message).not.toMatch(/nothing was changed|this command again|run it again|Not started/);
    // The first kind rotated once, and its key is bound.
    const first = kinds[0] === "tokens" ? "EMBER_TOKEN_SECRET" : "EMBER_STORAGE_SECRET";
    expect(d.log.filter((l) => l.startsWith(`PUT ${first}`))).toEqual([`PUT ${first}_R2`]);
    expect(d.names()).toEqual(expect.arrayContaining([`${first}_R1`, `${first}_R2`]));
    // The command it gives does the rest, and touches the first kind no more.
    d.log.length = 0;
    await throughCfClient(d, { call: "none", statuses: [], landed: false }).rotate(kinds[1], rest.includes("--prune"));
    expect(d.log.filter((l) => l.includes(first))).toEqual([]);
    expect(d.names()).toContain(put);
  });

  it.each(["tokens", "files"] as const)("%s and jwt, prune where it applies: the key that cannot be minted leaves the first finished", async (first) => {
    const d = deployment({ names: BOUND, answers: ["400"] });
    const e = (await throughCfClient(d, { call: "none", statuses: [], landed: false }).rotate(["jwt", first], first === "tokens").catch((x: Error) => x)) as Error;
    expect(e.message).toMatch(/^keys rotate: bad_request: /);
    expect(e.message).toContain(`. Finished in this run, not to be repeated: ${FINISHED[first]}`);
    // A shard that does not answer is found before anything is changed.
    const missing = deployment({ names: BOUND, shards: { missing: [1] } });
    await expect(throughCfClient(missing, { call: "none", statuses: [], landed: false }).rotate([first, "jwt"])).rejects.toThrow(/Auth shard 1 did not answer auth\/status.*nothing was changed/);
    expect(missing.log.filter((l) => /^(PUT|DELETE)/.test(l))).toEqual([]);
  });

  it("a kind that fails first names the ones that did not start, and an unknown write its own command", async () => {
    const d = deployment({ names: BOUND });
    const e = (await throughCfClient(d, { call: "PUT EMBER_TOKEN_SECRET_R2", statuses: [502, 403], landed: false }).rotate(["tokens", "files", "auth-secret"], false, { env: "staging" }).catch((x: Error) => x)) as Error;
    expect(e.message).toContain("only then run `ember keys rotate --tokens --env staging`. Not started in this run: --files, --auth-secret. Once --tokens is settled, run `ember keys rotate --files --auth-secret --yes --env staging`");
    expect(e.message).not.toContain("Finished in this run");
    expect(d.names().sort()).toEqual([...BOUND, "EMBER_AUTH_JWKS"].sort());
  });

  /** The `ember …` commands a text tells the operator to run. */
  const commandsIn = (text: string) => [...text.matchAll(/`(ember [^`]+)`/g)].map((m) => m[1]!);

  it("through the command: every command it prints names the run's environment, and the check it asks for reads that one", async () => {
    const project = sampleProject("keys-env");
    const cwd = process.cwd();
    const config = JSON.parse(readFileSync(join(project.root, "ember.json"), "utf8")) as { environments: Record<string, object> };
    writeFileSync(join(project.root, "ember.json"), JSON.stringify({ ...config, environments: { prod: {}, staging: {} } }));
    const [stagingUrl, printed] = ["https://staging.example/app", [] as string[]];
    for (const [k, v] of Object.entries({ CLOUDFLARE_ACCOUNT_ID: "acct", CLOUDFLARE_API_TOKEN: "token", EMBER_ADMIN_TOKEN: "a" })) vi.stubEnv(k, v);
    vi.spyOn(console, "log").mockImplementation((l: string) => void printed.push(l));
    const workers = new Set<string>();
    const through = (failing: Parameters<typeof throughCfClient>[1], d = deployment({ names: [...BOUND] })) => {
      const c = throughCfClient(d, failing);
      vi.stubGlobal("fetch", async (u: URL | string, init?: RequestInit) => {
        const url = new URL(String(u));
        if (url.hostname !== "api.cloudflare.com") return d.fetchImpl(new URL(url.pathname.replace("/app", ""), "https://w.example"), init);
        workers.add(/scripts\/([^/]+)/.exec(url.pathname)![1]!);
        return c.api(url, init);
      });
      return d;
    };
    const rotate = (...flags: string[]) => main(["keys", "rotate", ...flags, "--env", "staging", "--url", stagingUrl]).then(() => "", (e: Error) => e.message);
    const ends = ` --env staging --url ${stagingUrl}`;
    try {
      process.chdir(project.root);
      // The write lands with a 502, its retry gets a 403, and the list does not answer.
      through({ call: "PUT EMBER_AUTH_SECRET_R3", statuses: [502, 403], landed: true, listFails: true });
      const unknown = await rotate("--auth-secret", "--yes");
      expect(commandsIn(unknown)).toEqual([`ember keys status${ends}`, `ember keys rotate --jwt${ends}`, `ember keys rotate --auth-secret --yes${ends}`]);
      // Only a refusal says how to make room: after an unknown write that would skip the check.
      expect(unknown).not.toMatch(/free a slot/);
      through({ call: "PUT EMBER_AUTH_SECRET_R3", statuses: [403], landed: false });
      const refused = await rotate("--tokens", "--auth-secret", "--yes");
      expect(commandsIn(refused)).toEqual(["ember env rm <NAME> --env staging", `ember keys rotate --auth-secret --yes${ends}`]);
      through({ call: "PUT EMBER_TOKEN_SECRET_R2", statuses: [403], landed: false });
      expect(commandsIn(await rotate("--tokens", "--files"))).toEqual([`ember keys rotate --tokens${ends}`, `ember keys rotate --files${ends}`]);
      through({ call: "none", statuses: [], landed: false }, deployment({ names: BOUND, answers: ["400"] }));
      expect(commandsIn(await rotate("--jwt"))).toEqual([`ember keys rotate --jwt${ends}`]);
      // An emergency's texts, refused flags included; and the status.
      through({ call: "none", statuses: [], landed: false });
      expect(commandsIn(await rotate("--tokens", "--emergency", "--yes") + printed.join("\n"))).toEqual(["ember deploy --env staging", `ember keys rotate --tokens --emergency --yes${ends}`]);
      expect(commandsIn(await rotate("--files", "--emergency"))).toEqual([`ember keys rotate --jwt --emergency --yes${ends}`]);
      expect(commandsIn(await rotate("--files", "--resume"))).toEqual([`ember keys rotate --jwt --emergency --resume${ends}`]);
      through({ call: "none", statuses: [], landed: false }, deployment({ names: BOUND, shards: { missing: [1] } }));
      printed.length = 0;
      expect(await main(["keys", "status", "--env", "staging", "--url", stagingUrl])).toBe(1);
      expect(commandsIn(printed.join("\n"))).toEqual([`ember auth shards status${ends}`]);
      expect([...workers]).toHaveLength(1);
      expect([...workers][0]).toMatch(/-staging$/);
    } finally {
      process.chdir(cwd);
      cleanup(project);
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  });

  it("no message of these commands writes an `ember …` command out: only `emberCommand` builds one, with the flags", () => {
    const written = (file: string, from: string, to?: string) => {
      const text = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
      const start = text.indexOf(from);
      expect(start, `${file}: ${from}`).toBeGreaterThanOrEqual(0);
      const source = ts.createSourceFile(file, text.slice(start, to ? text.indexOf(to, start + from.length) : undefined), ts.ScriptTarget.Latest, true);
      const found: string[] = [];
      const visit = (n: ts.Node): void => {
        if ((ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddleOrTemplateTail(n)) && /\bember (?:keys|auth|env|deploy|shards|e2ee|dev)\b/.test(n.text)) found.push(n.text);
        ts.forEachChild(n, visit);
      };
      visit(source);
      return found;
    };
    expect(written("keys.ts", "import ")).toEqual([]);
    expect(written("token-keys.ts", "import ")).toEqual([]);
    // Its usage line is the syntax itself.
    expect(written("main.ts", 'case "keys": {', "\n    case ").map((t) => t.slice(0, 24))).toEqual(["usage: ember keys rotate"]);
    // The check sees one that is written out.
    expect(written("deploy/index.ts", "import ").length).toBeGreaterThan(0);
  });

  it("emberCommand: the environment always, --url where the command takes it, never a user and password", () => {
    expect(emberCommand(undefined, "keys status")).toBe("`ember keys status`");
    expect(emberCommand({ env: "staging", url: "https://w.example/" }, "env rm <NAME>")).toBe("`ember env rm <NAME> --env staging`");
    const secret = emberCommand({ env: "staging", url: "https://user:hunter2@w.example/app?token=hunter3#hunter4" }, "keys status");
    expect(secret).toBe("`ember keys status --env staging --url https://w.example/app` (the user and password of --url are left out here)");
    expect(emberCommand({ env: "e", url: "https://w.example/a;b'c" }, "keys status")).toBe("`ember keys status --env e --url 'https://w.example/a;b%27c'`");
  });

  it("--jwt beside another kind: retried with one rotation id, and a refused admin token stops the run before any change", async () => {
    const d = deployment({ names: BOUND, answers: ["500", "lost"] });
    const r = await throughCfClient(d, { call: "none", statuses: [], landed: false }).rotate(["files", "jwt"]);
    expect([r.files?.added, r.jwt?.kids.length]).toEqual(["EMBER_STORAGE_SECRET_R2", expect.any(Number)]);
    expect(d.log.filter((l) => l.startsWith("rotate"))).toEqual(["rotate", "rotate", "rotate"]);
    expect(d.minted()).toHaveLength(1);

    const wrong = deployment({ names: BOUND, statusEndpoint: "unauthorized" });
    await expect(throughCfClient(wrong, { call: "none", statuses: [], landed: false }).rotate(["tokens", "files", "jwt"], true)).rejects.toThrow(/^keys rotate --jwt: unauthorized: bad admin token; nothing was changed$/);
    expect(wrong.log).toEqual([]);
  });

  it("a Worker not seen serving the new EMBER_AUTH_JWKS: the kinds that finished are named", async () => {
    const d = deployment({ names: BOUND, shards: {}, serve: { lag: Infinity } });
    await expect(throughCfClient(d, { call: "none", statuses: [], landed: false }).rotate(["tokens", "jwt"])).rejects.toThrow(/was not seen serving it .*\. Finished in this run, not to be repeated: --tokens \(EMBER_TOKEN_SECRET_R2 signs\); --jwt$/);
  });

  it("a refused JWT rotation gives its command; after a call that may have minted, it does not say that none was", async () => {
    const refused = deployment({ names: BOUND, answers: ["400"] });
    await expect(refused.rotate(["jwt"])).rejects.toThrow(/^keys rotate: bad_request: .*; no JWT key was minted\. Once the cause is fixed, run `ember keys rotate --jwt`$/);
    const after = deployment({ names: BOUND, answers: ["commit-500", "400"] });
    const e = (await after.rotate(["jwt"]).catch((x: Error) => x)) as Error;
    expect(e.message).toMatch(/did not answer \(bad_request: .*\) after 2 attempts with one rotation id; it may have committed.*do not run the rotation again/);
    expect(e.message).not.toMatch(/no JWT key was minted/);
    expect(after.minted()).toHaveLength(1);
  });

  it("--files: a deletion that fails says which key signs, what may still be bound, and not to rotate again", async () => {
    const d = deployment({ names: ["EMBER_STORAGE_SECRET", "EMBER_STORAGE_SECRET_R1", "EMBER_STORAGE_SECRET_R2", "EMBER_STORAGE_SECRET_R3"] });
    const c = throughCfClient(d, { call: "DELETE EMBER_STORAGE_SECRET_R1", statuses: [500, 500, 500, 500], landed: false });
    const e = (await c.rotate("files").catch((x: Error) => x)) as Error;
    expect(c.lines).toEqual(["  files: EMBER_STORAGE_SECRET_R4 signs from now on (the previous generation keeps verifying until the next rotation: run --files once, a second run is a second rotation and deletes it)"]);
    expect(e.message).toMatch(/^keys rotate --files: EMBER_STORAGE_SECRET_R4 signs, but EMBER_STORAGE_SECRET_R1 could not be deleted \(.*500.*\)\. Deleted: EMBER_STORAGE_SECRET\. Still bound \(EMBER_STORAGE_SECRET_R1 perhaps not\): EMBER_STORAGE_SECRET_R1, EMBER_STORAGE_SECRET_R2\. Finish with `bunx wrangler secret delete EMBER_STORAGE_SECRET_R1 --name w`, `bunx wrangler secret delete EMBER_STORAGE_SECRET_R2 --name w`, not with another rotation, which would also delete the generation that signed until now/);
    expect(d.names()).toEqual(expect.arrayContaining(["EMBER_STORAGE_SECRET_R3", "EMBER_STORAGE_SECRET_R4"]));
  });

  it("--files lists the secrets again right before its write: a generation another run just added is not overwritten", async () => {
    const d = deployment({ names: ["EMBER_STORAGE_SECRET", "EMBER_STORAGE_SECRET_R1"], racer: "EMBER_STORAGE_SECRET_R2" });
    await expect(throughCfClient(d, { call: "none", statuses: [], landed: false }).rotate("files")).rejects.toThrow(/EMBER_STORAGE_SECRET_R2 appeared meanwhile.*EMBER_STORAGE_SECRET was not changed$/);
    expect(d.log).toEqual([]);
  });

  it.each(["files", "auth-secret"] as const)("--%s: no listing after the last change can fail a finished rotation", async (kind) => {
    const d = deployment({ names: BOUND });
    const last = kind === "files" ? "DELETE EMBER_STORAGE_SECRET" : "DELETE EMBER_AUTH_SECRET_R1";
    // The deletion is applied, and every listing after it is refused.
    const c = throughCfClient(d, { call: last, statuses: [200], landed: true, listFails: true });
    const r = await c.rotate(kind, kind === "auth-secret");
    expect(c.answered).toEqual([200]);
    expect(kind === "files" ? r.files?.removed : r.authSecret?.removed).toEqual([last.slice("DELETE ".length)]);
  });

  it("the secrets that cannot be listed again before the second write: the first is finished, the second not changed", async () => {
    const d = deployment({ names: BOUND });
    const c = throughCfClient(d, { call: "DELETE EMBER_TOKEN_SECRET", statuses: [200], landed: true, listFails: true });
    const e = (await c.rotate(["tokens", "files"], true).catch((x: Error) => x)) as Error;
    expect(e.message).toMatch(/^keys rotate --files: the Worker's secrets could not be listed \(.*403.*\); EMBER_STORAGE_SECRET was not changed\. Run `ember keys rotate --files`\. Finished in this run, not to be repeated: --tokens \(EMBER_TOKEN_SECRET_R2 signs\)$/);
  });

  it("#586: a deletion that landed with a 502 and whose retry got a 404 is done", async () => {
    const d = deployment({ names: R123 });
    const c = throughCfClient(d, { call: "DELETE EMBER_AUTH_SECRET_R1", statuses: [502, 404], landed: true });
    expect((await c.rotate("auth-secret", true)).authSecret).toEqual({ added: "EMBER_AUTH_SECRET_R3", removed: ["EMBER_AUTH_SECRET_R1"] });
    expect(c.answered).toEqual([502, 404]);
  });

  it("--auth-secret --prune-old-generations three times: preflight, one rotation, JWKS refreshed, the confirmation read, then the deletions", async () => {
    const d = deployment({ names: ["EMBER_AUTH_SECRET"] });
    for (const [n, removed] of [[1, []], [2, []], [3, ["EMBER_AUTH_SECRET_R1"]]] as const) {
      d.log.length = 0;
      const r = await d.rotate();
      expect(r.authSecret).toEqual({ added: `EMBER_AUTH_SECRET_R${n}`, removed });
      expect(r.jwt?.wrappedUnder).toBe(n);
      expect(d.log).toEqual([`status → ${n - 1}`, `PUT EMBER_AUTH_SECRET_R${n}`, "rotate", "PUT EMBER_AUTH_JWKS", `status → ${n}`, ...removed.flatMap((x) => [`status → ${n}`, `DELETE ${x}`])]);
    }
    expect(d.names().sort()).toEqual(["EMBER_AUTH_JWKS", "EMBER_AUTH_SECRET", "EMBER_AUTH_SECRET_R2", "EMBER_AUTH_SECRET_R3"]);
  });

  it("an older generation (a version without the new secret) is polled read-only: one rotation, one JWT key", async () => {
    const d = deployment({ names: R123, stale: 2 });
    const r = await d.rotate();
    expect(r.authSecret?.removed).toEqual(["EMBER_AUTH_SECRET_R1"]);
    expect(d.log).toEqual(["status → 2", "PUT EMBER_AUTH_SECRET_R3", "rotate", "PUT EMBER_AUTH_JWKS", "status → 2", "status → 2", "status → 3", "status → 3", "DELETE EMBER_AUTH_SECRET_R1"]);
    expect(d.log.filter((l) => l === "rotate")).toHaveLength(1);
  });

  it("never confirmed within the polls: fails, deletes nothing, minted one key, refreshed EMBER_AUTH_JWKS; never says to rotate again", async () => {
    const d = deployment({ names: R123, stale: 100 });
    const err = await d.rotate().then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(/has not confirmed generation 3 \(its key material is wrapped under generation 2\); EMBER_AUTH_SECRET_R3 is bound and signs; kept EMBER_AUTH_SECRET_R1\./);
    // No by-hand deletion (`ember env rm` refuses EMBER_* names): they stay bound until the next confirmed rotation.
    expect(err?.message).toMatch(/EMBER_AUTH_SECRET_R1 stays bound: that is safe \(older generations only decrypt; EMBER_AUTH_SECRET_R3 signs\); only a later --auth-secret --prune-old-generations rotation that is confirmed deletes it\./);
    expect(err?.message).not.toMatch(/env rm|by hand/);
    expect(err?.message).toMatch(/Do not run --auth-secret again/);
    expect(err?.message).not.toMatch(/run the rotation again/);
    expect(d.log.filter((l) => l.startsWith("DELETE"))).toEqual([]);
    expect(d.log.filter((l) => l === "rotate")).toHaveLength(1);
    expect(d.log.filter((l) => l.startsWith("status")).length).toBe(1 + 20);
    expect(d.log).toContain("PUT EMBER_AUTH_JWKS");
  });

  it("a rotation answer without wrappedUnder stops before any deletion, after refreshing EMBER_AUTH_JWKS", async () => {
    const d = deployment({ names: R123, confirms: false });
    await expect(d.rotate()).rejects.toThrow(/did not confirm .*EMBER_AUTH_SECRET_R3 is bound and signs; kept EMBER_AUTH_SECRET_R1\./);
    expect(d.log).toEqual(["status → 2", "PUT EMBER_AUTH_SECRET_R3", "rotate", "PUT EMBER_AUTH_JWKS"]);
  });

  it("with nothing older to delete, the stop message names none (no empty list)", async () => {
    const d = deployment({ names: ["EMBER_AUTH_SECRET"], confirms: false });
    const err = await d.rotate().then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(/no older generation was due for deletion/);
    expect(err?.message).not.toMatch(/stays? bound/);
    expect(err?.message).not.toMatch(/kept :|kept\s*\./);
    // The default rotation (#299): the stop message says every older generation stays.
    const keep = deployment({ names: R123, confirms: false, prune: false });
    const stop = await keep.rotate().then(() => null, (e: Error) => e);
    expect(stop?.message).toMatch(/EMBER_AUTH_SECRET_R3 is bound and signs; every older generation stays bound\. /);
    expect(stop?.message).not.toMatch(/kept|prune/);
  });

  it("preflight: an older runtime (404) or auth package (501) is refused before any change", async () => {
    for (const [statusEndpoint, re] of [["missing", /no auth\/status endpoint.*nothing was changed/], ["unsupported", /does not report its key status.*nothing was changed/]] as const) {
      const d = deployment({ names: R123, statusEndpoint });
      await expect(d.rotate()).rejects.toThrow(re);
      expect(d.log).toEqual([]);
      expect(d.names()).not.toContain("EMBER_AUTH_SECRET_R3");
    }
  });

  it("N Auth shards (#217 c6c): c6a's refusal is gone; the old generations go only once every shard confirms the new one", async () => {
    const d = deployment({ names: R123, shards: {} });
    const r = await d.rotate();
    expect(r.authSecret).toEqual({ added: "EMBER_AUTH_SECRET_R3", removed: ["EMBER_AUTH_SECRET_R1"] });
    expect(d.log).toEqual(["status → 2", "capabilities", "keys read", "PUT EMBER_AUTH_SECRET_R3", "rotate", "PUT EMBER_AUTH_JWKS", "status → 3", "status → 3", "DELETE EMBER_AUTH_SECRET_R1"]);
  });

  it("N Auth shards: a shard that does not answer the preflight refuses before any secret is written (nobody signed out)", async () => {
    const d = deployment({ names: R123, shards: { missing: [1] } });
    await expect(d.rotate()).rejects.toThrow(/Auth shard 1 did not answer auth\/status.*nothing was changed/);
    expect(d.log).toEqual(["status → 2"]);
    expect(d.names()).not.toContain("EMBER_AUTH_SECRET_R3");
    // A runtime that cannot rotate every shard: refused before any change too.
    const older = deployment({ names: R123, shards: { noFeature: true } });
    await expect(older.rotate()).rejects.toThrow(/does not serve keys\/rotate-shards.*nothing was changed/);
    expect(older.log).toEqual(["status → 2", "capabilities"]);
    await expect(deployment({ names: R123, shards: { noFeature: true } }).rotate(["jwt"])).rejects.toThrow(/keys rotate --jwt: this runtime does not serve keys\/rotate-shards/);
  });

  it("N Auth shards: a shard behind or missing after the rotation keeps every old generation, and the error names it", async () => {
    const lagging = deployment({ names: R123, shards: { lagging: 1 } });
    await expect(lagging.rotate()).rejects.toThrow(/has not confirmed generation 3 \(its key material is wrapped under generation 2: Auth shard 1 at 2\)/);
    const gone = deployment({ names: R123, shards: { missing: [1], after: true } });
    await expect(gone.rotate()).rejects.toThrow(/has not confirmed generation 3 \(its key material is wrapped under generation null: Auth shard 1 not answering\)/);
    // A status that names a missing shard is never a confirmation, whatever its top-level generation says.
    const inconsistent = deployment({ names: R123, shards: { missing: [1], after: true, inconsistent: true } });
    await expect(inconsistent.rotate()).rejects.toThrow(/has not confirmed generation 3 .*Auth shard 1 not answering/);
    for (const d of [lagging, gone, inconsistent]) {
      expect(d.log.filter((l) => l.startsWith("DELETE"))).toEqual([]);
      expect(d.names()).toEqual(expect.arrayContaining(R123));
    }
  });

  it("N Auth shards: an auth package that does not read every shard (no line per shard in GET keys/rotate-emergency) is refused before any secret is written (m-4 on #419)", async () => {
    const d = deployment({ names: R123, shards: { noLines: true } });
    await expect(d.rotate()).rejects.toThrow(
      "keys rotate --auth-secret: every Auth shard's keys could not be read (GET /api/_ember/keys/rotate-emergency: no line for Auth shard 0, 1 (an @freecorps/ember-auth before #217 c6c?)), so a rotation could not be confirmed on each; nothing was changed",
    );
    expect(d.log).toEqual(["status → 2", "capabilities", "keys read"]);
    expect(d.names()).not.toContain("EMBER_AUTH_SECRET_R3");
  });

  it("N Auth shards: a rotation answer without a generation names a shard, not an older runtime (n-5 on #419)", async () => {
    const d = deployment({ names: R123, shards: {}, confirms: false });
    const e = (await d.rotate().catch((x: unknown) => x)) as Error;
    expect(e.message).toMatch(/wrapped under \(an Auth shard reported no generation \(`ember auth shards status` names it\)\); EMBER_AUTH_SECRET_R3 is bound and signs/);
    expect(e.message).not.toMatch(/older runtime/);
    expect(d.log.filter((l) => l.startsWith("DELETE"))).toEqual([]);
  });

  it("N Auth shards: a status that names a missing shard only on the first read after the rotation: the poll waits for it, then deletes (S6 on #419)", async () => {
    // Inconsistent (the newest generation at the top, a shard missing): never a confirmation, so the poll reads again.
    const d = deployment({ names: R123, shards: { missing: [1], after: true, inconsistent: true, clearsAfter: 1 } });
    const r = await d.rotate();
    expect(r.authSecret).toEqual({ added: "EMBER_AUTH_SECRET_R3", removed: ["EMBER_AUTH_SECRET_R1"] });
    expect(d.log.filter((l) => l.startsWith("status"))).toEqual(["status → 2", "status → 3", "status → 3", "status → 3"]); // (the last: what is still encrypted under them)
  });

  it("--jwt and --auth-secret at N Auth shards wait for the Worker to serve the EMBER_AUTH_JWKS they wrote; past the bound the run fails, never success (C-1 on #419)", async () => {
    const SETTLE = "within 40 reads 1.5 s apart (about 60 s, longer while an Auth shard is slow to answer; a deploy still settling): wait for it to settle (`ember auth shards status`) before running an emergency rotation again";
    // --jwt: served after 4 reads of the old set, then 3 in a row of the new one.
    const jwt = deployment({ names: R123, shards: {}, serve: { lag: 4 } });
    expect((await jwt.rotate(["jwt"])).jwt?.jwksSecret).toBe(true);
    const after = jwt.log.slice(jwt.log.indexOf("PUT EMBER_AUTH_JWKS") + 1);
    expect(after.filter((l) => l.startsWith("status"))).toHaveLength(7);
    // Never served: the rotation is done, the run fails saying so.
    const never = deployment({ names: R123, shards: {}, serve: { lag: Infinity } });
    expect(((await never.rotate(["jwt"]).catch((x: unknown) => x)) as Error).message).toBe(`keys rotate: the rotation is done and EMBER_AUTH_JWKS was rewritten, but the Worker was not seen serving it ${SETTLE}`);
    expect(never.log.slice(never.log.indexOf("PUT EMBER_AUTH_JWKS") + 1).filter((l) => l.startsWith("status"))).toHaveLength(40);
    // --auth-secret: the generation is still confirmed and the old one deleted, then the run fails on the wait.
    const secret = deployment({ names: R123, shards: {}, serve: { lag: Infinity } });
    expect(((await secret.rotate().catch((x: unknown) => x)) as Error).message).toBe(`keys rotate: the rotation is done and EMBER_AUTH_JWKS was rewritten, but the Worker was not seen serving it ${SETTLE}`);
    expect(secret.log).toContain("DELETE EMBER_AUTH_SECRET_R1");
    const served = deployment({ names: R123, shards: {}, serve: { lag: 2 } });
    expect((await served.rotate()).authSecret).toEqual({ added: "EMBER_AUTH_SECRET_R3", removed: ["EMBER_AUTH_SECRET_R1"] });
    // N = 1 (no lines in the answer): the write alone, no read after it, as before.
    const one = deployment({ names: R123 });
    await one.rotate(["jwt"]);
    expect(one.log.slice(one.log.indexOf("PUT EMBER_AUTH_JWKS") + 1)).toEqual([]);
  });

  it("--jwt at N Auth shards: one stray read naming a `jwks` set in code is not success while nothing serves the new set (D-1 on #419)", async () => {
    const d = deployment({ names: R123, shards: {}, serve: { lag: Infinity, strays: [1] } });
    expect(((await d.rotate(["jwt"]).catch((x: unknown) => x)) as Error).message).toMatch(/^keys rotate: the rotation is done and EMBER_AUTH_JWKS was rewritten, but the Worker was not seen serving it within 40 reads/);
    expect(d.log.slice(d.log.indexOf("PUT EMBER_AUTH_JWKS") + 1).filter((l) => l.startsWith("status"))).toHaveLength(40);
  });

  it("--jwt at N Auth shards with a `jwks` set in code says up front that EMBER_AUTH_JWKS is not what the Worker trusts, and does not wait for it (C-2 on #419)", async () => {
    const d = deployment({ names: R123, shards: {}, serve: { source: "settings" } });
    await d.rotate(["jwt"]);
    const warning = "  warning: the Worker trusts the JWKS set in the app's code (emberAuth's `jwks` option), not EMBER_AUTH_JWKS: change that set (or drop the option, so EMBER_AUTH_JWKS is what it trusts) and redeploy";
    expect(d.logs[0]).toBe(warning);
    // Before the rotation, and one read after the write (it names the source), never 40.
    expect(d.log.indexOf("rotate")).toBeGreaterThan(0);
    // Three reads in a row name the code's set (D-1 on #419), never 40.
    expect(d.log.slice(d.log.indexOf("PUT EMBER_AUTH_JWKS") + 1).filter((l) => l.startsWith("status"))).toHaveLength(3);
    const a = deployment({ names: R123, shards: {}, serve: { source: "settings" } });
    await a.rotate();
    expect(a.logs[0]).toBe(warning);
  });

  it("--jwt at N Auth shards: a shard missing from the status is refused before any rotation; a failure that may have committed says a re-run is safe (m-3 on #419)", async () => {
    const missing = deployment({ names: R123, shards: { missing: [1] } });
    await expect(missing.rotate(["jwt"])).rejects.toThrow(/^keys rotate --jwt: Auth shard 1 did not answer auth\/status, so the rotation would fail on it; nothing was changed/);
    expect(missing.log).toEqual(["status → 2"]);
    expect(missing.minted()).toEqual([]);
    const lost = deployment({ names: R123, shards: {}, answers: Array.from({ length: 20 }, () => "500" as const) });
    const e = (await lost.rotate(["jwt"]).catch((x: unknown) => x)) as Error;
    expect(e.message).toMatch(/it may have committed.*At N Auth shards it is safe to run again: check `ember auth shards status`, then run `ember keys rotate --jwt` again/);
    expect(e.message).not.toMatch(/do not run the rotation again/);
    // At one Auth DO the advice is as before.
    const one = deployment({ names: R123, answers: Array.from({ length: 20 }, () => "500" as const) });
    expect(((await one.rotate(["jwt"]).catch((x: unknown) => x)) as Error).message).toMatch(/do not run the rotation again to finish this one \(it would mint another key\)$/);
  });

  it("--jwt whose auth/status cannot be read falls back to keys/rotate, once, as before #217 c6c (m-1, Mira 4905686079)", async () => {
    const d = deployment({ names: R123, statusDown: true });
    const r = await d.rotate(["jwt"]);
    expect(r.jwt?.kids).toEqual(["k0", "k1"]);
    expect(d.log).toEqual(["status ✗ network", "rotate (keys/rotate)", "PUT EMBER_AUTH_JWKS"]);
  });

  it("an unreadable grant key: refused before any change; and if it turns unreadable, nothing is confirmed or deleted", async () => {
    const before = deployment({ names: R123, grantKey: "unreadable" });
    await expect(before.rotate()).rejects.toThrow(/grant key is unreadable.*nothing was changed/);
    expect(before.log).toEqual(["status → 2 unreadable"]);
    // The rotation answers wrappedUnder 3 (the JWT key), but the grant key does not read: no confirmation.
    const after = deployment({ names: R123, grantKey: "after-rotation" });
    await expect(after.rotate()).rejects.toThrow(/has not confirmed generation 3 \(the grant key is unreadable/);
    expect(after.log.filter((l) => l.startsWith("DELETE"))).toEqual([]);
    expect(after.names()).toContain("EMBER_AUTH_SECRET_R1");
  });

  it("stale public /jwks and a rotation that commits but answers an error, three times: the retries replay it, one key", async () => {
    const d = deployment({ names: R123, answers: ["commit-500", "commit-500", "commit-500"] });
    const r = await d.rotate();
    expect(d.minted()).toEqual(["k1"]);
    expect(d.log.filter((l) => l === "rotate")).toHaveLength(4);
    // One id for the run, sent with every call.
    expect(new Set(d.ids).size).toBe(1);
    expect(String(d.ids[0])).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
    expect(r.jwt).toEqual({ kids: ["k0", "k1"], jwksSecret: true, wrappedUnder: 3 });
    expect(r.authSecret?.removed).toEqual(["EMBER_AUTH_SECRET_R1"]);
    // EMBER_AUTH_JWKS gets the Auth DO's set, not the public /jwks (still the old one): never read.
    expect(d.jwksSecret()).toEqual(["k0", "k1"]);
    expect(d.log).not.toContain("GET /api/auth/jwks");
  });

  it("a rotation that fails before reaching the Auth DO is retried with the same id, still one key", async () => {
    const d = deployment({ names: R123, answers: ["500", "lost"] });
    await d.rotate();
    expect(d.log.filter((l) => l === "rotate")).toHaveLength(3);
    expect(new Set(d.ids).size).toBe(1);
    expect(d.minted()).toEqual(["k1"]);
  });

  it("a lost response while the first call is still in flight: the retry with the same id waits for it and replays, one key", async () => {
    const d = deployment({ names: R123, answers: ["lost-in-flight"] });
    const r = await d.rotate();
    expect(d.log.filter((l) => l === "rotate")).toHaveLength(2);
    expect(d.minted()).toEqual(["k1"]);
    expect(r.jwt?.kids).toEqual(["k0", "k1"]);
    expect(d.jwksSecret()).toEqual(["k0", "k1"]);
    expect(r.authSecret?.removed).toEqual(["EMBER_AUTH_SECRET_R1"]);
  });

  it("a lost response after the commit: the retry replays the recorded answer, EMBER_AUTH_JWKS refreshed from it, confirmed as usual", async () => {
    const d = deployment({ names: R123, answers: ["lost-committed"] });
    const r = await d.rotate();
    expect(d.minted()).toEqual(["k1"]);
    expect(d.log.filter((l) => l === "rotate")).toHaveLength(2);
    expect(r.jwt?.kids).toEqual(["k0", "k1"]);
    expect(d.jwksSecret()).toEqual(["k0", "k1"]);
    expect(r.authSecret?.removed).toEqual(["EMBER_AUTH_SECRET_R1"]);
  });

  it("no answer at all: stops with nothing deleted after 20 calls with one id, and says what to do (never to run it again)", async () => {
    const d = deployment({ names: R123, answers: Array(20).fill("lost") });
    const err = await d.rotate().then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(/the rotation did not answer \(no answer \(fetch failed: socket hang up\)\) after 20 attempts with one rotation id; it may have committed; EMBER_AUTH_JWKS was not refreshed \(.*\)\. EMBER_AUTH_SECRET_R3 is bound and signs; kept EMBER_AUTH_SECRET_R1\./);
    expect(err?.message).toMatch(/check `ember keys status`: it should name generation 3/);
    expect(err?.message).toMatch(/EMBER_AUTH_SECRET_R1 stays bound/);
    expect(err?.message).toMatch(/Do not run --auth-secret again/);
    expect(d.log.filter((l) => l === "rotate")).toHaveLength(20);
    expect(new Set(d.ids).size).toBe(1);
    expect(d.log.filter((l) => l.startsWith("DELETE"))).toEqual([]);
    expect(d.log).not.toContain("PUT EMBER_AUTH_JWKS");
    expect(d.log).not.toContain("GET /api/auth/jwks");
  });

  it("--jwt against a current runtime (it answers auth/status) retries with the same id: one key", async () => {
    const d = deployment({ names: R123, answers: ["commit-500", "lost-committed"] });
    const r = await d.rotate(["jwt"]);
    expect(d.minted()).toEqual(["k1"]);
    expect(d.log.filter((l) => l === "rotate")).toHaveLength(3);
    expect(r.jwt).toEqual({ kids: ["k0", "k1"], jwksSecret: true, wrappedUnder: 2 });
  });

  it("--jwt against an older runtime (no auth/status, no rotation ids) does not retry a failed rotation", async () => {
    const d = deployment({ names: R123, older: true, statusEndpoint: "missing", answers: ["commit-500"] });
    const err = await d.rotate(["jwt"]).then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(/did not answer \(internal: .*\) and was not retried \(this runtime has no keys\/rotate-once: a retry could mint a second key\); it may have committed; EMBER_AUTH_JWKS was not refreshed/);
    expect(err?.message).toMatch(/check `ember keys status`; do not run the rotation again/);
    expect(d.minted()).toEqual(["k1"]);
    expect(d.log.filter((l) => l.startsWith("rotate"))).toEqual(["rotate (keys/rotate)"]);
  });

  it("a rollback after the first call committed: the retries reach an older runtime (404, nothing minted), then the new one replays: one key", async () => {
    const d = deployment({ names: R123, answers: ["commit-500"], olderCalls: (n) => n === 1 || n === 2 });
    const r = await d.rotate();
    expect(d.log.filter((l) => l.startsWith("rotate"))).toEqual(["rotate", "rotate → 404 (older runtime)", "rotate → 404 (older runtime)", "rotate"]);
    expect(d.minted()).toEqual(["k1"]);
    expect(new Set(d.ids).size).toBe(1);
    expect(r.jwt).toEqual({ kids: ["k0", "k1"], jwksSecret: true, wrappedUnder: 3 });
    expect(r.authSecret?.removed).toEqual(["EMBER_AUTH_SECRET_R1"]);
    // The CLI never falls back to the route that may ignore the id.
    expect(d.log).not.toContain("rotate (keys/rotate)");
  });

  it("a rollback that lasts: 20 attempts, one key, nothing deleted, a clean stop", async () => {
    const d = deployment({ names: R123, answers: ["commit-500"], olderCalls: (n) => n >= 1 });
    const err = await d.rotate().then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(/the rotation did not answer \(not_found: this version of the runtime does not serve keys\/rotate-once .*\) after 20 attempts with one rotation id; it may have committed.*EMBER_AUTH_SECRET_R3 is bound and signs; kept EMBER_AUTH_SECRET_R1\./);
    expect(err?.message).toMatch(/Do not run --auth-secret again/);
    expect(d.log.filter((l) => l.startsWith("rotate"))).toHaveLength(20);
    expect(d.minted()).toEqual(["k1"]);
    expect(d.log.filter((l) => l.startsWith("DELETE"))).toEqual([]);
  });

  it("a rollout that started after the preflight: only older runtimes answer the rotation (404): nothing minted, a clean stop", async () => {
    const d = deployment({ names: R123, olderCalls: () => true });
    const err = await d.rotate().then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(/no version that serves keys\/rotate-once answered in 20 attempts \(not_found: .*\); nothing was minted\. Once it is updated, run `ember keys rotate --jwt`\. EMBER_AUTH_SECRET_R3 is bound and signs/);
    expect(d.minted()).toEqual([]);
    expect(d.log.filter((l) => l.startsWith("DELETE"))).toEqual([]);
  });

  it("--jwt against an older runtime (no auth/status) uses keys/rotate, once", async () => {
    const d = deployment({ names: R123, older: true, statusEndpoint: "missing" });
    const r = await d.rotate(["jwt"]);
    expect(d.log.filter((l) => l.startsWith("rotate"))).toEqual(["rotate (keys/rotate)"]);
    expect(r.jwt).toEqual({ kids: ["k0", "k1"], jwksSecret: false, wrappedUnder: 2 });
  });

  it("a rotation refused with a 400 stops at once: one call, the error names it, nothing deleted", async () => {
    const d = deployment({ names: R123, answers: ["400"] });
    const err = await d.rotate().then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(/^keys rotate: bad_request: rotationId must be .*\. EMBER_AUTH_SECRET_R3 is bound and signs; kept EMBER_AUTH_SECRET_R1\./);
    expect(d.log.filter((l) => l === "rotate")).toHaveLength(1);
    expect(d.minted()).toEqual([]);
    expect(d.log.filter((l) => l.startsWith("DELETE"))).toEqual([]);
  });

  it("the confirmation poll keeps auth/status's failure: a refusal ends it at once, no answer at all after three reads", async () => {
    const forbidden = deployment({ names: R123, statusFails: "forbidden" });
    const e1 = await forbidden.rotate().then(() => null, (e: Error) => e);
    expect(e1?.message).toMatch(/has not confirmed generation 3 \(auth\/status failed: forbidden: bad admin token\); EMBER_AUTH_SECRET_R3 is bound and signs/);
    expect(forbidden.log.filter((l) => l.startsWith("status ✗"))).toHaveLength(1);
    expect(forbidden.log.filter((l) => l.startsWith("DELETE"))).toEqual([]);
    const down = deployment({ names: R123, statusFails: "network" });
    const e2 = await down.rotate().then(() => null, (e: Error) => e);
    expect(e2?.message).toMatch(/has not confirmed generation 3 \(auth\/status failed on the last read: GET \/api\/_ember\/auth\/status failed: fetch failed: getaddrinfo ENOTFOUND w\.example\)/);
    expect(down.log.filter((l) => l.startsWith("status ✗"))).toHaveLength(3);
    expect(down.log.filter((l) => l.startsWith("DELETE"))).toEqual([]);
  });

  it("a generation another run wrote meanwhile is never overwritten: refused before the write", async () => {
    const d = deployment({ names: R123, racer: "EMBER_AUTH_SECRET_R3" });
    await expect(d.rotate()).rejects.toThrow(/EMBER_AUTH_SECRET_R3 appeared meanwhile.*must not run concurrently.*not changed/);
    expect(d.log).toEqual(["status → 2"]);
  });

  it("ember keys status at N Auth shards with one missing: names it, says the grant key is the answering shards', exits 1 (re-check B m-B3)", async () => {
    const lines: string[] = [];
    const fetchImpl = (async () => Response.json({ ok: true, grantKey: "ok", wrappedUnder: null, shards: [{ shard: 0 }, { shard: 2 }], missingShards: [{ shard: 1, error: "late" }] })) as unknown as typeof fetch;
    const st = await keysStatus({ url: "https://w.example", adminToken: "a", fetch: fetchImpl, log: (l) => void lines.push(l) });
    expect(st).toEqual({ grantKey: "ok", wrappedUnder: null, missingShards: [1] });
    expect(lines).toEqual([
      "  grant key: ok on the Auth shards that answered; unknown on shard 1 (no answer)",
      "  key material wrapped under: -",
      "  warning: Auth shard 1 did not answer: this status is partial (`ember auth shards status` lists each shard)",
    ]);
    expect([st, { grantKey: "ok" as const, wrappedUnder: 2 }, { grantKey: "unreadable" as const, wrappedUnder: 2 }].map(keysStatusExitCode)).toEqual([1, 0, 1]);
  });

  it("ember keys status prints the grant key's state and the generation, next to the newest bound one", async () => {
    const lines: string[] = [];
    const answer = (body: unknown, status = 200) => (async () => Response.json(body, { status })) as unknown as typeof fetch;
    const client = { call: async () => [{ name: "EMBER_AUTH_SECRET" }, { name: "EMBER_AUTH_SECRET_R2" }, { name: "EMBER_AUTH_SECRET_R3" }] } as any;
    const base = { client, worker: "w", url: "https://w.example", adminToken: "a", log: (l: string) => void lines.push(l) };
    expect(await keysStatus({ ...base, fetch: answer({ ok: true, grantKey: "ok", wrappedUnder: 3 }) })).toEqual({ grantKey: "ok", wrappedUnder: 3, newestGeneration: 3, boundGenerations: [0, 2, 3] });
    expect(lines.join("\n")).toMatch(/grant key: ok\n.*generation 3 \(newest bound: 3\)\n  auth secret generations bound: 0, 2, 3 \(the newest signs; every older one decrypts what was encrypted under it\)\n  2FA secrets and OAuth tokens: not known .*$/);
    lines.length = 0;
    await keysStatus({ ...base, fetch: answer({ ok: true, grantKey: "unreadable", wrappedUnder: 1 }) });
    expect(lines.join("\n")).toMatch(/grant key: unreadable/);
    expect(lines.join("\n")).toMatch(/older than the newest bound generation/);
    expect(lines.join("\n")).toMatch(/cannot be unwrapped.*refuses to run; it reads again only once the generation it is wrapped under is bound again/);
    lines.length = 0;
    const { client: _client, ...noClient } = base;
    expect(await keysStatus({ ...noClient, fetch: answer({ ok: true, grantKey: "absent", wrappedUnder: null }) })).toEqual({ grantKey: "absent", wrappedUnder: null });
    expect(lines[0]).toMatch(/none yet/);
    lines.length = 0;
    const savedHalfway = { first: Date.UTC(2026, 0, 1), last: Date.UTC(2026, 0, 1), times: 1 };
    expect(await keysStatus({ ...noClient, fetch: answer({ ok: true, grantKey: "ok", wrappedUnder: 0, savedHalfway }) })).toEqual({ grantKey: "ok", wrappedUnder: 0, savedHalfway });
    expect(lines[0]).toMatch(/HALF SAVED  a transaction of the Auth object was saved halfway \(found 2026-01-01T00:00:00.000Z\)/);
    // A Cloudflare listing that fails only drops the comparison.
    const failing = { call: async () => Promise.reject(new Error("no account")) } as any;
    expect(await keysStatus({ ...base, client: failing, fetch: answer({ ok: true, grantKey: "ok", wrappedUnder: 2 }) })).toEqual({ grantKey: "ok", wrappedUnder: 2 });
    await expect(keysStatus({ ...base, fetch: answer({ ok: false, error: { code: "auth_status_unsupported", message: "update it" } }, 501) })).rejects.toThrow(/does not report its key status/);
    await expect(keysStatus({ ...base, fetch: answer({ ok: false, error: { code: "not_found", message: "not found" } }, 404) })).rejects.toThrow(/no auth\/status endpoint/);
    await expect(keysStatus({ ...base, fetch: answer({ ok: false, error: { code: "no_local_auth", message: "auth is handled by x" } }, 404) })).rejects.toThrow(/no_local_auth: auth is handled by x/);
    await expect(keysStatus({ ...base, url: "http://w.example", fetch: answer({}) })).rejects.toThrow();
  });
});

/** The fingerprint the auth package reports of a static set (`staticFingerprint`): SHA-256 of its sorted kids, "\n"-joined. */
const fp = (kids: string[]) => createHash("sha256").update([...kids].sort().join("\n")).digest("hex");
const kidsIn = (text: string) => (JSON.parse(text) as { keys: Array<{ kid: string }> }).keys.map((k) => k.kid);

describe("ember keys rotate --jwt --emergency (#217 b4, a fake runtime)", () => {
  type Answer = Record<string, unknown>;
  const NEW = { kid: "new", kty: "OKP", crv: "Ed25519", x: "x".repeat(43) };
  /** A runtime with the feature (unless `features` says otherwise) whose /jwks keeps listing the deleted keys `stale` reads. */
  function runtime(o: { features?: string[]; answer?: Answer | ((n: number) => Response); stale?: number; secret?: boolean; putFails?: boolean; listFails?: boolean; jwks404?: boolean; jwks404After?: number; cached?: boolean; doLater?: Array<Record<string, unknown>>; noRead?: boolean; secondReadFails?: "network" | 503; rotating?: boolean; sharded?: boolean; statusFails?: boolean; served?: string[]; servedLag?: number; seq?: Array<string[] | "fail" | "settings">; source?: "settings"; readShards?: boolean } = {}) {
    const calls: string[] = [];
    const puts: Record<string, string> = {};
    let jwksReads = 0;
    const client = {
      call: async (method: string, _path: string, body?: any) => {
        calls.push(`${method} secret${body?.name ? ` ${body.name}` : ""}`);
        if (method === "PUT" && o.putFails) throw new Error("Cloudflare API 500");
        if (method === "GET" && o.listFails) throw new Error("Cloudflare API 503");
        if (method === "PUT") puts[body.name] = body.text;
        return method === "GET" ? (o.secret === false ? [] : [{ name: "EMBER_AUTH_JWKS", type: "secret_text" }]) : null;
      },
    } as any;
    let posts = 0;
    // The Auth DO's keys: the old ones until a rotation answers, then its keys (`doLater` after the first admin read).
    let doKeys: Array<Record<string, unknown>> = [{ kid: "old1" }, { kid: "old2" }];
    let doReads = 0;
    let servedKids = o.served ?? ["old1", "old2"];
    let lag = o.servedLag ?? 0;
    const jwksHeaders: Array<string | null> = [];
    const fetchImpl = (async (u: URL | string, init?: RequestInit) => {
      const p = new URL(String(u)).pathname;
      calls.push(`${init?.method ?? "GET"} ${p}`);
      if (p === "/api/_ember/keys/rotate-emergency" && (init?.method ?? "GET") === "GET") {
        if (o.noRead) return Response.json({ ok: false, error: { code: "jwks_read_unsupported", message: "update it" } }, { status: 501 });
        if (doReads === 1 && o.secondReadFails === "network") throw new TypeError("fetch failed");
        if (doReads === 1 && o.secondReadFails === 503) {
          doReads++;
          return Response.json({ ok: false, error: { code: "unavailable", message: "try later" } }, { status: 503 });
        }
        if (doReads++ === 1 && o.doLater) doKeys = o.doLater;
        // A rotation between every two reads: each read drops the keys the one before answered.
        if (o.rotating && doReads > 1) doKeys = [{ kid: `r${doReads}` }];
        return Response.json({ ok: true, keys: doKeys, order: "newest-first", ...(o.readShards ? { shards: [{ shard: 0, kids: doKeys.map((k) => k.kid), order: "newest-first" }] } : {}) });
      }
      if (p === "/api/_ember/capabilities") return Response.json({ ok: true, level: 38, features: o.features ?? ["auth/status", "keys/rotate-once", "keys/rotate-emergency", "keys/rotate-shards"] });
      // N Auth shards (#217 c6c): the status names its shards, and the serving isolate's static set (B-1 on #419): `served`
      // (kids) until a write, then the written set, after `servedLag` reads of the old one.
      if (p === "/api/_ember/auth/status" && o.statusFails) return Response.json({ ok: false, error: { code: "AuthError", message: "boom" } }, { status: 500 });
      // `seq`: the sets the status shows, read after read (C-3 on #419), "fail" a 500; then as below.
      const next = p === "/api/_ember/auth/status" ? o.seq?.shift() : undefined;
      if (next === "fail") return Response.json({ ok: false, error: { code: "AuthError", message: "boom" } }, { status: 500 });
      if (next === "settings") return Response.json({ ok: true, grantKey: "ok", wrappedUnder: 0, staticJwks: fp(["code"]), staticSource: "settings", shards: [] });
      if (next) return Response.json({ ok: true, grantKey: "ok", wrappedUnder: 0, staticJwks: fp(next), staticSource: "env", shards: [] });
      if (p === "/api/_ember/auth/status" && o.source === "settings") return Response.json({ ok: true, grantKey: "ok", wrappedUnder: 0, staticJwks: fp(servedKids), staticSource: "settings", shards: [] });
      if (p === "/api/_ember/auth/status" && puts.EMBER_AUTH_JWKS && lag-- <= 0) servedKids = kidsIn(puts.EMBER_AUTH_JWKS);
      if (p === "/api/_ember/auth/status") return Response.json({ ok: true, grantKey: "ok", wrappedUnder: 0, staticJwks: fp(servedKids), ...(o.sharded ? { shards: [{ shard: 0, wrappedUnder: 0 }, { shard: 1, wrappedUnder: 0 }] } : {}) });
      if (p === "/api/_ember/keys/rotate-emergency") {
        // The opt-in (M-2 on #419) only to a runtime that lists keys/rotate-shards: an older one refuses any other body.
        const features = o.features ?? ["keys/rotate-shards"];
        expect(JSON.parse(String(init?.body))).toEqual(features.includes("keys/rotate-shards") ? { emergency: true, shards: true } : { emergency: true });
        const a = o.answer ?? { ok: true, emergency: true, deletedKids: ["old1", "old2"], grantKid: "g2", kids: ["new"], keys: [NEW] };
        // The DO committed whenever the answer is not a refusal before any change (a 500 after the delete included).
        const res = typeof a === "function" ? a(++posts) : Response.json(a);
        if (![400, 401, 403, 404, 405].includes(res.status) && !(res.status === 502 && typeof a === "function")) doKeys = [NEW];
        return res;
      }
      if (p === "/api/auth/jwks" && (o.jwks404 || (o.jwks404After !== undefined && jwksReads >= o.jwks404After))) return new Response("Not Found", { status: 404 });
      // `stale` reads list a deleted key, then the post-rotation set; `cached`: a cache in front keeps the old set.
      if (p === "/api/auth/jwks") {
        jwksHeaders.push(new Headers(init?.headers).get("cache-control"));
        if (o.cached) return Response.json({ keys: [{ kid: "old1" }, { kid: "old2" }] }, { headers: { "cache-control": "public, max-age=300" } });
        return Response.json({ keys: jwksReads++ < (o.stale ?? 1) ? [{ kid: "old1" }, NEW] : [NEW] });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    const sleeps: number[] = [];
    const logs: string[] = [];
    const run = (extra: Partial<Parameters<typeof rotateKeys>[0]> = {}) =>
      rotateKeys({ client, worker: "w", url: "https://w.example", adminToken: "a", kinds: ["jwt"], emergency: true, yes: true, fetch: fetchImpl, log: (l) => void logs.push(l), sleep: async (ms) => void sleeps.push(ms), ...extra });
    return { run, calls, puts, sleeps, logs, o, jwksHeaders };
  }

  it("deletes the keys, replaces the grant key, rewrites EMBER_AUTH_JWKS and waits until /api/auth/jwks drops them", async () => {
    const rt = runtime({ stale: 2 });
    const r = await rt.run();
    expect(r.jwt).toEqual({ kids: ["new"], jwksSecret: true, emergency: { deletedKids: ["old1", "old2"], grantKid: "g2" } });
    expect(JSON.parse(rt.puts.EMBER_AUTH_JWKS!)).toEqual({ keys: [NEW] });
    // The feature checked first, one rotation (never retried), the secret rewritten, then /jwks read until it is clean.
    expect(rt.calls).toEqual(["GET /api/_ember/capabilities", "POST /api/_ember/keys/rotate-emergency", "GET secret", "PUT secret EMBER_AUTH_JWKS", "GET /api/auth/jwks", "GET /api/auth/jwks", "GET /api/auth/jwks"]);
    expect(rt.sleeps).toEqual([1500, 1500]);
  });

  it("N Auth shards (#217 c6c): a shard that did not confirm is a re-run of the emergency, never --resume; nothing written, never retried", async () => {
    const lines = [{ shard: 0, wrappedUnder: 0, kids: ["n0"], order: "newest-first", deletedKids: ["a0", "b0"] }];
    const rt = runtime({ answer: () => Response.json({ ok: false, error: { code: "auth_shards_missing", message: "AuthRemoteUnavailable: ..." }, missingShards: [{ shard: 1, error: "Auth shard 1 did not confirm the emergency" }], shards: lines }, { status: 503 }) });
    await expect(rt.run()).rejects.toThrow(
      "keys rotate --emergency: Auth shard 1 (Auth shard 1 did not confirm the emergency) did not confirm the emergency rotation; it ran on shard 0 (deleted a0, b0), and EMBER_AUTH_JWKS was not rewritten (the answer does not carry every shard's keys: an older @freecorps/ember-auth?). Run `ember keys rotate --jwt --emergency --yes` again once every shard answers",
    );
    expect(rt.puts).toEqual({});
    expect(rt.calls.filter((c) => c.startsWith("POST"))).toHaveLength(1);
    // A runtime that does not rotate every shard is refused before any change, at N shards only (its status says so).
    for (const resume of [false, true]) {
      const older = runtime({ features: ["auth/status", "keys/rotate-once", "keys/rotate-emergency"], sharded: true });
      await expect(older.run({ resume })).rejects.toThrow(/does not serve keys\/rotate-shards.*nothing was changed/);
      expect(older.calls).toEqual(["GET /api/_ember/capabilities", "GET /api/_ember/auth/status"]);
    }
    expect((await runtime({ features: ["auth/status", "keys/rotate-once", "keys/rotate-emergency"] }).run()).jwt?.emergency).toBeDefined();
  });

  it("N Auth shards, a partial emergency (M-1 on #419): EMBER_AUTH_JWKS rewritten without any deleted kid, the missing shard's keys kept from the static set", async () => {
    const key = (kid: string) => ({ kid, kty: "OKP", crv: "Ed25519", x: "x".repeat(43) });
    const lines = [
      { shard: 0, wrappedUnder: 0, kids: ["n0"], order: "newest-first", deletedKids: ["a0", "b0"], keys: [key("n0")] },
      // Shard 1 missing: its line from the Worker's own EMBER_AUTH_JWKS. It lists `a0` too: every deleted kid is dropped
      // wherever a line lists it (a static set this CLI did not write, say).
      { shard: 1, wrappedUnder: null, kids: ["p1a", "p1b", "a0"], keys: [key("p1a"), key("p1b"), key("a0")], static: true, staticJwks: fp(["old1", "old2"]) },
      { shard: 2, wrappedUnder: 0, kids: ["n2"], order: "newest-first", deletedKids: ["a2"], keys: [key("n2")] },
    ];
    const answer = () => Response.json({ ok: false, error: { code: "auth_shards_missing", message: "AuthRemoteUnavailable: ..." }, missingShards: [{ shard: 1, error: "down" }], shards: lines }, { status: 503 });
    const rt = runtime({ answer });
    const e = (await rt.run().catch((x: unknown) => x)) as Error;
    const held = (JSON.parse(rt.puts.EMBER_AUTH_JWKS!) as { keys: Array<{ kid: string }> }).keys.map((k) => k.kid);
    expect([...held].sort()).toEqual(["n0", "n2", "p1a", "p1b"]);
    for (const kid of ["a0", "b0", "a2"]) expect(held).not.toContain(kid);
    expect(e.message).toBe(
      "keys rotate --emergency: Auth shard 1 (down) did not confirm the emergency rotation; it ran on shard 0 (deleted a0, b0), shard 2 (deleted a2), and EMBER_AUTH_JWKS was rewritten without the 3 deleted key(s); " +
        "shard 1's keys were kept from the EMBER_AUTH_JWKS the Worker served, not confirmed live (a key of that shard stays trusted until it rotates). Run `ember keys rotate --jwt --emergency --yes` again once every shard answers (`ember auth shards status`): " +
        "the shards that rotated rotate again, an accepted cost in an incident (not --resume: it rotates nothing, so the keys of the shards that did not confirm would stay published)",
    );
    expect(rt.calls.filter((c) => c.startsWith("POST"))).toHaveLength(1);
    // A missing shard without its static line: nothing written (its keys would vanish from the set).
    const noStatic = runtime({ answer: () => Response.json({ ok: false, error: { code: "auth_shards_missing", message: "..." }, missingShards: [{ shard: 1, error: "down" }], shards: [lines[0], lines[2]] }, { status: 503 }) });
    expect(((await noStatic.run().catch((x: unknown) => x)) as Error).message).toMatch(/EMBER_AUTH_JWKS was not rewritten \(the answer does not carry every shard's keys/);
    expect(noStatic.puts).toEqual({});
    // No EMBER_AUTH_JWKS on the Worker: nothing to rewrite.
    const noSecret = runtime({ answer, secret: false });
    expect(((await noSecret.run().catch((x: unknown) => x)) as Error).message).toMatch(/and the Worker has no EMBER_AUTH_JWKS to rewrite\. Run/);
  });

  it("a re-run whose static line comes from a set an earlier rewrite replaced (a stale isolate) writes nothing: no deleted key back, no live key lost (B-1 on #419)", async () => {
    const key = (kid: string) => ({ kid, kty: "OKP", crv: "Ed25519", x: "x".repeat(43) });
    // Run A dropped shard 2's leaked `a2`, `b2` and kept its new `n2`: the Worker now serves S1. Run B: shard 2 is down
    // and the isolate that answers still holds S0, with `a2`, `b2` and without `n2`.
    const s0 = ["n0", "n1", "a2", "b2"];
    const s1 = ["n0", "n1", "n2"];
    const lines = [
      { shard: 0, wrappedUnder: 0, kids: ["m0"], order: "newest-first", deletedKids: ["n0"], keys: [key("m0")] },
      { shard: 1, wrappedUnder: 0, kids: ["m1"], order: "newest-first", deletedKids: ["n1"], keys: [key("m1")] },
      { shard: 2, wrappedUnder: null, kids: ["a2", "b2"], keys: [key("a2"), key("b2")], static: true, staticJwks: fp(s0) },
    ];
    const answer = () => Response.json({ ok: false, error: { code: "auth_shards_missing", message: "..." }, missingShards: [{ shard: 2, error: "down" }], shards: lines }, { status: 503 });
    const rt = runtime({ answer, served: s1, sharded: true });
    const e = (await rt.run().catch((x: unknown) => x)) as Error;
    expect(rt.puts).toEqual({});
    expect(e.message).toMatch(/and EMBER_AUTH_JWKS was not rewritten: the answer's static set is not the one the Worker serves \(a fresh read shows [0-9a-f]{12}, the answer [0-9a-f]{12}: a deploy still settling, or another rotation\), so it may hold keys an earlier rotation deleted; wait for the deploy to settle\. Run `ember keys rotate --jwt --emergency --yes` again/);
    // The same run served by an isolate that holds S1: written, with n2, without a2 or b2 (none of them in a line here).
    const fresh = [lines[0], lines[1], { shard: 2, wrappedUnder: null, kids: ["n2"], keys: [key("n2")], static: true, staticJwks: fp(s1) }];
    const ok = runtime({ answer: () => Response.json({ ok: false, error: { code: "auth_shards_missing", message: "..." }, missingShards: [{ shard: 2, error: "down" }], shards: fresh }, { status: 503 }), served: s1, sharded: true });
    await ok.run().catch(() => undefined);
    expect(kidsIn(ok.puts.EMBER_AUTH_JWKS!).sort()).toEqual(["m0", "m1", "n2"]);
    // Static lines that name no set (an older auth package), or two: nothing written.
    for (const bad of [{ staticJwks: undefined }, { staticJwks: null }]) {
      const rt2 = runtime({ answer: () => Response.json({ ok: false, error: { code: "auth_shards_missing", message: "..." }, missingShards: [{ shard: 2, error: "down" }], shards: [lines[0], lines[1], { ...fresh[2], ...bad }] }, { status: 503 }), served: s1, sharded: true });
      expect(((await rt2.run().catch((x: unknown) => x)) as Error).message).toMatch(/EMBER_AUTH_JWKS was not rewritten \(the static lines do not name the one set they came from/);
      expect(rt2.puts).toEqual({});
    }
  });

  it("after a write at N Auth shards the CLI waits for the Worker to serve it; past the bound it says so, never success (B-1 on #419)", async () => {
    const key = (kid: string) => ({ kid, kty: "OKP", crv: "Ed25519", x: "x".repeat(43) });
    const shards = [0, 1].map((shard) => ({ shard, wrappedUnder: 0, kids: [`n${shard}`], order: "newest-first", deletedKids: [`o${shard}`] }));
    const success = { ok: true, emergency: true, deletedKids: ["o0", "o1"], kids: ["n0", "n1"], keys: [key("n0"), key("n1")], shards };
    // Served after 4 reads of the old set: 3 in a row of the new one, then success.
    const slow = runtime({ answer: success, servedLag: 4 });
    expect((await slow.run()).jwt?.jwksSecret).toBe(true);
    expect(slow.calls.filter((c) => c === "GET /api/_ember/auth/status")).toHaveLength(7);
    // Never served within 40 reads: an error that says so and to wait, never success.
    const never = runtime({ answer: success, servedLag: Infinity });
    const e = (await never.run().catch((x: unknown) => x)) as Error;
    expect(e.message).toBe(
      "keys rotate --emergency: the rotation committed on every Auth shard and EMBER_AUTH_JWKS was rewritten, but the Worker was not seen serving it within 40 reads 1.5 s apart (about 60 s, longer while an Auth shard is slow to answer; a deploy still settling): wait for it to settle (`ember auth shards status`) before running an emergency rotation again",
    );
    expect(never.calls.filter((c) => c === "GET /api/_ember/auth/status")).toHaveLength(40);
    // A partial emergency whose write is not seen served: the message says so.
    const lines = [
      { shard: 0, wrappedUnder: 0, kids: ["n0"], order: "newest-first", deletedKids: ["o0"], keys: [key("n0")] },
      { shard: 1, wrappedUnder: null, kids: ["p1"], keys: [key("p1"), { ...key("q1"), d: "PRIVATE" }], static: true, staticJwks: fp(["old1", "old2"]) },
    ];
    const partial = runtime({ answer: () => Response.json({ ok: false, error: { code: "auth_shards_missing", message: "..." }, missingShards: [{ shard: 1, error: "down" }], shards: lines }, { status: 503 }), servedLag: Infinity });
    const p = (await partial.run().catch((x: unknown) => x)) as Error;
    expect(p.message).toMatch(/not confirmed live \(a key of that shard stays trusted until it rotates\); the Worker was not seen serving the rewritten set within 40 reads 1\.5 s apart \(about 60 s, longer while an Auth shard is slow to answer; a deploy still settling\): wait for it to settle \(`ember auth shards status`\) before running an emergency rotation again, then run it\. Run/);
    // Public members only, whatever a line carried (B-3 on #419).
    expect(partial.puts.EMBER_AUTH_JWKS).not.toMatch(/PRIVATE|"d"/);
    expect(kidsIn(partial.puts.EMBER_AUTH_JWKS!).sort()).toEqual(["n0", "p1", "q1"]);
  });

  it("the settle wait counts reads in a row only; the stale check takes 3 fresh reads, and a failed one writes nothing (C-3 on #419)", async () => {
    const key = (kid: string) => ({ kid, kty: "OKP", crv: "Ed25519", x: "x".repeat(43) });
    const shards = [0, 1].map((shard) => ({ shard, wrappedUnder: 0, kids: [`n${shard}`], order: "newest-first", deletedKids: [`o${shard}`] }));
    const success = { ok: true, emergency: true, deletedKids: ["o0", "o1"], kids: ["n0", "n1"], keys: [key("n0"), key("n1")], shards };
    // A Worker that flaps between the new set and the old one (two versions serving): never 3 in a row, never served.
    const flap = runtime({ answer: success, seq: Array.from({ length: 40 }, (_, i) => (i % 2 ? ["old1", "old2"] : ["n0", "n1"])) });
    expect(((await flap.run().catch((x: unknown) => x)) as Error).message).toMatch(/^keys rotate --emergency: the rotation committed on every Auth shard and EMBER_AUTH_JWKS was rewritten, but the Worker was not seen serving it within 40 reads/);
    expect(flap.calls.filter((c) => c === "GET /api/_ember/auth/status")).toHaveLength(40);
    // Two in a row, a stale one, then three: served on the 6th read.
    const late = runtime({ answer: success, seq: [["n0", "n1"], ["n0", "n1"], ["old1"], ["n0", "n1"], ["n0", "n1"], ["n0", "n1"]] });
    await late.run();
    expect(late.calls.filter((c) => c === "GET /api/_ember/auth/status")).toHaveLength(6);
    // A partial emergency's stale check: one matching read is not enough; a second that shows another set writes nothing.
    const s1 = ["n0", "p1"];
    const lines = [
      { shard: 0, wrappedUnder: 0, kids: ["m0"], order: "newest-first", deletedKids: ["n0"], keys: [key("m0")] },
      { shard: 1, wrappedUnder: null, kids: ["p1"], keys: [key("p1")], static: true, staticJwks: fp(s1) },
    ];
    const partial = (seq: Array<string[] | "fail" | "settings">) => runtime({ answer: () => Response.json({ ok: false, error: { code: "auth_shards_missing", message: "..." }, missingShards: [{ shard: 1, error: "down" }], shards: lines }, { status: 503 }), seq });
    for (const seq of [[s1, ["n0", "p1", "old"]], [s1, s1, ["old"]]]) {
      const rt = partial(seq);
      expect(((await rt.run().catch((x: unknown) => x)) as Error).message).toMatch(/EMBER_AUTH_JWKS was not rewritten: the answer's static set is not the one the Worker serves \(a fresh read shows [0-9a-f]{12}, the answer [0-9a-f]{12}/);
      expect(rt.puts).toEqual({});
    }
    // A failed read is no evidence: nothing written.
    for (const seq of [["fail"], [s1, "fail"], [s1, s1, "fail"]] as Array<Array<string[] | "fail" | "settings">>) {
      const rt = partial(seq);
      expect(((await rt.run().catch((x: unknown) => x)) as Error).message).toMatch(/EMBER_AUTH_JWKS was not rewritten: the answer's static set is not the one the Worker serves \(AuthError: boom: a deploy still settling/);
      expect(rt.puts).toEqual({});
    }
    // Three matching reads: written.
    const ok = partial([s1, s1, s1]);
    await ok.run().catch(() => undefined);
    expect(kidsIn(ok.puts.EMBER_AUTH_JWKS!).sort()).toEqual(["m0", "p1"]);
  });

  it("one read naming a `jwks` set in code (a stray isolate) never ends the wait: three in a row do (D-1 on #419)", async () => {
    const key = (kid: string) => ({ kid, kty: "OKP", crv: "Ed25519", x: "x".repeat(43) });
    const shards = [0, 1].map((shard) => ({ shard, wrappedUnder: 0, kids: [`n${shard}`], order: "newest-first", deletedKids: [`o${shard}`] }));
    const success = { ok: true, emergency: true, deletedKids: ["o0", "o1"], kids: ["n0", "n1"], keys: [key("n0"), key("n1")], shards };
    const n = ["n0", "n1"];
    // A stray between reads of the new set: it breaks the run, then 3 in a row serve it (the 6th read).
    const stray = runtime({ answer: success, seq: [n, "settings", n, n, n] });
    expect((await stray.run()).jwt?.jwksSecret).toBe(true);
    expect(stray.calls.filter((c) => c === "GET /api/_ember/auth/status")).toHaveLength(5);
    // Two strays, then the new set: still served, never "set in code".
    const two = runtime({ answer: success, seq: ["settings", "settings", n, n, n] });
    expect((await two.run()).jwt?.jwksSecret).toBe(true);
  });

  it("--resume at N Auth shards refuses before any write when the source cannot be read (D-2 on #419)", async () => {
    const rt = runtime({ readShards: true, seq: ["fail"] });
    expect(((await rt.run({ resume: true }).catch((x: unknown) => x)) as Error).message).toBe(
      "keys rotate --emergency --resume: auth/status could not be read (AuthError: boom), so what the Worker trusts is unknown; nothing was changed: run it again once `ember auth shards status` answers",
    );
    expect(rt.puts).toEqual({});
  });

  it("--resume at N Auth shards waits for the Worker to serve what it wrote; past the bound it fails saying so (C-1 on #419)", async () => {
    // The Worker serves a set with a leaked key (`a2`) until the rewrite reaches it.
    const slow = runtime({ readShards: true, served: ["old1", "old2", "a2"], servedLag: 4 });
    const r = await slow.run({ resume: true });
    expect(r.jwt?.jwksSecret).toBe(true);
    // One read up front (the set's source), then 4 of the old set and 3 of the new one.
    expect(slow.calls.filter((c) => c === "GET /api/_ember/auth/status")).toHaveLength(8);
    const never = runtime({ readShards: true, served: ["old1", "old2", "a2"], servedLag: Infinity });
    expect(((await never.run({ resume: true }).catch((x: unknown) => x)) as Error).message).toBe(
      "keys rotate --emergency --resume: EMBER_AUTH_JWKS was rewritten, but the Worker was not seen serving it within 40 reads 1.5 s apart (about 60 s, longer while an Auth shard is slow to answer; a deploy still settling): wait for it to settle (`ember auth shards status`) before running an emergency rotation again",
    );
    expect(never.puts.EMBER_AUTH_JWKS).toBeDefined();
    // N = 1 (no lines in the read): no status read at all, as before.
    const one = runtime({});
    await one.run({ resume: true });
    expect(one.calls.filter((c) => c === "GET /api/_ember/auth/status")).toEqual([]);
  });

  it("a `jwks` set in code at N Auth shards: --resume refuses before any write, an emergency writes nothing on a partial failure and fails at once on a full one (C-2 on #419)", async () => {
    const IN_CODE = "the Worker trusts the JWKS set in the app's code (emberAuth's `jwks` option), not EMBER_AUTH_JWKS: change that set (or drop the option, so EMBER_AUTH_JWKS is what it trusts) and redeploy";
    const resume = runtime({ readShards: true, source: "settings" });
    expect(((await resume.run({ resume: true }).catch((x: unknown) => x)) as Error).message).toBe(`keys rotate --emergency --resume: ${IN_CODE}; nothing was changed`);
    expect(resume.puts).toEqual({});
    const key = (kid: string) => ({ kid, kty: "OKP", crv: "Ed25519", x: "x".repeat(43) });
    const lines = [
      { shard: 0, wrappedUnder: 0, kids: ["m0"], order: "newest-first", deletedKids: ["n0"], keys: [key("m0")] },
      { shard: 1, wrappedUnder: null, kids: ["p1"], keys: [key("p1")], static: true, staticJwks: fp(["old1", "old2"]) },
    ];
    const partial = runtime({ answer: () => Response.json({ ok: false, error: { code: "auth_shards_missing", message: "..." }, missingShards: [{ shard: 1, error: "down" }], shards: lines }, { status: 503 }), source: "settings" });
    expect(((await partial.run().catch((x: unknown) => x)) as Error).message).toContain(`and EMBER_AUTH_JWKS was not rewritten: ${IN_CODE}; until then every isolate keeps trusting the deleted keys`);
    expect(partial.puts).toEqual({});
    const shards = [0, 1].map((shard) => ({ shard, wrappedUnder: 0, kids: [`n${shard}`], order: "newest-first", deletedKids: [`o${shard}`] }));
    const full = runtime({ answer: { ok: true, emergency: true, deletedKids: ["o0", "o1"], kids: ["n0", "n1"], keys: [key("n0"), key("n1")], shards }, source: "settings" });
    expect(((await full.run().catch((x: unknown) => x)) as Error).message).toBe(`keys rotate --emergency: the rotation committed on every Auth shard and EMBER_AUTH_JWKS was rewritten, but ${IN_CODE}: until then every isolate keeps trusting the deleted keys`);
    expect(full.calls.filter((c) => c === "GET /api/_ember/auth/status")).toHaveLength(3);
  });

  it("an unclear emergency failure at N Auth shards points to the status and a re-run, never --resume alone (m-5 on #419)", async () => {
    const fail = () => Response.json({ ok: false, error: { code: "AuthError", message: "boom" } }, { status: 500 });
    const sharded = runtime({ answer: fail, sharded: true });
    expect(((await sharded.run().catch((x: unknown) => x)) as Error).message).toBe(
      "keys rotate --emergency: AuthError: boom; it may have committed on some Auth shards: check `ember auth shards status`, then run `ember keys rotate --jwt --emergency --yes` again (not --resume: it rotates nothing, so a shard that did not rotate would keep its keys published)",
    );
    // The status unreadable: both ways out, each for its case.
    const unknown = runtime({ answer: fail, statusFails: true });
    // N unknown (c6c-5): the one-Auth-DO text from before c6c byte for byte, then the N shards' advice as a sentence of its own.
    expect(((await unknown.run().catch((x: unknown) => x)) as Error).message).toBe(
      "keys rotate --emergency: AuthError: boom; it may have committed: run `ember keys rotate --jwt --emergency --resume`: it rotates nothing, and rewrites EMBER_AUTH_JWKS from the Auth DO's current keys (read through the admin API, never a cached /api/auth/jwks), and lists their kids. " +
        "With N Auth shards (`ember auth shards status` lists them), check `ember auth shards status`, then run `ember keys rotate --jwt --emergency --yes` again (not --resume: it rotates nothing, so a shard that did not rotate would keep its keys published)",
    );
    // One Auth DO: --resume, as before.
    expect(((await runtime({ answer: fail }).run().catch((x: unknown) => x)) as Error).message).toMatch(/boom; it may have committed: run `ember keys rotate --jwt --emergency --resume`/);
    // A runtime without keys/rotate-shards (N = 1 there: N shards is refused up front): no status read after the failure.
    const older = runtime({ answer: fail, features: ["auth/status", "keys/rotate-once", "keys/rotate-emergency"] });
    await older.run().catch(() => undefined);
    expect(older.calls).toEqual(["GET /api/_ember/capabilities", "GET /api/_ember/auth/status", "POST /api/_ember/keys/rotate-emergency"]);
  });

  it("N Auth shards: EMBER_AUTH_JWKS from the shards' lines, every shard's live key in it", async () => {
    const key = (kid: string) => ({ kid, kty: "OKP", crv: "Ed25519", x: "x".repeat(43) });
    // 33-character kids, as tagged ids are.
    const kids = (s: number) => [`s${s}-live`, ...Array.from({ length: 11 }, (_, r) => `s${s}-old${r}`)].map((k) => k.padEnd(33, "_"));
    const shards = [0, 1, 2, 3].map((shard) => ({ shard, wrappedUnder: 0, kids: kids(shard), order: "newest-first", deletedKids: [] }));
    // 48 keys, shard by shard: the union's own order would fill the secret with shards 0-2's keys.
    const rt = runtime({ answer: { ok: true, emergency: true, deletedKids: ["old1", "old2"], kids: shards.flatMap((s) => s.kids), keys: shards.flatMap((s) => s.kids.map(key)), shards } });
    await rt.run();
    const held = (JSON.parse(rt.puts.EMBER_AUTH_JWKS!) as { keys: Array<{ kid: string }> }).keys.map((k) => k.kid);
    expect(held.slice(0, 4)).toEqual([0, 1, 2, 3].map((s) => `s${s}-live`.padEnd(33, "_")));
    expect(held.length).toBeLessThan(48);
  });

  it("refused without --yes, against a runtime without keys/rotate-emergency, and before any change", async () => {
    const noYes = runtime();
    await expect(noYes.run({ yes: false })).rejects.toThrow(/--yes/);
    expect(noYes.calls).toEqual([]);
    const older = runtime({ features: ["auth/status", "keys/rotate-once"] });
    await expect(older.run()).rejects.toThrow(/does not serve keys\/rotate-emergency.*nothing was changed/);
    expect(older.calls).toEqual(["GET /api/_ember/capabilities"]);
  });

  it("an answer without emergency: true (an older Auth DO) is refused: no secret written, /jwks not trusted", async () => {
    const rt = runtime({ answer: { ok: true, kids: ["old1", "new"], keys: [{ kid: "old1" }, NEW] } });
    await expect(rt.run()).rejects.toThrow(/does not confirm the emergency rotation/);
    expect(rt.puts).toEqual({});
    expect(rt.calls).not.toContain("GET /api/auth/jwks");
  });

  it("through the lazy entry point when it drops the argument (the runtime's 502 emergency_unconfirmed): refused, nothing written, never retried", async () => {
    const rt = runtime({ answer: () => Response.json({ ok: false, error: { code: "emergency_unconfirmed", message: "the emergency rotation was not confirmed" } }, { status: 502 }) });
    await expect(rt.run()).rejects.toThrow(/emergency_unconfirmed/);
    expect(rt.puts).toEqual({});
    expect(rt.calls.filter((c) => c.startsWith("POST"))).toHaveLength(1);
  });

  it("an answer that still lists a deleted kid, and a /jwks that never drops them, are refused", async () => {
    const listed = runtime({ answer: { ok: true, emergency: true, deletedKids: ["old1"], kids: ["old1", "new"], keys: [{ kid: "old1" }, NEW] } });
    await expect(listed.run()).rejects.toThrow(/still lists deleted kid\(s\) old1/);
    // The public set is advisory (an isolate's copy, or a cache in between): a warning, never what is written.
    const stale = runtime({ stale: Infinity });
    expect((await stale.run()).jwt).toMatchObject({ jwksSecret: true });
    expect(JSON.parse(stale.puts.EMBER_AUTH_JWKS!)).toEqual({ keys: [NEW] });
    expect(stale.sleeps).toHaveLength(59);
    expect(stale.logs.some((l) => /warning: .*still lists old1 .*a cache in between; EMBER_AUTH_JWKS was written from the Auth DO/.test(l))).toBe(true);
    expect(new Set(stale.jwksHeaders)).toEqual(new Set(["no-cache"]));
    // EMBER_AUTH_JWKS not rewritten: the way out removes it, then redeploys (a deploy alone keeps an existing one), never
    // a second emergency rotation.
    const failedPut = runtime({ putFails: true });
    const e = (await failedPut.run().catch((x: unknown) => x)) as Error;
    expect(e.message).toMatch(/could not be rewritten \(Cloudflare API 500\): run `ember keys rotate --jwt --emergency --resume`: it rotates nothing/);
    expect(e.message).not.toMatch(/env rm|ember deploy/);
    expect(e.message).toMatch(/do not run the emergency rotation again/);
    expect(e.message).not.toMatch(/--emergency --yes/);
    expect(failedPut.calls.filter((c) => c.startsWith("POST"))).toHaveLength(1);
    // The secrets not listed: the same way out.
    const failedList = runtime({ listFails: true });
    const l = (await failedList.run().catch((x: unknown) => x)) as Error;
    expect(l.message).toMatch(/the rotation committed, but the Worker's secrets could not be listed \(Cloudflare API 503\).*`ember keys rotate --jwt --emergency --resume`/);
    expect(failedList.puts).toEqual({});
    // Without an EMBER_AUTH_JWKS secret there is nothing to rewrite.
    const noSecret = runtime({ secret: false });
    expect((await noSecret.run()).jwt).toMatchObject({ jwksSecret: false });
    expect(noSecret.puts).toEqual({});
  });

  it("a failure after the commit may have committed (the mint after the delete): says so and how to finish; a refusal before any change does not", async () => {
    const failed = runtime({ answer: () => Response.json({ ok: false, error: { code: "AuthError", message: "signJWT failed" } }, { status: 500 }) });
    const e = (await failed.run().catch((x: unknown) => x)) as Error;
    // A read of the public set cannot tell whether it committed (a cache may show the old keys): no inference from it.
    expect(e.message).toMatch(/signJWT failed; it may have committed: run `ember keys rotate --jwt --emergency --resume`/);
    expect(e.message).not.toMatch(/nothing changed|still listed|can be run again/);
    expect(failed.puts).toEqual({});
    expect(failed.calls.filter((c) => c.startsWith("POST"))).toHaveLength(1);
    for (const status of [400, 401, 403, 404, 405]) {
      const refused = runtime({ answer: () => Response.json({ ok: false, error: { code: "refused", message: "no" } }, { status }) });
      expect(((await refused.run().catch((x: unknown) => x)) as Error).message).toBe("keys rotate --emergency: refused: no");
    }
    // A 502 is before any change only as the runtime's `emergency_unconfirmed`: a proxy's may come after the commit.
    const proxy = runtime({ answer: () => new Response("Bad Gateway", { status: 502 }) });
    expect(((await proxy.run().catch((x: unknown) => x)) as Error).message).toMatch(/HTTP 502: ; it may have committed: run `ember keys rotate --jwt --emergency --resume`/);
  });

  it("--resume finishes a rotation that committed but could not rewrite EMBER_AUTH_JWKS: no rotation call, the secret from the Auth DO's keys, even with a cache serving the old /jwks", async () => {
    // A cache between the CLI and the Worker keeps answering the pre-rotation set (`public, max-age=300`).
    const rt = runtime({ putFails: true, cached: true });
    await expect(rt.run()).rejects.toThrow(/the rotation committed, but EMBER_AUTH_JWKS could not be rewritten.*--resume/);
    expect(rt.puts).toEqual({});
    rt.o.putFails = false;
    const before = rt.calls.length;
    const r = await rt.run({ resume: true, yes: false });
    const resumed = rt.calls.slice(before);
    // Rotates nothing, and never reads the public set: the keys come from the admin read, twice (write, then check).
    expect(resumed).toEqual(["GET /api/_ember/capabilities", "GET secret", "GET /api/_ember/keys/rotate-emergency", "PUT secret EMBER_AUTH_JWKS", "GET /api/_ember/keys/rotate-emergency"]);
    expect(JSON.parse(rt.puts.EMBER_AUTH_JWKS!)).toEqual({ keys: [NEW] });
    expect(rt.puts.EMBER_AUTH_JWKS).not.toMatch(/old1|old2/);
    expect(r.jwt).toEqual({ kids: ["new"], jwksSecret: true });
    expect(rt.sleeps).toEqual([]);
  });

  it("--resume against a runtime without keys/rotate-emergency, or an auth package that cannot read its keys, is refused before any change", async () => {
    const rt = runtime({ features: ["auth/status", "keys/rotate-once"] });
    await expect(rt.run({ resume: true })).rejects.toThrow(/--emergency --resume: this runtime does not serve keys\/rotate-emergency.*nothing was changed/);
    expect(rt.calls).toEqual(["GET /api/_ember/capabilities"]);
    expect(rt.puts).toEqual({});
    const older = runtime({ noRead: true });
    await expect(older.run({ resume: true })).rejects.toThrow(/could not be read now \(jwks_read_unsupported: update it\); nothing was changed/);
    expect(older.puts).toEqual({});
    expect(older.calls.filter((c) => c.startsWith("POST") || c.includes("/api/auth/jwks"))).toEqual([]);
  });

  it("--resume never leaves a key the Auth DO no longer has in the secret", async () => {
    // A rotation between the read and the check: the second read drops old1, so the secret is written again from it.
    const rt = runtime({ doLater: [NEW] });
    await rt.run({ resume: true });
    expect(rt.calls.filter((c) => c.startsWith("PUT"))).toHaveLength(2);
    expect(JSON.parse(rt.puts.EMBER_AUTH_JWKS!)).toEqual({ keys: [NEW] });
    expect(rt.logs.some((l) => /the Auth DO no longer has old1, old2: rewriting EMBER_AUTH_JWKS/.test(l))).toBe(true);
  });

  it("--resume against a DO that keeps dropping keys stops after 3 rewrites and says the secret was written", async () => {
    const rt = runtime({ rotating: true });
    const e = (await rt.run({ resume: true }).catch((x: unknown) => x)) as Error;
    expect(rt.calls.filter((c) => c.startsWith("PUT"))).toHaveLength(4);
    expect(e.message).toMatch(/EMBER_AUTH_JWKS was written, but the Auth DO keeps dropping keys it holds \(r4; rotations meanwhile\?\): run `ember keys rotate --jwt --emergency --resume` again once they stop/);
    expect(e.message).not.toMatch(/nothing was/);
  });

  it("--resume whose check after the write fails says the secret was written but not verified, never that nothing changed (#323)", async () => {
    for (const fails of ["network", 503] as const) {
      const rt = runtime({ secondReadFails: fails });
      const e = (await rt.run({ resume: true }).catch((x: unknown) => x)) as Error;
      // The write happened: the message says so, and how to finish once no other rotation runs.
      expect(rt.calls.filter((c) => c.startsWith("PUT"))).toEqual(["PUT secret EMBER_AUTH_JWKS"]);
      expect(JSON.parse(rt.puts.EMBER_AUTH_JWKS!)).toEqual({ keys: [{ kid: "old1" }, { kid: "old2" }] });
      expect(e.message).toMatch(/EMBER_AUTH_JWKS was written but not verified: the Auth DO's keys could not be read after the rewrite/);
      expect(e.message).toMatch(/run `ember keys rotate --jwt --emergency --resume` again once no other rotation is running/);
      expect(e.message).not.toMatch(/nothing was changed/);
    }
    // The first read failing still changed nothing.
    const first = runtime({ noRead: true });
    await expect(first.run({ resume: true })).rejects.toThrow(/could not be read now .*nothing was changed/);
  });

  it("an app whose /api/auth/jwks is elsewhere (404): the public set is reported unchecked, never as still listing the keys", async () => {
    const rt = runtime({ jwks404: true });
    const r = await rt.run();
    expect(r.jwt).toMatchObject({ jwksSecret: true, emergency: { deletedKids: ["old1", "old2"] } });
    expect(rt.calls.filter((c) => c === "GET /api/auth/jwks")).toHaveLength(1);
    expect(rt.sleeps).toEqual([]);
    expect(rt.logs.some((x) => /answered 404 .*could not be checked/.test(x))).toBe(true);
    // A 404 after a read listed the set is a failed read, not "unchecked": the poll goes on.
    const later = runtime({ stale: 1, jwks404After: 1 });
    await later.run();
    expect(later.sleeps).toHaveLength(59);
    expect(later.logs.some((l) => /still lists old1 \(last read: HTTP 404\)/.test(l))).toBe(true);
  });

  it("the command: --emergency goes with --jwt alone, and keys status refuses it", async () => {
    await expect(main(["keys", "rotate", "--emergency", "--yes"])).rejects.toThrow(/--emergency goes with --jwt alone/);
    await expect(main(["keys", "rotate", "--jwt", "--files", "--emergency", "--yes"])).rejects.toThrow(/--emergency goes with --jwt alone/);
    await expect(main(["keys", "status", "--emergency"])).rejects.toThrow(/--emergency/);
    await expect(main(["keys", "rotate", "--jwt", "--resume"])).rejects.toThrow(/--resume finishes an emergency rotation/);
    await expect(main(["keys", "status", "--resume"])).rejects.toThrow(/takes no --resume/);
  });
});

describe("ember keys status (command)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("refuses rotate-only flags, needs no Cloudflare account, and exits 1 when the grant key is unreadable", async () => {
    await expect(main(["keys", "status", "--jwt"])).rejects.toThrow(/keys status takes no --jwt/);
    await expect(main(["keys", "status", "--auth-secret", "--yes"])).rejects.toThrow(/takes no --auth-secret, --yes/);
    const project = sampleProject("keys-status");
    const cwd = process.cwd();
    const saved = { account: process.env.CLOUDFLARE_ACCOUNT_ID, log: console.log };
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    let answer: Record<string, unknown> = {};
    vi.stubGlobal("fetch", async () => Response.json(answer));
    console.log = () => {};
    process.chdir(project.root);
    try {
      const run = () => main(["keys", "status", "--url", "https://w.example", "--admin-token", "a"]);
      answer = { ok: true, grantKey: "ok", wrappedUnder: 2 };
      expect(await run()).toBe(0);
      answer = { ok: true, grantKey: "absent", wrappedUnder: null };
      expect(await run()).toBe(0);
      answer = { ok: true, grantKey: "unreadable", wrappedUnder: 1 };
      expect(await run()).toBe(1);
    } finally {
      process.chdir(cwd);
      console.log = saved.log;
      if (saved.account !== undefined) process.env.CLOUDFLARE_ACCOUNT_ID = saved.account;
      cleanup(project);
    }
  });
});

describe("the stop messages' deletion path", () => {
  it("names no command that cannot delete an EMBER_* generation: ember env rm refuses managed names", async () => {
    const { envRm } = await import("../src/env.ts");
    await expect(envRm({} as never, "EMBER_AUTH_SECRET_R1")).rejects.toThrow(/EMBER_\* names are managed by ember/);
  });
});

describe("ember keys rotate (the process)", () => {
  /**
   * The real `ember` binary, with `fetch` answered in the process by a module loaded first (`--import`): the Cloudflare
   * API (secrets) and the deployment, whose rotation always fails after the new secret is written. Timers
   * run at once.
   */
  const FAKE = `
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, _ms, ...a) => realSetTimeout(fn, 0, ...a);
    const names = ["EMBER_AUTH_SECRET"];
    const cf = (result) => Response.json({ success: true, result, errors: [] });
    globalThis.fetch = async (u, init = {}) => {
      const url = new URL(String(u));
      const m = init.method ?? "GET";
      if (url.hostname === "api.cloudflare.com") {
        if (url.pathname.endsWith("/secrets") && m === "GET") return cf(names.map((name) => ({ name, type: "secret_text" })));
        if (url.pathname.endsWith("/secrets") && m === "PUT") return (names.push(JSON.parse(init.body).name), cf(null));
        return Response.json({ success: false, errors: [{ code: 1, message: "unexpected " + m + " " + url.pathname }] }, { status: 400 });
      }
      if (url.pathname === "/api/_ember/auth/status") return Response.json({ ok: true, grantKey: "absent", wrappedUnder: names.length - 1 });
      if (url.pathname === "/api/_ember/keys/rotate-once") return Response.json({ ok: false, error: { code: "internal", message: "boom" } }, { status: 500 });
      return new Response("{}", { status: 404 });
    };
  `;

  it("--auth-secret that fails after writing the new secret exits 1 and says what is bound", () => {
    const project = sampleProject("keys-rotate-exit");
    try {
      const fake = join(project.root, "fake-fetch.mjs");
      writeFileSync(fake, FAKE);
      const env = { ...process.env, CLOUDFLARE_ACCOUNT_ID: "acct", CLOUDFLARE_API_TOKEN: "token", EMBER_ADMIN_TOKEN: "admin" };
      const bin = fileURLToPath(new URL("../bin/ember.js", import.meta.url));
      const r = spawnSync(process.execPath, ["--import", pathToFileURL(fake).href, bin, "keys", "rotate", "--auth-secret", "--yes", "--env", "prod", "--url", "https://w.example"], { cwd: project.root, env, encoding: "utf8" });
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/^ember: keys rotate: the rotation did not answer \(internal: boom\) after 20 attempts with one rotation id; it may have committed.*EMBER_AUTH_SECRET_R1 is bound and signs/m);
    } finally {
      cleanup(project);
    }
  });
});
