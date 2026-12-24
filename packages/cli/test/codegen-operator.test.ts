// `fromAuth(claim, { operator })` in codegen (docs/design/operator-routing.md §5): the types, what is refused, and that no
// file a client imports says who an operator is.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { codegen } from "../src/codegen/index.ts";
import { loadProject, type Project } from "../src/config.ts";
import { init } from "../src/init.ts";
import { cleanup, TMP } from "./helpers.ts";

const authConfig = (o: { input?: boolean; ttl?: string } = {}) => `import { defineAuth } from "@freecorps/ember-auth";
import { organization } from "@freecorps/ember-auth/plugins";

export default defineAuth({
  emailAndPassword: { enabled: true },
  user: { additionalFields: { platformRole: { type: "string", required: false, input: ${o.input ?? false} } } },
  plugins: [organization()],
  ember: { ${o.ttl ? `jwtTtl: "${o.ttl}", ` : ""}claims: ({ user }) => ({ platformRole: (user as { platformRole?: string }).platformRole, locale: "en", orgRole: "member" }) },
});
`;
const uses = (operator: string) => `import { fromAuth, query } from "./_generated/server";

export const overview = query({ shard: { org: fromAuth("org", { operator: ${operator} }) }, handler: (ctx) => ctx.auth.operator?.value ?? null });
`;
const SCHEMA = `import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: { orders: defineTable({ total: v.number() }) } });
`;
const SECRET = "very-internal-role";
const GOOD = `{ claim: "platformRole", in: ["${SECRET}"], keepClaims: ["locale"] }`;

describe("codegen of operator functions", () => {
  let project: Project;
  const write = (auth: string, fn: string) => {
    writeFileSync(join(project.dir, "auth.config.ts"), auth);
    writeFileSync(join(project.dir, "staff.ts"), fn);
  };
  const run = (auth: string, fn: string, check = false) => (write(auth, fn), codegen(project, { check }));
  beforeAll(() => {
    const dir = join(TMP, `codegen-operator-${process.pid}`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    init({ dir, project: "chat", auth: true, force: true });
    project = loadProject(dir);
    writeFileSync(join(project.dir, "schema.ts"), SCHEMA);
  });
  afterAll(() => cleanup(project));

  it("types and checks it, and the client's files keep the route without the operators", async () => {
    await run(authConfig(), uses(GOOD));
    const r = await run(authConfig(), uses(GOOD), true);
    expect(r.contracts.get("staff:overview")).toBe(`Query<{}, string | true | null, never> & OnClaimShard<"org", "org">`);
    const api = readFileSync(join(project.generatedDir, "api.js"), "utf8");
    expect(api).toContain('"fromClaim":"org"');
    for (const f of readdirSync(project.generatedDir).filter((f) => /^api\./.test(f))) expect(readFileSync(join(project.generatedDir, f), "utf8"), f).not.toContain(SECRET);
  });

  it("refuses to keep the claim of the shard or a role of the caller's own organization", async () => {
    for (const claim of ["org", "orgRole"]) await expect(run(authConfig(), uses(`{ claim: "platformRole", in: ["${SECRET}"], keepClaims: ["${claim}"] }`))).rejects.toThrow(/keepClaims/);
  });

  it("refuses a claim that a user writes, and tokens that live longer than an hour", async () => {
    await expect(run(authConfig({ input: true }), uses(GOOD))).rejects.toThrow(/staff:overview: a user can give themselves the platformRole claim/);
    await expect(run(authConfig({ ttl: "2h" }), uses(GOOD))).rejects.toThrow(/at most one hour/);
  });
});
