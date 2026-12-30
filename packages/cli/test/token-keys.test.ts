// The key of `ctx.tokens` (#248, docs/design/routing.md §2.4): `ember deploy` generates it once, `ember keys rotate --tokens`
// rotates it, and no failure leaves a deployment without a key or deletes one that nobody asked to delete.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { projectFrom, validateConfig } from "../src/config.ts";
import { CfClient, CloudflareApiError } from "../src/deploy/cf.ts";
import { deploy, type DeployOptions } from "../src/deploy/index.ts";
import { rotateKeys, type RotateOptions } from "../src/keys.ts";
import { main } from "../src/main.ts";
import { tokenGenerations } from "../src/token-keys.ts";
import { fakeAccount } from "./fake-account.ts";
import { cleanup, sampleProject, TMP } from "./helpers.ts";

const S = "EMBER_TOKEN_SECRET";
const refusal = (status: number) => new CloudflareApiError("the API", status, [{ code: 1, message: "no" }]);

/** A Worker's secrets behind the API. `fail`: what a write or a delete of a name throws, once (`landed`: after doing it; `list`: and the list of secrets fails from then on). */
function account(names: string[], fail: Record<string, { status?: number; landed?: boolean; list?: boolean }> = {}) {
  const secrets = new Map(names.map((n) => [n, `old ${n}`]));
  const writes: string[] = [];
  let unlisted = false;
  const client = {
    call: async (method: string, path: string, body?: { name: string; text: string }) => {
      if (method === "GET" && unlisted) throw new Error("fetch failed");
      if (method === "GET") return [...secrets.keys()].map((name) => ({ name, type: "secret_text" }));
      const name = body?.name ?? path.split("/").pop()!;
      writes.push(`${method} ${name}`);
      const f = fail[name];
      delete fail[name];
      unlisted = f?.list === true;
      if (!f || f.landed) {
        if (method === "PUT") secrets.set(name, body!.text);
        else if (!secrets.delete(name)) throw refusal(404);
      }
      if (f) throw f.status ? refusal(f.status) : new Error("fetch failed");
      return null;
    },
  } as unknown as RotateOptions["client"];
  const lines: string[] = [];
  const rotate = (o: Partial<RotateOptions> = {}) =>
    rotateKeys({ client, worker: "w", url: "", adminToken: "", kinds: ["tokens"], log: (l) => lines.push(l), fetch: (() => Promise.reject(new Error("asked the deployment"))) as typeof fetch, ...o });
  return { secrets, writes, lines, rotate, bound: () => [...secrets.keys()].filter((n) => n.startsWith(S)).sort() };
}

