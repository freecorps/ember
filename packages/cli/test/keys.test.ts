import { afterEach, describe, expect, it, vi } from "vitest";
import { generations, keysStatus, planRotation, rotateKeys } from "../src/keys.ts";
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
      if (p === "/api/_ember/keys/rotate") return Response.json({ ok: true, kids: ["old", "new"], keys: [{ kid: "old" }, { kid: "new" }], wrappedUnder }, { status: init?.method === "POST" ? 200 : 405 });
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
      if (p === "/api/_ember/keys/rotate") return Response.json({ ok: true, kids: ["old", "new"], keys: [{ kid: "old" }, { kid: "new" }] });
      // The serving isolate's cache, still the set embedded at deploy.
      if (p === "/api/auth/jwks") return Response.json({ keys: [{ kid: "old" }] });
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    const r = await rotateKeys({ client, worker: "w", url: "https://w.example", adminToken: "a", kinds: ["jwt"], fetch: fetchImpl, log: () => {}, sleep: async () => {} });
    expect(r.jwt).toEqual({ kids: ["old", "new"], jwksSecret: true });
    expect(JSON.parse(puts.EMBER_AUTH_JWKS!)).toEqual({ keys: [{ kid: "old" }, { kid: "new" }] });
    expect(reads).not.toContain("/api/auth/jwks");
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
   * generation, written between this run's listing and its write. The Auth DO applies a rotation id once and replays
   * its answer (`older`: a runtime without ids or keys in the answer, which mints at every call), one call at a time;
   * the public `/api/auth/jwks` is the serving isolate's cache, which keeps the set embedded at deploy.
   */
  function deployment(o: {
    names: string[];
    stale?: number;
    confirms?: boolean;
    statusEndpoint?: "missing" | "unsupported";
    grantKey?: "unreadable" | "after-rotation";
    racer?: string;
    /**
     * What the Worker answers each rotation call, in order (then "ok"): "500"/"lost" fail before the Auth DO is
     * reached; "commit-500"/"lost-committed" after it applied the call; "lost-in-flight" drops the connection while
     * the Auth DO is still applying it.
     */
    answers?: Array<"commit-500" | "500" | "lost-committed" | "lost" | "lost-in-flight">;
    older?: boolean;
  }) {
    let names = [...o.names, "EMBER_AUTH_JWKS"];
    const log: string[] = [];
    const puts: Record<string, string> = {};
    let stale = o.stale ?? 0;
    let lists = 0;
    let rotated = false;
    const minted: string[] = [];
    const ids: unknown[] = [];
    const answers = [...(o.answers ?? [])];
    const client = {
      call: async (method: string, path: string, body?: any) => {
        if (method === "GET") {
          // The racer writes its generation after this run's first listing.
          if (o.racer && ++lists === 2) names = [...names, o.racer];
          return names.map((name) => ({ name, type: "secret_text" }));
        }
        log.push(`${method} ${body?.name ?? path.split("/").pop()}`);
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
    // The Auth DO: one rotation at a time; an id applied once, its answer replayed.
    const applied = new Map<string, Record<string, unknown>>();
    let queue: Promise<unknown> = Promise.resolve();
    const authDo = (id: string | undefined, slow = false) => {
      const run = queue.then(async () => {
        if (slow) await new Promise((r) => setTimeout(r, 20));
        const done = id === undefined ? undefined : applied.get(id);
        if (done) return { ...done, replayed: true };
        rotated = true;
        minted.push(`k${minted.length + 1}`);
        const kids = ["k0", ...minted];
        const answer = { kids, ...(o.older ? {} : { keys: kids.map((kid) => ({ kid })) }), ...(o.confirms === false ? {} : { wrappedUnder: newest() }) };
        if (id !== undefined) applied.set(id, answer);
        return answer;
      });
      queue = run.catch(() => undefined);
      return run;
    };
    const fetchImpl = (async (u: URL | string, init?: RequestInit) => {
      const p = new URL(String(u)).pathname;
      if (p === "/api/_ember/keys/rotate" && init?.method === "POST") {
        log.push("rotate");
        const sent = (JSON.parse(String(init.body ?? "{}")) as { rotationId?: unknown }).rotationId;
        ids.push(sent);
        const id = o.older || typeof sent !== "string" ? undefined : sent;
        const a = answers.shift() ?? "ok";
        if (a === "lost") throw new TypeError("fetch failed: socket hang up");
        if (a === "500") return Response.json({ ok: false, error: { code: "internal", message: "Durable Object reset because its code was updated" } }, { status: 500 });
        if (a === "lost-in-flight") {
          void authDo(id, true);
          throw new TypeError("fetch failed: socket hang up");
        }
        const answer = await authDo(id);
        if (a === "lost-committed") throw new TypeError("fetch failed: socket hang up");
        if (a === "commit-500") return Response.json({ ok: false, error: { code: "internal", message: "Durable Object reset because its code was updated" } }, { status: 500 });
        return Response.json({ ok: true, ...answer });
      }
      if (p === "/api/auth/jwks") {
        log.push("GET /api/auth/jwks");
        return Response.json({ keys: [{ kid: "k0" }] });
      }
      if (p === "/api/_ember/auth/status") {
        if (o.statusEndpoint === "missing") return Response.json({ ok: false, error: { code: "not_found", message: "not found" } }, { status: 404 });
        if (o.statusEndpoint === "unsupported") return Response.json({ ok: false, error: { code: "auth_status_unsupported", message: "update it" } }, { status: 501 });
        const wrappedUnder = stale > 0 && rotated ? (stale--, newest() - 1) : newest();
        log.push(`status → ${wrappedUnder}${grantKey() === "unreadable" ? " unreadable" : ""}`);
        return Response.json({ ok: true, grantKey: grantKey(), wrappedUnder });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    const rotate = (kinds: Array<"auth-secret" | "jwt"> = ["auth-secret"]) =>
      rotateKeys({ client, worker: "w", url: "https://w.example", adminToken: "a", kinds, yes: true, fetch: fetchImpl, log: () => {}, sleep: async () => {} });
    const jwksSecret = () => (JSON.parse(puts.EMBER_AUTH_JWKS!) as { keys: Array<{ kid: string }> }).keys.map((k) => k.kid);
    return { client, fetchImpl, rotate, log, ids, jwksSecret, names: () => names, minted: () => minted };
  }
  const R123 = ["EMBER_AUTH_SECRET", "EMBER_AUTH_SECRET_R1", "EMBER_AUTH_SECRET_R2"];

  it("--auth-secret three times: preflight, one rotation, JWKS refreshed, the confirmation read, then the deletions", async () => {
    const d = deployment({ names: ["EMBER_AUTH_SECRET"] });
    for (const [n, removed] of [[1, []], [2, []], [3, ["EMBER_AUTH_SECRET_R1"]]] as const) {
      d.log.length = 0;
      const r = await d.rotate();
      expect(r.authSecret).toEqual({ added: `EMBER_AUTH_SECRET_R${n}`, removed });
      expect(r.jwt?.wrappedUnder).toBe(n);
      expect(d.log).toEqual([`status → ${n - 1}`, `PUT EMBER_AUTH_SECRET_R${n}`, "rotate", "PUT EMBER_AUTH_JWKS", `status → ${n}`, ...removed.map((x) => `DELETE ${x}`)]);
    }
    expect(d.names().sort()).toEqual(["EMBER_AUTH_JWKS", "EMBER_AUTH_SECRET", "EMBER_AUTH_SECRET_R2", "EMBER_AUTH_SECRET_R3"]);
  });

  it("an older generation (a version without the new secret) is polled read-only: one rotation, one JWT key", async () => {
    const d = deployment({ names: R123, stale: 2 });
    const r = await d.rotate();
    expect(r.authSecret?.removed).toEqual(["EMBER_AUTH_SECRET_R1"]);
    expect(d.log).toEqual(["status → 2", "PUT EMBER_AUTH_SECRET_R3", "rotate", "PUT EMBER_AUTH_JWKS", "status → 2", "status → 2", "status → 3", "DELETE EMBER_AUTH_SECRET_R1"]);
    expect(d.log.filter((l) => l === "rotate")).toHaveLength(1);
  });

  it("never confirmed within the polls: fails, deletes nothing, minted one key, refreshed EMBER_AUTH_JWKS; never says to rotate again", async () => {
    const d = deployment({ names: R123, stale: 100 });
    const err = await d.rotate().then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(/has not confirmed generation 3 \(its key material is wrapped under generation 2\); EMBER_AUTH_SECRET_R3 is bound and signs; kept EMBER_AUTH_SECRET_R1\./);
    // No by-hand deletion (`ember env rm` refuses EMBER_* names): they stay bound until the next confirmed rotation.
    expect(err?.message).toMatch(/EMBER_AUTH_SECRET_R1 stays bound: that is safe \(older generations only decrypt; EMBER_AUTH_SECRET_R3 signs\), and the next --auth-secret rotation that is confirmed deletes it \(read #299 first/);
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
  });

  it("preflight: an older runtime (404) or auth package (501) is refused before any change", async () => {
    for (const [statusEndpoint, re] of [["missing", /no auth\/status endpoint.*nothing was changed/], ["unsupported", /does not report its key status.*nothing was changed/]] as const) {
      const d = deployment({ names: R123, statusEndpoint });
      await expect(d.rotate()).rejects.toThrow(re);
      expect(d.log).toEqual([]);
      expect(d.names()).not.toContain("EMBER_AUTH_SECRET_R3");
    }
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
    expect(err?.message).toMatch(/did not answer \(internal: .*\) and was not retried \(this runtime cannot tell a retry from a new rotation\); it may have committed; EMBER_AUTH_JWKS was not refreshed/);
    expect(d.minted()).toEqual(["k1"]);
    expect(d.log.filter((l) => l === "rotate")).toHaveLength(1);
  });

  it("a generation another run wrote meanwhile is never overwritten: refused before the write", async () => {
    const d = deployment({ names: R123, racer: "EMBER_AUTH_SECRET_R3" });
    await expect(d.rotate()).rejects.toThrow(/EMBER_AUTH_SECRET_R3 appeared meanwhile.*must not run concurrently.*not changed/);
    expect(d.log).toEqual(["status → 2"]);
  });

  it("ember keys status prints the grant key's state and the generation, next to the newest bound one", async () => {
    const lines: string[] = [];
    const answer = (body: unknown, status = 200) => (async () => Response.json(body, { status })) as unknown as typeof fetch;
    const client = { call: async () => [{ name: "EMBER_AUTH_SECRET" }, { name: "EMBER_AUTH_SECRET_R2" }, { name: "EMBER_AUTH_SECRET_R3" }] } as any;
    const base = { client, worker: "w", url: "https://w.example", adminToken: "a", log: (l: string) => void lines.push(l) };
    expect(await keysStatus({ ...base, fetch: answer({ ok: true, grantKey: "ok", wrappedUnder: 3 }) })).toEqual({ grantKey: "ok", wrappedUnder: 3, newestGeneration: 3 });
    expect(lines.join("\n")).toMatch(/grant key: ok\n.*generation 3 \(newest bound: 3\)$/);
    lines.length = 0;
    await keysStatus({ ...base, fetch: answer({ ok: true, grantKey: "unreadable", wrappedUnder: 1 }) });
    expect(lines.join("\n")).toMatch(/grant key: unreadable/);
    expect(lines.join("\n")).toMatch(/older than the newest bound generation/);
    expect(lines.join("\n")).toMatch(/cannot be unwrapped.*refuses to run; it reads again only once the generation it is wrapped under is bound again/);
    lines.length = 0;
    const { client: _client, ...noClient } = base;
    expect(await keysStatus({ ...noClient, fetch: answer({ ok: true, grantKey: "absent", wrappedUnder: null }) })).toEqual({ grantKey: "absent", wrappedUnder: null });
    expect(lines[0]).toMatch(/none yet/);
    // A Cloudflare listing that fails only drops the comparison.
    const failing = { call: async () => Promise.reject(new Error("no account")) } as any;
    expect(await keysStatus({ ...base, client: failing, fetch: answer({ ok: true, grantKey: "ok", wrappedUnder: 2 }) })).toEqual({ grantKey: "ok", wrappedUnder: 2 });
    await expect(keysStatus({ ...base, fetch: answer({ ok: false, error: { code: "auth_status_unsupported", message: "update it" } }, 501) })).rejects.toThrow(/does not report its key status/);
    await expect(keysStatus({ ...base, fetch: answer({ ok: false, error: { code: "not_found", message: "not found" } }, 404) })).rejects.toThrow(/no auth\/status endpoint/);
    await expect(keysStatus({ ...base, fetch: answer({ ok: false, error: { code: "no_local_auth", message: "auth is handled by x" } }, 404) })).rejects.toThrow(/no_local_auth: auth is handled by x/);
    await expect(keysStatus({ ...base, url: "http://w.example", fetch: answer({}) })).rejects.toThrow();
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
