// E2EE in the dashboard, in real Chromium (PR 8, docs/design/e2ee.md §9.2 `apps/dashboard`): the Data Browser badges
// sealed documents `🔒 E2EE (scope · epoch · alg)` and never shows their ciphertext, its editor keeps the envelope and
// refuses an encrypted field (or an `_e2ee` / `_bi_*`) in clear, a `required` table cannot get a new document from
// here, and the `e2eeComponent` screen renders read-only. The project is the usual fake, with an `.e2ee()` table and the
// e2ee screen on top, in the resolved form `GET dashboards` serves (the real spec and the runtime's refusals are tested on workerd: packages/e2ee/test/workerd).
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import { build } from "esbuild";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDashboard, type DashboardEnv } from "../../src/worker.ts";
import { seeded } from "../helpers.ts";
import { fakeProject } from "./fake-project.ts";

const here = dirname(fileURLToPath(import.meta.url));
const executable = (() => {
  try {
    return chromium.executablePath();
  } catch {
    return "";
  }
})();
const hasBrowser = !!executable && existsSync(executable);
if (!hasBrowser && process.env.EMBER_REQUIRE_BROWSER === "1") throw new Error(`EMBER_REQUIRE_BROWSER is set but playwright-core finds no Chromium (${executable || "no executable path"})`);

const HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Ember Dashboard</title><link rel="stylesheet" href="/app.css" /></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>`;
const CT = "Q0lQSEVSVEVYVENJUEhFUlRFWFRDSVBIRVJURVhU"; // base64 of "CIPHERTEXTCIPHERTEXTCIPHERTEXT": must never show
const ENVELOPE = { __e2ee: 1, alg: "aes-256-gcm", scope: "org:acme", epoch: 3, wkm: "scope-aes-gcm", wk: { $bytes: "d2t3a3drd2t3aw==" }, iv: { $bytes: "aXZpdml2aXZpdml2" }, ct: { $bytes: CT }, kc: { $bytes: "a2Nrc2tja2NrY2tja2Nr" } };
const VAULT = {
  name: "vault",
  document: { kind: "object", fields: { owner: { shape: { kind: "string" }, optional: false }, folder: { shape: { kind: "string" }, optional: true }, secret: { shape: { kind: "string" }, optional: true }, letter: { shape: { kind: "blob" }, optional: true } } },
  indexes: [],
  shard: null,
  e2ee: { mode: "optional", scope: "org", fields: ["secret", "letter"], wkms: ["scope-aes-gcm"], blindIndexes: ["secret"] },
  sql: { table: "vault", columns: ["_rowid", "_id", "_creationTime", "owner", "folder", "secret", "_e2ee", "_bi_secret", "_json"] },
};
const LEDGER = { ...VAULT, name: "ledger", e2ee: { ...VAULT.e2ee, mode: "required" } };
const LETTER = { id: `_storage_${"1".padStart(26, "0")}`, size: 5000 };
const ROWS = [
  { _id: "vault_1", _creationTime: 1, owner: "ana", folder: "inbox", _e2ee: ENVELOPE, _bi_secret: "QkxJTkRJTkRFWEJMSU5ESQ", letter: LETTER },
  { _id: "vault_2", _creationTime: 2, owner: "bo", secret: "plain-and-visible", letter: { ...LETTER, size: 7 } },
];
const q = (fn: string) => fn;
const E2EE_SPEC = {
  key: "e2ee",
  component: "e2ee",
  label: "E2EE",
  icon: "shield",
  description: "Read-only state of end-to-end encryption on this shard. The server's own reading, never a key: only a client's verifier authenticates a chain.",
  scope: "shard",
  tabs: [
    {
      id: "chains",
      label: "Chains",
      blocks: [
        { kind: "stats", id: "overview", query: q("@e2ee/dashboard:overview"), items: [{ label: "Orgs", path: "orgs", format: "number" }, { label: "Scopes (epochs)", path: "scopes", format: "number" }, { label: "Migration jobs", path: "migrationJobs", format: "number" }] },
        {
          kind: "table",
          id: "chains",
          filters: [],
          query: q("@e2ee/dashboard:chains"),
          rowKey: "_id",
          columns: [
            { label: "Org", path: "orgId", format: "code" },
            { label: "Head seq", path: "seq", format: "number" },
            { label: "Head", path: "head", format: "code" },
            { label: "E2EE", path: "enabled", format: "boolean" },
            { label: "Suite", path: "suite", format: "badge" },
          ],
        },
      ],
    },
    { id: "kt", label: "Key Transparency", blocks: [{ kind: "table", id: "logs", filters: [], query: q("@e2ee/dashboard:kt"), rowKey: "_id", columns: [{ label: "Log", path: "logId", format: "code" }, { label: "Tree size", path: "treeSize", format: "number" }] }] },
    { id: "migrations", label: "Migrations", blocks: [{ kind: "table", id: "jobs", filters: [], query: q("@e2ee/dashboard:migrations"), rowKey: "_id", columns: [{ label: "Kind", path: "kind", format: "badge" }, { label: "State", path: "state", format: "badge" }] }] },
  ],
  functions: Object.fromEntries(["overview", "chains", "kt", "migrations"].map((n) => [`@e2ee/dashboard:${n}`, { type: "query", args: { kind: "object", fields: {} } }])),
};

/** The usual fake project with an `.e2ee()` table and the e2ee screen in front. */
function e2eeProject() {
  const base = fakeProject();
  const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
  const json = (b: unknown, status = 200) => Response.json(b, { status });
  const svc = {
    fetch: async (r: Request | string) => {
      const req = r as Request;
      const url = new URL(req.url);
      const p = url.pathname.replace("/api/_ember/", "");
      if (p === "schema") {
        const s = (await (await base.svc.fetch(req.clone())).json()) as { tables: unknown[] };
        return json({ ...s, tables: [...s.tables, VAULT, LEDGER] });
      }
      if (p === "data" && !url.searchParams.get("table")) {
        const d = (await (await base.svc.fetch(req.clone())).json()) as { tables: unknown[] };
        return json({ ...d, tables: [...d.tables, { name: "vault", rows: 2, kind: "schema" }, { name: "ledger", rows: 2, kind: "schema" }] });
      }
      if (p === "data/list" && (url.searchParams.get("table") === "vault" || url.searchParams.get("table") === "ledger")) {
        const id = url.searchParams.get("id");
        return json({ ok: true, value: { page: id ? ROWS.filter((x) => x._id === id) : ROWS, isDone: true, continueCursor: "" } });
      }
      if (req.method === "POST" && p.startsWith("data/")) {
        const body = (await req.clone().json()) as Record<string, unknown>;
        if (body.table === "vault") {
          posts.push({ path: p, body });
          return json({ ok: true, value: { _id: body.id, _creationTime: 1, ...(body.doc as object) } });
        }
      }
      if (p === "dashboards") {
        const d = (await (await base.svc.fetch(req.clone())).json()) as { dashboards: unknown[] };
        return json({ ...d, dashboards: [...d.dashboards, E2EE_SPEC] });
      }
      if (p === "dashboards/query" && url.searchParams.get("dashboard") === "e2ee") {
        const fn = url.searchParams.get("fn");
        const value =
          fn === "@e2ee/dashboard:overview"
            ? { orgs: 1, scopes: 2, migrationJobs: 0 }
            : fn === "@e2ee/dashboard:chains"
              ? [{ _id: "os_1", orgId: "acme", seq: 7, head: "0a1b2c3d4e5f6071", enabled: true, suite: "pq-hybrid" }]
              : fn === "@e2ee/dashboard:kt"
                ? [{ _id: "kl_1", logId: "org", treeSize: 12 }]
                : [];
        return json({ ok: true, value, ms: 1, type: "query" });
      }
      return base.svc.fetch(req);
    },
  };
  return { svc, posts };
}

describe.skipIf(!hasBrowser)("E2EE in the dashboard (Chromium)", () => {
  let server: Server;
  let browser: Browser;
  let origin = "";
  const project = e2eeProject();
  const reg = seeded();
  let env: DashboardEnv;

  beforeAll(async () => {
    reg.db.exec("INSERT INTO shards VALUES ('chat', 'prod', 'global:main', 'global', 'main', 'abc', 2048, 1, 1)");
    const spa = await build({ entryPoints: [join(here, "../../src/app/main.tsx")], bundle: true, write: false, format: "esm", platform: "browser", target: "es2022", jsx: "automatic", minify: true, conditions: ["@freecorps/ember-source", "module"], define: { "process.env.NODE_ENV": '"production"' }, logLevel: "silent" });
    const app = createDashboard({ html: HTML, js: spa.outputFiles[0]!.text, css: readFileSync(join(here, "../../src/app/style.css"), "utf8") });
    env = { DASHBOARD_TOKEN: "admin-token-for-tests", REGISTRY: reg.binding, EMBER_ADMIN_TOKEN: "proj-admin", EMBER_SERVICES: JSON.stringify({ "ember-chat-prod": "EMBER_SVC_0" }), EMBER_SVC_0: project.svc };
    server = createServer(async (rq, rs) => {
      const chunks: Buffer[] = [];
      for await (const c of rq) chunks.push(c as Buffer);
      const headers = new Headers();
      for (const [k, v] of Object.entries(rq.headers)) if (typeof v === "string") headers.set(k, v);
      const method = rq.method ?? "GET";
      const res = await app.fetch(new Request(`${origin}${rq.url}`, { method, headers, ...(method !== "GET" && method !== "HEAD" ? { body: Buffer.concat(chunks) } : {}) }), env);
      rs.writeHead(res.status, Object.fromEntries(res.headers));
      rs.end(Buffer.from(await res.arrayBuffer()));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browser = await chromium.launch({ headless: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    server?.close();
  });

  const open = async (hash: string) => {
    const ctx = await browser.newContext({ viewport: { width: 1360, height: 860 } });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8_000);
    const problems: string[] = [];
    page.on("pageerror", (e) => problems.push(String(e)));
    page.on("console", (m) => {
      if (m.type() === "error" && !/the server responded with a status of (4|5)\d\d/.test(m.text())) problems.push(m.text());
    });
    await page.goto(`${origin}/${hash}`);
    await page.getByLabel("Dashboard token").fill("admin-token-for-tests");
    await page.getByRole("button", { name: "Continue" }).click();
    await page.locator(".topbar .who").waitFor();
    return { page, problems, close: () => ctx.close() };
  };

  it("Data Browser: the 🔒 badge, no ciphertext on screen, editing keeps the envelope and refuses encrypted fields", async () => {
    const { page, problems, close } = await open("#/p/chat/prod/data/global%3Amain/vault");
    const t = page.getByRole("table", { name: "vault rows" });
    await t.waitFor();
    await page.locator(".toolbar .badge", { hasText: "🔒 E2EE" }).waitFor();
    await t.getByText("🔒 E2EE (org:acme · 3 · aes-256-gcm)").waitFor();
    await t.getByText("blind index").waitFor();
    // The plaintext document of the mixed table is shown as it is.
    await t.getByText("plain-and-visible").waitFor();
    expect(await page.content()).not.toContain(CT);
    // An encrypted body says so, and is not loaded; the one in clear beside it is a body as any other.
    await t.getByText(/^🔒 blob · /).waitFor();
    await t.getByText(/^blob · 7/).waitFor();

    // The sealed document: its summary, never the ciphertext.
    await t.getByText("ana").click();
    const dialog = page.getByRole("dialog");
    await dialog.getByText("Encrypted fields (secret, letter) are not readable here.").waitFor();
    const shown = await dialog.locator("pre").first().textContent();
    expect(shown).toContain('"encrypted": true');
    expect(shown).not.toContain(CT);
    await dialog.getByText(/encrypted: not readable here/).waitFor();
    expect(await dialog.getByRole("button", { name: "Load the body of letter" }).count()).toBe(0);
    // The editor holds only the clear fields; an encrypted field (or _e2ee / _bi_*) in clear is refused before sending.
    await dialog.getByRole("button", { name: "Edit" }).click();
    const editor = page.getByLabel("Document JSON");
    const initial = JSON.parse(await editor.inputValue()) as Record<string, unknown>;
    expect(initial).toEqual({ owner: "ana", folder: "inbox" });
    await editor.fill(JSON.stringify({ owner: "ana", folder: "inbox", secret: "typed in clear" }));
    await page.getByText("secret is encrypted in this document").waitFor();
    expect(await page.getByRole("button", { name: "Save" }).isDisabled()).toBe(true);
    await editor.fill(JSON.stringify({ owner: "ana", folder: "archive", _e2ee: { forged: 1 } }));
    await page.getByText("_e2ee cannot be edited here").waitFor();
    expect(await page.getByRole("button", { name: "Save" }).isDisabled()).toBe(true);
    // A clear field alone: saved with the envelope and the blind index exactly as stored.
    await editor.fill(JSON.stringify({ owner: "ana", folder: "archive" }));
    await page.getByRole("button", { name: "Save" }).click();
    await page.getByText("Saved vault_1").waitFor();
    const sent = project.posts.at(-1)!;
    expect(sent.path).toBe("data/replace");
    expect(sent.body.doc).toEqual({ owner: "ana", folder: "archive", _e2ee: ENVELOPE, _bi_secret: ROWS[0]!._bi_secret, letter: LETTER });
    expect(problems).toEqual([]);
    await close();
  });

  it("a required table gets no new document from the dashboard", async () => {
    const { page, problems, close } = await open("#/p/chat/prod/data/global%3Amain/ledger");
    await page.getByRole("table", { name: "ledger rows" }).waitFor();
    expect(await page.getByRole("button", { name: "New document" }).isDisabled()).toBe(true);
    expect(problems).toEqual([]);
    await close();
  });

  it("the e2eeComponent screen: read-only state, no action", async () => {
    const { page, problems, close } = await open("#/p/chat/prod/components/global%3Amain");
    await page.getByRole("table", { name: "Components with screens" }).getByText("E2EE", { exact: true }).click();
    await page.getByRole("heading", { name: "E2EE" }).waitFor();
    expect(page.url()).toContain("/components/global%3Amain/e2ee");
    await page.getByText("only a client's verifier authenticates a chain", { exact: false }).first().waitFor();
    await page.locator(".stat", { hasText: "Orgs" }).getByText("1").waitFor();
    const chains = page.getByRole("table").filter({ hasText: "0a1b2c3d4e5f6071" });
    await chains.getByText("pq-hybrid").waitFor();
    await page.getByRole("tab", { name: "Key Transparency" }).click();
    await page.getByRole("table").getByText("12").waitFor();
    await page.getByRole("tab", { name: "Migrations" }).click();
    // Read-only: no write control anywhere on the screen.
    expect(await page.locator("main button.primary, main button.danger, main button.danger-text").count()).toBe(0);
    expect(problems).toEqual([]);
    await close();
  });
});