describe("ember keys rotate --tokens", () => {
  it("adds a generation and deletes none, however many times; it asks the deployment nothing", async () => {
    const a = account(["EMBER_AUTH_SECRET", S]);
    expect(await a.rotate()).toEqual({ tokens: { added: `${S}_R1`, removed: [] } });
    expect(await a.rotate()).toEqual({ tokens: { added: `${S}_R2`, removed: [] } });
    expect(a.writes).toEqual([`PUT ${S}_R1`, `PUT ${S}_R2`]);
    expect(a.secrets.get(`${S}_R2`)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.secrets.get(`${S}_R1`)).not.toBe(a.secrets.get(`${S}_R2`));
    expect(a.secrets.get(S)).toBe(`old ${S}`);
    expect(a.lines.join("\n")).toContain(`${S}, ${S}_R1 still verify the tokens already sent`);
    expect(a.lines.join("\n")).not.toContain(a.secrets.get(`${S}_R2`)!);
  });

  it("with none bound, the first has no suffix (the runtime refuses _R0)", async () => {
    const a = account(["EMBER_ADMIN_TOKEN"]);
    expect(await a.rotate()).toEqual({ tokens: { added: S, removed: [] } });
  });

  it("--prune-old-generations keeps the one that signed until now, and only with --yes", async () => {
    const names = [S, `${S}_R9`, `${S}_R10`];
    const a = account(names);
    await expect(a.rotate({ pruneOldGenerations: true })).rejects.toThrow(/links they signed stop working, those minted with ttlMs: "never" included; pass --yes/);
    await expect(a.rotate({ pruneOldGenerations: true, yes: true, kinds: ["tokens", "auth-secret"] })).rejects.toThrow(/one at a time/);
    await expect(a.rotate({ pruneOldGenerations: true, yes: true, kinds: ["files"] })).rejects.toThrow(/goes with --auth-secret or with --tokens/);
    expect(a.writes).toEqual([]);
    expect(await a.rotate({ pruneOldGenerations: true, yes: true })).toEqual({ tokens: { added: `${S}_R11`, removed: [S, `${S}_R9`] } });
    expect(a.writes[0]).toBe(`PUT ${S}_R11`);
    expect(a.bound()).toEqual([`${S}_R10`, `${S}_R11`]);
  });

  it("--emergency deletes every other one, after the new one is written, and only with --yes", async () => {
    const a = account([S, `${S}_R1`]);
    await expect(a.rotate({ emergency: true })).rejects.toThrow(/every token and link already sent stops working; pass --yes/);
    await expect(a.rotate({ emergency: true, yes: true, kinds: ["tokens", "jwt"] })).rejects.toThrow(/--emergency goes with --jwt alone/);
    await expect(a.rotate({ emergency: true, yes: true, pruneOldGenerations: true })).rejects.toThrow(/already deletes every older generation/);
    expect(a.writes).toEqual([]);
    expect(await a.rotate({ emergency: true, yes: true })).toEqual({ tokens: { added: `${S}_R2`, removed: [S, `${S}_R1`] } });
    expect(a.writes).toEqual([`PUT ${S}_R2`, `DELETE ${S}`, `DELETE ${S}_R1`]);
    expect(a.lines[0]).toMatch(/let no deploy run until this ends/);
    expect(a.lines.join("\n")).toMatch(/Rolling the Worker back .* brings the leaked key back: after such a rollback run `ember deploy`, then `ember keys rotate --tokens --emergency --yes`/);
  });

  it("a refused write changes nothing; one without an answer that landed is the rotation's, which goes on", async () => {
    const refused = account([S], { [`${S}_R1`]: { status: 403 } });
    await expect(refused.rotate({ emergency: true, yes: true })).rejects.toThrow(/R1 could not be written .*nothing was changed/);
    expect(refused.bound()).toEqual([S]);

    // The generation that signed until now (_R1) stays, also when the operator runs the command once more by mistake.
    for (const answer of [{}, { status: 502 }]) {
      const prune = { pruneOldGenerations: true, yes: true };
      const lost = account([S, `${S}_R1`], { [`${S}_R2`]: { landed: true, ...answer } });
      expect(await lost.rotate(prune)).toEqual({ tokens: { added: `${S}_R2`, removed: [S] } });
      expect(lost.bound()).toEqual([`${S}_R1`, `${S}_R2`]);
      expect(lost.lines.join("\n")).toMatch(/the write of EMBER_TOKEN_SECRET_R2 failed \(.*\), but EMBER_TOKEN_SECRET_R2 is there/);
    }
    const leaked = account([S], { [`${S}_R1`]: { landed: true } });
    expect(await leaked.rotate({ emergency: true, yes: true })).toEqual({ tokens: { added: `${S}_R1`, removed: [S] } });
  });

  it("a write that landed with a 502 and then got a 429 from the client's own retries is found", async () => {
    const secrets = [S, `${S}_R1`];
    const puts: number[] = [];
    const api = async (_url: unknown, init?: RequestInit) => {
      const answer = (status: number, result: unknown = null) => Response.json({ success: status < 400, errors: status < 400 ? [] : [{ code: 1, message: "no" }], result }, { status });
      if (init?.method === "DELETE") return answer(200, void secrets.splice(secrets.indexOf(String(_url).split("/").pop()!), 1));
      if (init?.method !== "PUT") return answer(200, secrets.map((name) => ({ name })));
      if (!puts.length) secrets.push((JSON.parse(String(init.body)) as { name: string }).name);
      puts.push(puts.length ? 429 : 502);
      return answer(puts.at(-1)!);
    };
    const client = new CfClient({ accountId: "acct", token: "token", fetch: api as typeof fetch, sleep: async () => {} });
    expect(await account([]).rotate({ client, pruneOldGenerations: true, yes: true })).toEqual({ tokens: { added: `${S}_R2`, removed: [S] } });
    expect(puts).toEqual([502, 429, 429, 429]);
    expect(secrets).toEqual([`${S}_R1`, `${S}_R2`]);
  });

  it("a write whose fate is unknown deletes nothing, never says that a rerun is safe, and names what to check", async () => {
    // It landed and the list fails too; it did not land; and nothing was to be deleted.
    for (const [fail, o, finish] of [
      [{ landed: true, list: true }, { pruneOldGenerations: true, yes: true }, `it signs: finish with \`bunx wrangler secret delete ${S} --name w\`, not with another rotation`],
      [{ status: 429, list: true }, { pruneOldGenerations: true, yes: true }, `it signs: finish with \`bunx wrangler secret delete ${S} --name w\`, not with another rotation`],
      [{}, { pruneOldGenerations: true, yes: true }, `it signs: finish with \`bunx wrangler secret delete ${S} --name w\`, not with another rotation`],
      [{ landed: true, list: true }, {}, "it signs and the rotation is done"],
    ] as const) {
      const a = account([S, `${S}_R1`], { [`${S}_R2`]: { ...fail } });
      const e = (await a.rotate(o).catch((x: Error) => x)) as Error;
      expect(e.message).toContain(`No generation was deleted. Before anything else, look for ${S}_R2 in \`bunx wrangler secret list --name w\`. If it is there, ${finish}. If it is not, wait a minute and look again; only then run \`ember keys rotate --tokens${"yes" in o ? " --prune-old-generations --yes" : ""}\``);
      expect(e.message).not.toContain("safe");
      expect(a.writes).toEqual([`PUT ${S}_R2`]);
      expect(a.bound()).toEqual("landed" in fail ? [S, `${S}_R1`, `${S}_R2`] : [S, `${S}_R1`]);
    }
  });

  it("a deletion that fails says what is still bound and how to finish, never to rotate again; one already gone is done", async () => {
    const a = account([S, `${S}_R1`, `${S}_R2`], { [`${S}_R1`]: { status: 500 } });
    const e = (await a.rotate({ emergency: true, yes: true }).catch((x: Error) => x)) as Error;
    expect(e.message).toContain(`${S}_R3 signs, but ${S}_R1 could not be deleted`);
    expect(e.message).toContain(`Deleted: ${S}. Still bound (${S}_R1 perhaps not): ${S}_R1, ${S}_R2. Whoever holds a leaked key can still use it`);
    expect(e.message).toContain(`\`bunx wrangler secret delete ${S}_R1 --name w\`, \`bunx wrangler secret delete ${S}_R2 --name w\`, not with another rotation`);
    expect(a.bound()).toEqual([`${S}_R1`, `${S}_R2`, `${S}_R3`]);

    const gone = account([S, `${S}_R1`], { [S]: { status: 404, landed: true } });
    expect(await gone.rotate({ emergency: true, yes: true })).toEqual({ tokens: { added: `${S}_R2`, removed: [S, `${S}_R1`] } });
  });

  it("a name that is no generation's, or no number left, stops it before any change", async () => {
    for (const bad of ["_R0", "_R01", "_R65536"]) {
      const a = account([S, `${S}${bad}`]);
      await expect(a.rotate({ emergency: true, yes: true }), bad).rejects.toThrow(`${S}${bad} is not a valid name`);
      expect(a.writes).toEqual([]);
    }
    const last = account([`${S}_R65535`]);
    await expect(last.rotate()).rejects.toThrow(/last generation that fits in a token; nothing was changed/);
    expect(last.writes).toEqual([]);
    expect(tokenGenerations([`${S}_R10`, `${S}X`, S, `${S}_R9`, `${S}_R00`])).toEqual({ gens: [{ name: S, gen: 0 }, { name: `${S}_R9`, gen: 9 }, { name: `${S}_R10`, gen: 10 }], bad: [`${S}_R00`] });
  });

  it("the runtime signs with what each rotation leaves", async () => {
    const { tokenKeysOf } = (await import(pathToFileURL(new URL("../../runtime/src/tokens.ts", import.meta.url).pathname).href)) as { tokenKeysOf(env: Record<string, unknown>): { newest: number } };
    const a = account([]);
    const newest = async (o: Partial<RotateOptions> = {}) => {
      await a.rotate(o);
      return tokenKeysOf(Object.fromEntries(a.secrets)).newest;
    };
    expect([await newest(), await newest(), await newest({ emergency: true, yes: true }), await newest({ pruneOldGenerations: true, yes: true })]).toEqual([0, 1, 2, 3]);
  });
});

