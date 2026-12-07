import { describe, expect, it } from "vitest";
import { generations, keysStatus, planRotation, rotateKeys } from "../src/keys.ts";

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
      if (p === "/api/_ember/keys/rotate") return Response.json({ ok: true, kids: ["old", "new"], wrappedUnder }, { status: init?.method === "POST" ? 200 : 405 });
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

  it("a failing JWKS refresh reports the HTTP status, not an empty key set", async () => {
    const calls: string[] = [];
    const client = {
      call: async (method: string, path: string, body?: any) => {
        calls.push(`${method} ${path}${body?.name ? ` ${body.name}` : ""}`);
        return method === "GET" ? [{ name: "EMBER_AUTH_JWKS", type: "secret_text" }] : null;
      },
    } as any;
    const fetchImpl = (async (u: URL | string) => {
      const p = new URL(String(u)).pathname;
      if (p === "/api/_ember/keys/rotate") return Response.json({ ok: true, kids: ["old", "new"] });
      return Response.json({ ok: false, error: { code: "internal", message: "boom" } }, { status: 503 });
    }) as typeof fetch;
    await expect(rotateKeys({ client, worker: "w", url: "https://w.example", adminToken: "a", kinds: ["jwt"], fetch: fetchImpl, log: () => {}, sleep: async () => {} })).rejects.toThrow(/HTTP 503/);
    expect(calls).not.toContain("PUT /workers/scripts/w/secrets EMBER_AUTH_JWKS");
  });

  /**
   * A fake deployment for `--auth-secret` (#217, D-b12): the Cloudflare secrets, and an Auth DO whose key material is
   * wrapped under the newest generation bound to the version that answers. `stale` answers come from a version
   * without the newest secret yet (a rollout in progress); `confirms: false` is a runtime older than `wrappedUnder`.
   */
  function deployment(o: { names: string[]; stale?: number; confirms?: boolean }) {
    let names = [...o.names];
    const log: string[] = [];
    let stale = o.stale ?? 0;
    const client = {
      call: async (method: string, path: string, body?: any) => {
        if (method === "GET") return names.map((name) => ({ name, type: "secret_text" }));
        log.push(`${method} ${body?.name ?? path.split("/").pop()}`);
        if (method === "PUT") names = [...new Set([...names, body.name])];
        if (method === "DELETE") names = names.filter((n) => !path.endsWith(`/${n}`));
        return null;
      },
    } as any;
    const newest = () => Math.max(0, ...generations(names, "EMBER_AUTH_SECRET").map((g) => g.gen));
    const fetchImpl = (async (u: URL | string) => {
      const p = new URL(String(u)).pathname;
      if (p === "/api/_ember/keys/rotate") {
        const wrappedUnder = stale > 0 ? (stale--, newest() - 1) : newest();
        log.push(`rotate → ${wrappedUnder}`);
        return Response.json({ ok: true, kids: ["k"], ...(o.confirms === false ? {} : { wrappedUnder }) });
      }
      if (p === "/api/_ember/auth/status") return Response.json({ ok: true, grantKey: "ok", wrappedUnder: newest() });
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    const rotate = () => rotateKeys({ client, worker: "w", url: "https://w.example", adminToken: "a", kinds: ["auth-secret"], yes: true, fetch: fetchImpl, log: () => {}, sleep: async () => {} });
    return { client, fetchImpl, rotate, log, names: () => names };
  }

  it("--auth-secret three times: each new generation is confirmed (wrappedUnder) before older ones are deleted", async () => {
    const d = deployment({ names: ["EMBER_AUTH_SECRET"] });
    for (const [n, removed] of [[1, []], [2, []], [3, ["EMBER_AUTH_SECRET_R1"]]] as const) {
      d.log.length = 0;
      const r = await d.rotate();
      expect(r.authSecret).toEqual({ added: `EMBER_AUTH_SECRET_R${n}`, removed });
      expect(r.jwt?.wrappedUnder).toBe(n);
      // Order: the new generation, the confirmed rotation, then (only then) the deletions.
      expect(d.log).toEqual([`PUT EMBER_AUTH_SECRET_R${n}`, `rotate → ${n}`, ...removed.map((x) => `DELETE ${x}`)]);
    }
    expect(d.names().sort()).toEqual(["EMBER_AUTH_SECRET", "EMBER_AUTH_SECRET_R2", "EMBER_AUTH_SECRET_R3"]);
  });

  it("an older wrappedUnder (a version without the new secret) is retried; deletion waits for the confirmation", async () => {
    const d = deployment({ names: ["EMBER_AUTH_SECRET", "EMBER_AUTH_SECRET_R1", "EMBER_AUTH_SECRET_R2"], stale: 2 });
    const r = await d.rotate();
    expect(r.authSecret?.removed).toEqual(["EMBER_AUTH_SECRET_R1"]);
    expect(d.log).toEqual(["PUT EMBER_AUTH_SECRET_R3", "rotate → 2", "rotate → 2", "rotate → 3", "DELETE EMBER_AUTH_SECRET_R1"]);
  });

  it("never confirmed within the retries: fails and deletes nothing", async () => {
    const d = deployment({ names: ["EMBER_AUTH_SECRET", "EMBER_AUTH_SECRET_R1", "EMBER_AUTH_SECRET_R2"], stale: 100 });
    await expect(d.rotate()).rejects.toThrow(/still wrapped under generation 2, not 3; kept EMBER_AUTH_SECRET_R1/);
    expect(d.log.filter((l) => l.startsWith("DELETE"))).toEqual([]);
    expect(d.log.filter((l) => l.startsWith("rotate"))).toHaveLength(20);
    expect(d.names()).toContain("EMBER_AUTH_SECRET_R1");
  });

  it("a runtime that does not answer wrappedUnder stops the CLI before any deletion", async () => {
    const d = deployment({ names: ["EMBER_AUTH_SECRET", "EMBER_AUTH_SECRET_R1", "EMBER_AUTH_SECRET_R2"], confirms: false });
    await expect(d.rotate()).rejects.toThrow(/does not confirm .*kept EMBER_AUTH_SECRET_R1/);
    expect(d.log).toEqual(["PUT EMBER_AUTH_SECRET_R3", "rotate → 3"]);
    expect(d.names()).toContain("EMBER_AUTH_SECRET_R1");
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
    expect(lines.join("\n")).toMatch(/cannot be unwrapped.*emergency key rotation/);
    lines.length = 0;
    const { client: _client, ...noClient } = base;
    expect(await keysStatus({ ...noClient, fetch: answer({ ok: true, grantKey: "absent", wrappedUnder: null }) })).toEqual({ grantKey: "absent", wrappedUnder: null });
    expect(lines[0]).toMatch(/none yet/);
    await expect(keysStatus({ ...base, fetch: answer({ ok: false, error: { code: "not_found", message: "not found" } }, 404) })).rejects.toThrow(/no auth\/status endpoint/);
    await expect(keysStatus({ ...base, fetch: answer({ ok: false, error: { code: "no_local_auth", message: "auth is handled by x" } }, 404) })).rejects.toThrow(/no_local_auth: auth is handled by x/);
    await expect(keysStatus({ ...base, url: "http://w.example", fetch: answer({}) })).rejects.toThrow();
  });
});
