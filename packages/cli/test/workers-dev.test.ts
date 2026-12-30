// `"workersDev": "admin"` in ember.json (#1044): the deploy tells the Worker its workers.dev host, on which only the operators' API answers
// (runtime `admin-host.ts`), and asks the Worker there; what clients use has to be another address.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadProject, validateConfig, workersDevAdminOnly } from "../src/config.ts";
import { deploy, type DeployOptions } from "../src/deploy/index.ts";
import { D1Registry } from "../src/registry.ts";
import { fakeAccount } from "./fake-account.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `workers-dev-${process.pid}`);
mkdirSync(root, { recursive: true });
afterAll(() => rmSync(root, { recursive: true, force: true }));
const HOST = "ember-app-prod.acme.workers.dev";
const base = { project: "app", account: "acc", compatibilityDate: "2026-10-01", environments: { prod: {} } };
let n = 0;

function setup(config: object, o: { auth?: boolean; runtime?: object; cf?: ReturnType<typeof fakeAccount> } = {}) {
  const cf = o.cf ?? fakeAccount({ versions: true });
  const dir = join(root, `p${n++}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ember.json"), JSON.stringify({ ...base, ...config }));
  if (o.runtime) {
    mkdirSync(join(dir, "node_modules/@freecorps/ember-runtime"), { recursive: true });
    writeFileSync(join(dir, "node_modules/@freecorps/ember-runtime/package.json"), JSON.stringify({ name: "@freecorps/ember-runtime", version: "0.12.4", ...o.runtime }));
  }
  const project = loadProject(dir);
  /** What was asked of the Worker itself, not of Cloudflare. */
  const asked: string[] = [];
  const flags = { noSubdomain: false, off: false };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/scripts/ember-app-prod/subdomain") && (init?.method ?? "GET") === "GET") return Response.json({ success: true, errors: [], result: { enabled: !flags.off, previews_enabled: false } });
    if (flags.noSubdomain && url.pathname.endsWith("/workers/subdomain")) return Response.json({ success: false, errors: [{ code: 10007, message: "no subdomain" }], result: null }, { status: 404 });
    // The bucket's rules and notifications are deploy-files.test.ts's.
    if (/\/r2\/buckets\/[^/]+\/|\/event_notifications\//.test(url.pathname)) return Response.json({ success: true, errors: [], result: {} });
    if (url.hostname === "api.cloudflare.com") return cf.fetchImpl(input, init);
    asked.push(`${url.host}${url.pathname}`);
    if (url.pathname === "/api/auth/jwks" || url.pathname === "/api/_ember/keys/rotate-emergency") return Response.json({ keys: [{ kid: "k1", kty: "OKP", crv: "Ed25519", x: "AAAA" }] });
    return Response.json({ ok: true, features: [], value: {} });
  }) as typeof fetch;
  const lines: string[] = [];
  const code = "export default {}";
  const go = (extra: Partial<DeployOptions> = {}) =>
    deploy(project, {
      env: "prod", token: "t", adminToken: "admin", fetch: fetchImpl, registry: false, log: (l) => lines.push(l), interactive: false, sleep: async () => {},
      prebuilt: { build: { code, entry: "e", outFile: "index.js", bytes: code.length, sha256: "f".repeat(64), auth: o.auth ? { kind: "local", project: "app", syncShard: "global:main" } : null }, hasCrons: false, schemaVersion: "1".repeat(64), schema: { version: "1".repeat(64), tables: { notes: { indexes: [], e2ee: {} } } } as never },
      ...extra,
    });
  const vars = () => Object.fromEntries((cf.calls.findLast((c) => c.metadata)!.metadata.bindings as Array<{ type: string; name: string; text?: string }>).filter((b) => b.type === "plain_text").map((b) => [b.name, b.text]));
  return { cf, go, lines, asked, flags, vars, writes: () => cf.calls.filter((c) => c.method !== "GET").length };
}

describe('"workersDev"', () => {
  it("takes \"public\" or \"admin\", and an environment's own value wins", () => {
    for (const bad of ["off", false, true, null]) {
      expect(() => validateConfig({ ...base, workersDev: bad })).toThrow(/"workersDev" must be "public" or "admin"/);
      expect(() => validateConfig({ ...base, environments: { prod: { workersDev: bad } } })).toThrow("environments.prod.workersDev must be");
    }
    const project = { config: validateConfig({ ...base, workersDev: "admin", environments: { prod: {}, preview: { workersDev: "public" } } }) } as never;
    expect(["prod", "preview", "preview-x"].map((e) => workersDevAdminOnly(project, e))).toEqual([true, false, false]);
  });

  it("the Worker gets its exact host, the route stays on, and files' URLs do not name it; without the setting nothing changes", async () => {
    const admin = setup({ workersDev: "admin", resources: { files: true } });
    const r = await admin.go();
    expect(admin.vars()).toMatchObject({ EMBER_ADMIN_HOST: HOST });
    expect(admin.vars()).not.toHaveProperty("EMBER_PUBLIC_URL");
    expect(r.url).toBe(`https://${HOST}`);
    expect(admin.lines.join("\n")).toContain(`https://${HOST} answers only /api/_ember/*`);
    const open = setup({ resources: { files: true } });
    await open.go();
    expect(open.vars()).toMatchObject({ EMBER_PUBLIC_URL: `https://${HOST}` });
    expect(open.vars()).not.toHaveProperty("EMBER_ADMIN_HOST");
  });

  it("the deploy asks the Worker at that address, not at auth.url, whose server may pass on only what clients call; the keys that it embeds come from there too", async () => {
    const t = setup({ workersDev: "admin", auth: { url: "https://app.example.com" } }, { auth: true });
    await t.go();
    expect(t.vars()).toMatchObject({ EMBER_AUTH_URL: "https://app.example.com" });
    await t.go();
    const hosts = (admin: boolean) => [...new Set(t.asked.filter((x) => x.includes("/api/_ember/") === admin).map((x) => x.split("/")[0]))];
    expect(hosts(true)).toEqual([HOST]);
    expect(hosts(false)).toEqual([]);
    // Off until this deploy turns it on: only auth.url can answer before that.
    t.asked.length = 0;
    t.flags.off = true;
    await t.go();
    expect(hosts(true)).toContain("app.example.com");
  });

  it("is refused before anything is uploaded when clients would have no address, or the setting could not take effect", async () => {
    const refused = async (t: ReturnType<typeof setup>, message: RegExp) => {
      await expect(t.go()).rejects.toThrow(message);
      expect(t.writes()).toBe(0);
    };
    await refused(setup({ workersDev: "admin" }, { auth: true }), /set auth\.url to the address clients use/);
    for (const url of [`https://${HOST}/`, `https://${HOST}.`]) await refused(setup({ workersDev: "admin", auth: { url } }, { auth: true }), /set auth\.url to the address clients use/);
    await refused(setup({ workersDev: "admin" }, { runtime: { ember: { coldRows: 1 } } }), /needs a newer @freecorps\/ember-runtime/);
    const t = setup({ workersDev: "admin" });
    t.flags.noSubdomain = true;
    await refused(t, /subdomain could not be read/);
    const preview = setup({ workersDev: "admin", auth: { url: "https://app.example.com" }, environments: { prod: {}, preview: {} } }, { auth: true });
    await expect(preview.go({ env: "preview-x" })).rejects.toThrow('set environments.preview.workersDev to "public"');
  });

  it("is refused while another project in service signs in at that address by this one's name, and no more once its auth.from is a URL", async () => {
    const t = setup({ workersDev: "admin", auth: { url: "https://app.example.com" } }, { auth: true });
    const registry = await D1Registry.open(t.cf.client, "reg");
    const link = (project: string, identity: string, url: string) => registry.exec("INSERT INTO auth_links (project, env, identity_project, identity_url, created_at) VALUES (?, 'prod', ?, ?, 0)", project, identity, url);
    const site = setup({ project: "site" }, { cf: t.cf });
    await site.go({ registry });
    await link("gone", "app/prod", `https://${HOST}`);
    await link("other", "id/prod", "https://ember-id-prod.acme.workers.dev");
    await registry.exec("INSERT OR REPLACE INTO auth_links (project, env, identity_project, identity_url, created_at) VALUES ('site', 'prod', 'app/prod', ?, 0)", `https://${HOST}`);
    await expect(t.go({ registry })).rejects.toThrow(/would end the sign-in of site\/prod: .* Set auth\.from to https:\/\/app\.example\.com there/);
    expect(t.cf.calls.some((c) => c.metadata && c.path.includes("ember-app-prod"))).toBe(false);
    await site.go({ registry });
    await t.go({ registry });
    expect(t.vars()).toMatchObject({ EMBER_ADMIN_HOST: HOST });
  });
});