describe("ember keys rotate --tokens (the command)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("needs no admin token alone, and refuses flags that do not go together", async () => {
    await expect(main(["keys", "rotate", "--tokens", "--files", "--emergency", "--yes"])).rejects.toThrow(/--emergency goes with --jwt alone/);
    await expect(main(["keys", "rotate", "--tokens", "--jwt", "--emergency", "--yes"])).rejects.toThrow(/--emergency goes with --jwt alone/);
    await expect(main(["keys", "rotate", "--tokens", "--emergency", "--resume"])).rejects.toThrow(/--resume finishes an emergency rotation/);
    await expect(main(["keys", "status", "--tokens"])).rejects.toThrow(/takes no --tokens/);

    const project = sampleProject("token-keys-command");
    const cwd = process.cwd();
    try {
      process.chdir(project.root);
      vi.stubEnv("EMBER_ADMIN_TOKEN", "");
      vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "acct");
      vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
      vi.spyOn(console, "log").mockImplementation(() => {});
      const calls: string[] = [];
      vi.stubGlobal("fetch", async (u: URL | string, init?: RequestInit) => {
        const url = new URL(String(u));
        calls.push(`${init?.method ?? "GET"} ${url.hostname}${url.pathname.replace(/^.*\/scripts/, "")}`);
        return Response.json({ success: true, errors: [], result: init?.method === "PUT" ? null : [{ name: S, type: "secret_text" }] });
      });
      await expect(main(["keys", "rotate", "--tokens", "--files", "--env", "prod"])).rejects.toThrow(/needs the project's admin token/);
      expect(calls).toEqual([]);
      expect(await main(["keys", "rotate", "--tokens", "--env", "prod"])).toBe(0);
      expect(calls.map((c) => c.split(" ")[0])).toEqual(["GET", "PUT"]);
      expect(calls.every((c) => c.includes("api.cloudflare.com"))).toBe(true);
    } finally {
      process.chdir(cwd);
      cleanup(project);
    }
  });
});

describe("ember deploy and the token key", () => {
  const root = join(TMP, `token-keys-deploy-${process.pid}`);
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const CODE = "export default { fetch() { return new Response('ok') } }";
  const prebuilt: NonNullable<DeployOptions["prebuilt"]> = {
    build: { code: CODE, entry: "entry.mjs", outFile: "index.js", bytes: CODE.length, sha256: "f".repeat(64), auth: null },
    hasCrons: false,
    schemaVersion: "a".repeat(64),
  };
  mkdirSync(root, { recursive: true });
  const config = validateConfig({ project: "chat", compatibilityDate: "2026-10-01", environments: { prod: {}, staging: {} } });
  writeFileSync(join(root, "ember.json"), JSON.stringify(config));
  const project = projectFrom(root, config);
  const setup = () => {
    const cf = fakeAccount({ namespaces: true, versions: true });
    const lines: string[] = [];
    const run = (env = "prod", o: Partial<DeployOptions> = {}) => deploy(project, { env, token: "t", accountId: "acc", fetch: cf.fetchImpl, prebuilt, registry: false, log: (l) => lines.push(l), ...o });
    /** The token keys that the last upload carried. */
    const sent = () => (cf.calls.findLast((c) => c.metadata)!.metadata.bindings as Array<{ type: string; name: string; text?: string }>).filter((b) => b.name.startsWith(S));
    return { cf, lines, run, sent };
  };

  it("generates it on the first deploy, one per environment, keeps it on the next ones, and never prints it", async () => {
    const { cf, lines, run, sent } = setup();
    await run();
    const [first, ...more] = sent();
    expect(more).toEqual([]);
    expect(first).toMatchObject({ type: "secret_text", name: S, text: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
    await run();
    expect(sent()).toEqual([]);
    expect(cf.secretsOf("ember-chat-prod").get(S)).toBe(first!.text);
    await run("staging");
    expect(sent()).toHaveLength(1);
    expect(sent()[0]!.text).not.toBe(first!.text);
    expect(lines.join("\n")).not.toContain(first!.text!);
  });

  it("an environment deployed before this one gets it; any generation bound counts, one set by hand too", async () => {
    for (const [bound, generated] of [[[], 1], [[S], 0], [[`${S}_R4`], 0]] as const) {
      const { cf, run, sent } = setup();
      await run();
      const secrets = cf.secretsOf("ember-chat-prod");
      secrets.delete(S);
      for (const name of bound) secrets.set(name, "by hand");
      await run();
      expect(sent(), String(bound)).toHaveLength(generated);
      for (const name of bound) expect(secrets.get(name)).toBe("by hand");
    }
  });

  it("warns about a bound name that makes ctx.tokens throw, and says how to delete it", async () => {
    const { cf, lines, run } = setup();
    await run();
    expect(lines.join("\n")).not.toContain("is not a valid name");
    cf.secretsOf("ember-chat-prod").set(`${S}_R0`, "by hand");
    await run();
    expect(lines.join("\n")).toContain(`warning: ${S}_R0 is not a valid name`);
    expect(lines.join("\n")).toContain(`bunx wrangler secret delete ${S}_R0 --name ember-chat-prod`);
  });
});
