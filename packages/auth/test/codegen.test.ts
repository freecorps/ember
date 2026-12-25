import { env, runInDurableObject } from "cloudflare:test";
import { stripe } from "@better-auth/stripe";
import { admin, jwt, organization, twoFactor, username } from "better-auth/plugins";
import { createTableDdl, defineSchema, defineTable, v, withReplicas } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { MAX_REPLICA_INDEXES, replicaColumns } from "../src/codegen.ts";
import {
  assertNoReservedTables,
  authReplicaSpec,
  authReplicaTables,
  authSchemaSQL,
  codegenOptions,
  replicaJournalDDL,
  replicaJournalDropDDL,
  REPLICA_JOURNAL_TABLE,
  REPLICATED_MODELS,
  authTablesManifest,
  AuthMigrationError,
  defineAuth,
  migrate,
  planMigration,
  resolveAuthConfig,
  resolveAuthOptions,
  tableSpecs,
} from "../src/index.ts";
import config from "./auth.config.ts";

describe("defineAuth / resolveAuthOptions", () => {
  it("the function form is called with the env it is resolved for; codegen calls it with an empty one", () => {
    const seen: unknown[] = [];
    const cfg = defineAuth((e) => {
      seen.push(e);
      return { appName: typeof e.APP === "string" ? e.APP : "none", emailAndPassword: { enabled: true } };
    });
    expect(resolveAuthConfig(cfg, { APP: "acme" })).toMatchObject({ appName: "acme", __emberAuth: true });
    expect(authTablesManifest(cfg, { project: "acme" }).map((t) => t.model)).toEqual(expect.arrayContaining(["user", "session", "account"]));
    expect(seen).toEqual([{ APP: "acme" }, {}]);
    expect(() => resolveAuthConfig(defineAuth(() => ({ secret: "x" }) as never), {})).toThrow(/managed by Ember/);
    // The value form is returned as is.
    const value = defineAuth({ appName: "v" });
    expect(resolveAuthConfig(value, { APP: "acme" })).toBe(value);
  });

  it("rejects options Ember manages", () => {
    expect(() => defineAuth({ secret: "x" } as never)).toThrow(/managed by Ember/);
    expect(() => defineAuth({ database: {} } as never)).toThrow(/managed by Ember/);
    expect(() => resolveAuthOptions(defineAuth({ plugins: [jwt()] }), { project: "p" })).toThrow(/jwt\(\) plugin/);
    expect(() => resolveAuthOptions(defineAuth({}), { project: "Bad Name" })).toThrow(/project name/);
  });

  it("injects jwt + bearer, cookie prefix, cookie cache and database rate limits", () => {
    const o = resolveAuthOptions(resolveAuthConfig(config, {}), { project: "acme" });
    expect(o.plugins!.map((p) => p.id)).toEqual(expect.arrayContaining(["jwt", "bearer", "organization", "two-factor", "api-key"]));
    expect(o.advanced?.cookiePrefix).toBe("acme");
    expect(o.session?.cookieCache).toMatchObject({ enabled: true, strategy: "compact", maxAge: 300 });
    expect(o.rateLimit?.storage).toBe("database");
    expect("ember" in o).toBe(false);
  });
});

describe("codegen", () => {
  it("authTablesManifest returns read-only auth:* descriptors", () => {
    const m = authTablesManifest(config, { project: "acme" });
    const names = m.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining(["auth:user", "auth:session", "auth:account", "auth:verification", "auth:jwks", "auth:organization", "auth:member", "auth:invitation", "auth:twoFactor", "auth:apikey", "auth:rateLimit"]),
    );
    expect(m.every((t) => t.readOnly && t.idType === "string")).toBe(true);
    const field = (t: string, f: string) => m.find((x) => x.name === t)!.fields.find((x) => x.name === f)!;
    expect(field("auth:account", "password").hidden).toBe(true);
    expect(field("auth:jwks", "privateKey").hidden).toBe(true);
    expect(field("auth:user", "email")).toMatchObject({ type: "string", unique: true, optional: false, hidden: false });
    expect(field("auth:user", "twoFactorEnabled").optional).toBe(true);
    expect(field("auth:member", "userId").references).toBe("auth:user");
    expect(field("auth:session", "activeOrganizationId").optional).toBe(true);
    expect(authSchemaSQL(config).some((s) => s.startsWith(`CREATE TABLE IF NOT EXISTS "jwks"`))).toBe(true);
  });

  it("rejects reserved user table names", () => {
    expect(() => assertNoReservedTables(["messages", "profiles"], config)).not.toThrow();
    expect(() => assertNoReservedTables(["messages", "user"])).toThrow(/reserved for auth: user/);
    expect(() => assertNoReservedTables(["passkey"])).toThrow(/passkey/); // reserved even if the plugin is off
    expect(() => assertNoReservedTables(["auth:anything"])).toThrow(/auth:anything/);
    const renamed = defineAuth({ emailAndPassword: { enabled: true }, user: { modelName: "people" } });
    expect(() => assertNoReservedTables(["people"], renamed)).toThrow(/people/);
  });
});

describe("Auth DO migrations", () => {
  const box = () => env.SQLBOX.get(env.SQLBOX.idFromName(`migrations-${crypto.randomUUID()}`));
  const opts = (c: Parameters<typeof defineAuth>[0]) => resolveAuthOptions(defineAuth(c), { project: "acme" });

  it("user(createdAt) is indexed in the Auth DO (the dashboard's newest-first page), also on a database from before it", async () => {
    await runInDurableObject(box(), (_i, state) => {
      const sql = state.storage.sql;
      const o = opts({ emailAndPassword: { enabled: true } });
      migrate(sql, o);
      const plan = () => sql.exec(`EXPLAIN QUERY PLAN SELECT * FROM "user" ORDER BY "createdAt" DESC LIMIT 50 OFFSET 0`).toArray().map((r) => String(r.detail));
      expect(plan().join(" ")).toMatch(/USING INDEX user_createdAt_idx/);
      expect(plan().join(" ")).not.toMatch(/TEMP B-TREE/);
      // A database created before the index: the next migration adds it, and nothing else.
      sql.exec(`DROP INDEX "user_createdAt_idx"`);
      expect(planMigration(sql, o).statements.filter((x) => !/^CREATE (UNIQUE )?INDEX IF NOT EXISTS/.test(x))).toEqual([]);
      expect(migrate(sql, o)).toContain(`CREATE INDEX IF NOT EXISTS "user_createdAt_idx" ON "user" ("createdAt")`);
      expect(plan().join(" ")).toMatch(/USING INDEX user_createdAt_idx/);
    });
    // Not part of the specs codegen and the org shards' replicas read.
    expect(tableSpecs(opts({ emailAndPassword: { enabled: true } })).find((t) => t.key === "user")!.indexes.map((i) => i.name)).not.toContain("user_createdAt_idx");
  });

  it("rateLimit(lastRequest) is indexed in the Auth DO (Better Auth's prune of expired buckets), also on a database from before it", async () => {
    await runInDurableObject(box(), (_i, state) => {
      const sql = state.storage.sql;
      const o = opts({ emailAndPassword: { enabled: true } });
      migrate(sql, o);
      const plan = () => sql.exec(`EXPLAIN QUERY PLAN DELETE FROM "rateLimit" WHERE "lastRequest" < ?`, Date.now()).toArray().map((r) => String(r.detail));
      expect(plan().join(" ")).toMatch(/USING (COVERING )?INDEX rateLimit_lastRequest_idx/);
      // A database created before the index (every deployed Auth DO): the next migration adds it, and nothing else.
      sql.exec(`DROP INDEX "rateLimit_lastRequest_idx"`);
      expect(plan().join(" ")).not.toMatch(/rateLimit_lastRequest_idx/);
      expect(planMigration(sql, o).statements.filter((x) => !/^CREATE (UNIQUE )?INDEX IF NOT EXISTS/.test(x))).toEqual([]);
      expect(migrate(sql, o)).toContain(`CREATE INDEX IF NOT EXISTS "rateLimit_lastRequest_idx" ON "rateLimit" ("lastRequest")`);
      expect(plan().join(" ")).toMatch(/USING (COVERING )?INDEX rateLimit_lastRequest_idx/);
    });
    expect(tableSpecs(opts({ emailAndPassword: { enabled: true } })).find((t) => t.key === "rateLimit")!.indexes.map((i) => i.name)).not.toContain("rateLimit_lastRequest_idx");
  });

  it("subscription(referenceId) is indexed in the Auth DO (an organization's or a user's subscriptions), also on a database from before it", async () => {
    await runInDurableObject(box(), (_i, state) => {
      const sql = state.storage.sql;
      const o = opts({ plugins: [stripe({ stripeClient: {} as never, stripeWebhookSecret: "synthetic", subscription: { enabled: true, plans: [] } })] });
      migrate(sql, o);
      const plan = () => sql.exec(`EXPLAIN QUERY PLAN SELECT COUNT(*) FROM "subscription" WHERE "referenceId" = ?`, "x").toArray().map((r) => String(r.detail)).join(" ");
      expect(plan()).toMatch(/USING (COVERING )?INDEX subscription_referenceId_idx/);
      sql.exec(`DROP INDEX "subscription_referenceId_idx"`);
      expect(plan()).toMatch(/SCAN/);
      expect(planMigration(sql, o).statements.filter((x) => !/^CREATE (UNIQUE )?INDEX IF NOT EXISTS/.test(x))).toEqual([]);
      expect(migrate(sql, o)).toContain(`CREATE INDEX IF NOT EXISTS "subscription_referenceId_idx" ON "subscription" ("referenceId")`);
    });
  });

  it("adds tables and columns when plugins are added, idempotently", async () => {
    await runInDurableObject(box(), (_i, state) => {
      const sql = state.storage.sql;
      migrate(sql, opts({ emailAndPassword: { enabled: true } }));
      sql.exec(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u1', 'A', 'a@x', 0, '2026-01-01', '2026-01-01')`);
      const next = opts({ emailAndPassword: { enabled: true }, plugins: [twoFactor(), admin(), username()] });
      const applied = migrate(sql, next);
      expect(applied.some((s) => s.startsWith(`CREATE TABLE IF NOT EXISTS "twoFactor"`))).toBe(true);
      expect(applied).toEqual(expect.arrayContaining([expect.stringMatching(/ALTER TABLE "user" ADD COLUMN "twoFactorEnabled" INTEGER DEFAULT 0/)]));
      expect(applied).toEqual(expect.arrayContaining([expect.stringMatching(/ALTER TABLE "session" ADD COLUMN "impersonatedBy"/)]));
      // UNIQUE on an added column becomes a unique index.
      expect(applied).toEqual(expect.arrayContaining([expect.stringMatching(/CREATE UNIQUE INDEX IF NOT EXISTS "user_username_unique"/)]));
      // Existing data survives; second run adds nothing.
      expect(sql.exec(`SELECT email, twoFactorEnabled FROM "user"`).toArray()).toEqual([{ email: "a@x", twoFactorEnabled: 0 }]);
      expect(planMigration(sql, next).statements.filter((s) => !s.startsWith("CREATE"))).toEqual([]);
      sql.exec(`UPDATE "user" SET username = 'a' WHERE id = 'u1'`);
      sql.exec(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u2', 'B', 'b@x', 0, '2026-01-01', '2026-01-01')`);
      expect(() => sql.exec(`UPDATE "user" SET username = 'a' WHERE id = 'u2'`)).toThrow(/UNIQUE/);
    });
  });

  it("refuses destructive changes and changes nothing", async () => {
    await runInDurableObject(box(), (_i, state) => {
      const sql = state.storage.sql;
      const base = { emailAndPassword: { enabled: true }, user: { additionalFields: { age: { type: "number" as const, required: false } } } };
      migrate(sql, opts(base));
      sql.exec(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u1', 'A', 'a@x', 0, '2026-01-01', '2026-01-01')`);
      // type change
      expect(() => migrate(sql, opts({ ...base, user: { additionalFields: { age: { type: "string" as const, required: false } } } }))).toThrow(AuthMigrationError);
      // new required column without default on a non-empty table
      expect(() => migrate(sql, opts({ ...base, user: { additionalFields: { age: { type: "number" as const, required: false }, plan: { type: "string" as const, required: true } } } }))).toThrow(
        /new required column without a default/,
      );
      // ...but with a literal default it is additive
      const ok = migrate(sql, opts({ ...base, user: { additionalFields: { age: { type: "number" as const, required: false }, plan: { type: "string" as const, required: true, defaultValue: "free" } } } }));
      expect(ok).toEqual(expect.arrayContaining([`ALTER TABLE "user" ADD COLUMN "plan" TEXT DEFAULT 'free'`]));
      expect(sql.exec(`SELECT plan FROM "user"`).toArray()).toEqual([{ plan: "free" }]);
      // removing a NOT NULL column
      expect(() => migrate(sql, opts({ emailAndPassword: { enabled: true }, user: { fields: { email: "mail" } } }))).toThrow(/NOT NULL column removed/);
      expect(sql.exec(`SELECT count(*) AS n FROM "user"`).one()).toEqual({ n: 1 });
    });
  });

  it("the Auth DO migrates on boot and records the schema fingerprint", async () => {
    const stub = env.AUTH.get(env.AUTH.idFromName(`boot-${crypto.randomUUID()}`));
    const s = await (stub as unknown as { stats(): Promise<{ migration: string[] }> }).stats();
    expect(s.migration.some((x) => x.startsWith(`CREATE TABLE IF NOT EXISTS "user"`))).toBe(true);
    await runInDurableObject(stub, (_i, state) => {
      // The schema fingerprint, and the jwks rowid mark of #298's recovery (written by every first boot).
      expect(state.storage.sql.exec(`SELECT key FROM "_ember_auth_meta" ORDER BY key`).toArray()).toEqual([{ key: "jwks_rowid" }, { key: "schema" }]);
      // Foreign keys are on in the Auth DO.
      expect(state.storage.sql.exec(`PRAGMA foreign_key_list("session")`).toArray().length).toBe(1);
    });
  });
});

describe("organization replication (PLAN §22 L3)", () => {
  const withOrgs = (replicate: unknown = { organization: true }) =>
    defineAuth({ emailAndPassword: { enabled: true }, plugins: [organization({ teams: { enabled: true } }), twoFactor()], ember: { replicate: replicate as never } });

  it("authReplicaSpec: the org tables and users, visible fields only, indexed by reference / unique / Better Auth index", () => {
    expect(authReplicaSpec(defineAuth({ emailAndPassword: { enabled: true } }))).toBeNull();
    const spec = authReplicaSpec(withOrgs())!;
    expect(spec.shardKind).toBe("org");
    expect(spec.tables.map((t) => t.name)).toEqual(["auth:organization", "auth:member", "auth:invitation", "auth:team", "auth:teamMember", "auth:user"]);
    // The same models the triggers journal, and the journal they write (the runtime reads both from the spec).
    expect(spec.tables.map((t) => t.model)).toEqual(REPLICATED_MODELS.filter((m) => m !== "subscription"));
    expect(spec.journal).toBe(REPLICA_JOURNAL_TABLE);
    const user = spec.tables.find((t) => t.model === "user")!;
    // twoFactor adds `twoFactorEnabled` (visible); secrets live in its own table, which is not replicated.
    expect(user.fields.map((f) => f.name)).toEqual(expect.arrayContaining(["name", "email", "emailVerified", "twoFactorEnabled"]));
    expect(user.indexes).toContainEqual({ name: "by_email", fields: ["email"] });
    const member = spec.tables.find((t) => t.model === "member")!;
    expect(member.indexes).toEqual(expect.arrayContaining([{ name: "by_userId", fields: ["userId"] }, { name: "by_organizationId", fields: ["organizationId"] }]));
    expect(member.columns.createdAt).toEqual({ column: "createdAt", kind: "date" });
    // Hidden fields stay in the Auth DO.
    expect(spec.tables.find((t) => t.model === "team")!.fields.map((f) => f.name)).not.toContain("memberCount");
    expect(authReplicaSpec(withOrgs({ organization: { shard: "tenant" } }))!.shardKind).toBe("tenant");
    expect(authReplicaSpec(withOrgs())!.version).toBe(spec.version);
    expect(authReplicaSpec(withOrgs({ organization: { shard: "tenant" } }))!.version).not.toBe(spec.version);
    // A replicated field added (or removed) changes the fingerprint too: every organization is resynced.
    const withField = defineAuth({
      emailAndPassword: { enabled: true },
      plugins: [organization({ teams: { enabled: true }, schema: { organization: { additionalFields: { plan: { type: "string", required: false } } } } }), twoFactor()],
      ember: { replicate: { organization: true } },
    });
    expect(authReplicaSpec(withField)!.tables[0]!.fields.map((f) => f.name)).toContain("plan");
    expect(authReplicaSpec(withField)!.version).not.toBe(spec.version);
    expect(authReplicaTables(withOrgs())[0]).toEqual({ name: "auth:organization", source: "auth", shardKind: "org", idType: "string", fields: expect.any(Array), indexes: expect.any(Array) });
    expect(() => authReplicaSpec(defineAuth({ ember: { replicate: { organization: true } } }))).toThrow(/organization\(\) plugin/);
    expect(() => authReplicaSpec(withOrgs({ organization: { shard: "global" } }))).toThrow(/shard kind/);
  });

  it("ember.replicate.<model>.indexes: the app's own compound indexes, without a new version (no resync)", () => {
    const plain = authReplicaSpec(withOrgs())!;
    const spec = authReplicaSpec(
      withOrgs({ organization: { indexes: { by_name_slug: ["name", "slug"] } }, member: { indexes: { by_organizationId_userId: ["organizationId", "userId"], by_role: ["role", "id"] } }, user: { indexes: {} } }),
    )!;
    const of = (s: typeof spec, model: string) => s.tables.find((t) => t.model === model)!;
    // Appended after the automatic ones, which stay.
    expect(of(spec, "member").indexes).toEqual([...of(plain, "member").indexes, { name: "by_organizationId_userId", fields: ["organizationId", "userId"] }, { name: "by_role", fields: ["role", "id"] }]);
    expect(of(spec, "organization").indexes).toEqual([...of(plain, "organization").indexes, { name: "by_name_slug", fields: ["name", "slug"] }]);
    expect(of(spec, "user")).toEqual(of(plain, "user"));
    expect(spec.shardKind).toBe("org");
    // The Auth DO resyncs every organization when the version changes: indexes alone never do that.
    expect(spec.version).toBe(plain.version);
    // Pinned: a change of the fingerprint resyncs every organization of every environment. When this fails, either the
    // tables above changed on purpose, or the change must keep the old value.
    expect(plain.version).toBe("c8ffa7f29562502e");
    expect(authReplicaTables(withOrgs({ organization: true, member: { indexes: { by_a: ["userId", "role"] } } })).find((t) => t.name === "auth:member")!.indexes).toContainEqual({ name: "by_a", fields: ["userId", "role"] });
    // The function form too.
    expect(of(authReplicaSpec(defineAuth(() => ({ plugins: [organization()], ember: { replicate: { organization: true, member: { indexes: { by_a: ["userId", "role"] } } } } })))!, "member").indexes).toContainEqual({ name: "by_a", fields: ["userId", "role"] });
  });

  it.each([
    ["an unknown model", { organization: true, members: { indexes: { by_a: ["role"] } } }, /ember\.replicate\.members: members is not copied into the organization shards \(models that are: organization, member/],
    ["a model that is not replicated", { organization: true, session: { indexes: { by_a: ["userId"] } } }, /ember\.replicate\.session: session is not copied/],
    ["an unknown field", { organization: true, member: { indexes: { by_a: ["userId", "rol"] } } }, /member\.indexes\.by_a: member has no field "rol" \(fields: id, organizationId/],
    ["a hidden field", { organization: true, team: { indexes: { by_a: ["memberCount"] } } }, /team\.indexes\.by_a: memberCount is a hidden field of team/],
    ["the name of an automatic index", { organization: true, member: { indexes: { by_userId: ["userId", "role"] } } }, /auth:member already has the index by_userId on userId/],
    ["two names that differ in case only", { organization: true, member: { indexes: { by_a: ["role"], BY_A: ["userId", "role"] } } }, /already has the index by_a/],
    ["a reserved name", { organization: true, member: { indexes: { by_source_id: ["role"] } } }, /the name is reserved/],
    ["a name with __", { organization: true, member: { indexes: { by__role: ["role"] } } }, /invalid index name/],
    ["no fields", { organization: true, member: { indexes: { by_a: [] } } }, /must be a list of field names/],
    ["_creationTime", { organization: true, member: { indexes: { by_a: ["role", "_creationTime"] } } }, /every index ends with it/],
    ["a field twice", { organization: true, member: { indexes: { by_a: ["role", "role"] } } }, /role is listed twice/],
    ["an option it does not have", { organization: true, member: { index: { by_a: ["role"] } } }, /member\.index: unknown option \(indexes\)/],
    ["indexes without the replication", { member: { indexes: { by_a: ["role"] } } }, /nothing is replicated; set ember\.replicate\.organization/],
  ])("ember.replicate refuses %s", (_what, replicate, message) => {
    expect(() => authReplicaSpec(withOrgs(replicate))).toThrow(message);
    expect(() => authReplicaTables(withOrgs(replicate))).toThrow(message);
  });

  it("ember.replicate refuses more indexes than the replica table can hold, and SQLite takes the most it accepts", async () => {
    const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`by_x${i}`, ["userId", "role"]]));
    const member = (n: number) => withOrgs({ organization: true, member: { indexes: many(n) } });
    expect(() => authReplicaSpec(member(MAX_REPLICA_INDEXES + 1))).toThrow("auth: ember.replicate.member.indexes: 33 indexes; a model takes at most 32");
    // A user with many fields: the columns run out before the indexes do.
    const user = (n: number, extra: number, unique = 0) =>
      defineAuth({
        plugins: [organization()],
        user: { additionalFields: Object.fromEntries(Array.from({ length: extra }, (_, i) => [`f${i}`, { type: "string" as const, required: false, unique: i < unique }])) },
        ember: { replicate: { organization: true, user: { indexes: Object.fromEntries(Array.from({ length: n }, (_, i) => [`by_x${i}`, ["name"]])) } } },
      });
    expect(() => authReplicaSpec(user(29, 80))).toThrow(/user\.indexes: auth:user would need up to 101 columns \(\d+ fields, 1 automatic indexes, 29 of the app's\), and a Durable Object's table holds 100: declare at most 28$/);
    // 40 unique fields: their automatic indexes alone pass the limit, so there is no number to declare.
    expect(() => authReplicaSpec(user(2, 80, 40))).toThrow(/auth:user would need up to 114 columns \(\d+ fields, 41 automatic indexes, 2 of the app's\), and a Durable Object's table holds 100: its fields and automatic indexes leave no room/);
    expect(() => authReplicaSpec(user(28, 80))).not.toThrow();
    expect(() => authReplicaSpec(user(29, 20))).not.toThrow();

    // `replicaColumns` against the tables the shards create, in both storage formats (a converted one has `_legacy` too).
    const app = defineSchema({ notes: defineTable({ body: v.string() }) });
    for (const config of [member(MAX_REPLICA_INDEXES), user(28, 80), user(29, 20), withOrgs()]) {
      const tables = authReplicaTables(config);
      const { manifest } = withReplicas(app, tables);
      await runInDurableObject(env.SQLBOX.get(env.SQLBOX.idFromName(`replica-columns-${crypto.randomUUID()}`)), (_i, state) => {
        for (const t of tables) {
          const bound = replicaColumns(t.fields.length, t.indexes.length);
          for (const compact of [false, 3] as const) {
            for (const sql of createTableDdl(t.name, manifest.tables[t.name]!, new Map(), compact)) state.storage.sql.exec(sql);
            const { n } = state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM pragma_table_info(?)", t.name).one();
            expect(n + 1, `${t.name} (${compact || "classic"})`).toBeLessThanOrEqual(bound);
            if (!compact) expect(n + 1, t.name).toBe(bound);
            state.storage.sql.exec(`DROP TABLE "${t.name}"`);
          }
        }
      });
    }
  });

  it("integer ids (#765): text in the manifest and the replica tables, references too, whatever type they declare", () => {
    const config = (serial: boolean) =>
      defineAuth({
        ...(serial ? { advanced: { database: { generateId: "serial" as const } } } : {}),
        user: { additionalFields: { homeOrg: { type: "number", required: false, references: { model: "organization", field: "id" } }, age: { type: "number", required: false } } },
        plugins: [organization({ teams: { enabled: true } })],
        ember: { replicate: { organization: true } },
      });
    const [spec, text] = [authReplicaSpec(config(true))!, authReplicaSpec(config(false))!];
    expect([...authTablesManifest(config(true)), ...spec.tables].map((t) => t.idType).filter((t) => t !== "string")).toEqual([]);
    const of = (s: typeof spec, model: string, field: string) => { const t = s.tables.find((x) => x.model === model)!; return [t.fields.find((f) => f.name === field)!.type, t.columns[field]!.kind]; };
    for (const [model, field] of [["member", "organizationId"], ["member", "userId"], ["teamMember", "teamId"], ["invitation", "inviterId"], ["user", "homeOrg"]] as const) expect([model, field, ...of(spec, model, field)]).toEqual([model, field, "string", "string"]);
    expect(of(spec, "user", "age")).toEqual(["number", "number"]);
    expect(of(text, "user", "homeOrg")).toEqual(["number", "number"]);
    expect([spec.numericIds, "numericIds" in text]).toEqual([true, false]);
    // The version that the release before gave this config, whose tables said `number`: another one now, so every
    // organization is copied again once.
    const plain = defineAuth({ advanced: { database: { generateId: "serial" as const } }, plugins: [organization()], ember: { replicate: { organization: true } } });
    expect(authReplicaSpec(plain)!.version).not.toBe("b56f84d4f1b68713");
  });

  it("ember.replicate refuses indexes of a model this config does not have", () => {
    const noTeams = defineAuth({ plugins: [organization()], ember: { replicate: { organization: true, team: { indexes: { by_a: ["name"] } } } } });
    expect(() => authReplicaSpec(noTeams)).toThrow(/this auth config has no team model/);
  });

  describe("ember.replicate.subscription (#235)", () => {
    const billing = (subscription: unknown, o: { orgs?: unknown; enabled?: boolean; serial?: boolean } = {}) =>
      defineAuth({
        emailAndPassword: { enabled: true },
        ...(o.serial ? { advanced: { database: { generateId: "serial" as const } } } : {}),
        plugins: [organization(), stripe({ stripeClient: {} as never, stripeWebhookSecret: "whsec_test", organization: { enabled: true }, subscription: { enabled: o.enabled ?? true, plans: [] } } as never)],
        ember: { replicate: { organization: o.orgs ?? true, ...(subscription === undefined ? {} : { subscription }) } as never },
      });
    const models = (c: Parameters<typeof authReplicaSpec>[0]) => authReplicaSpec(c)!.tables.map((t) => t.model);

    it("adds auth:subscription when asked; without it, the plugin alone changes neither the tables nor the version", () => {
      const off = authReplicaSpec(billing(undefined))!;
      expect(models(billing(undefined))).toEqual(["organization", "member", "invitation", "user"]);
      expect(authReplicaSpec(billing(false))).toEqual(off);
      const on = authReplicaSpec(billing(true))!;
      expect(on.tables.slice(0, -1)).toEqual(off.tables);
      expect(on.version).not.toBe(off.version);
      const t = on.tables.at(-1)!;
      expect(t).toMatchObject({ name: "auth:subscription", model: "subscription", table: "subscription", source: "auth" });
      // The Stripe ids are there: contracts.md names them.
      expect(t.fields.map((f) => f.name)).toEqual(expect.arrayContaining(["plan", "referenceId", "status", "periodEnd", "stripeCustomerId", "stripeSubscriptionId", "stripeScheduleId"]));
      const indexed = authReplicaSpec(billing({ indexes: { by_status_plan: ["status", "plan"] } }))!;
      expect(indexed.version).toBe(on.version);
      expect(indexed.tables.at(-1)!.indexes).toEqual([...t.indexes, { name: "by_status_plan", fields: ["status", "plan"] }]);
    });

    it("is refused without the organizations, without the plugin's subscriptions, and with integer ids", () => {
      expect(() => authReplicaSpec(billing(true, { orgs: false }))).toThrow(/ember\.replicate\.subscription copies .*set ember\.replicate\.organization too/);
      expect(() => authReplicaSpec(billing({ indexes: {} }, { orgs: false }))).toThrow(/set ember\.replicate\.organization too/);
      expect(() => authReplicaSpec(billing(true, { enabled: false }))).toThrow(/needs the subscriptions of @better-auth\/stripe/);
      expect(() => authReplicaSpec(withOrgs({ organization: true, subscription: true }))).toThrow(/needs the subscriptions of @better-auth\/stripe/);
      expect(() => authReplicaSpec(billing(true, { serial: true }))).toThrow(/does not work with integer ids/);
      expect(models(billing(undefined, { serial: true }))).toEqual(["organization", "member", "invitation", "user"]);
      expect(() => authReplicaSpec(billing("all"))).toThrow(/ember\.replicate\.subscription must be true, false or an object/);
      expect(() => authReplicaSpec(billing({ fn: "x" }))).toThrow(/subscription\.fn: unknown option \(indexes\)/);
    });

    it("a boot of a version from before the subscriptions, and this one again: a resync, for the organizations written meanwhile", async () => {
      await runInDurableObject(env.SQLBOX.get(env.SQLBOX.idFromName(`replication-${crypto.randomUUID()}`)), (_i, state) => {
        const sql = state.storage.sql;
        const o = codegenOptions(billing(true));
        migrate(sql, o);
        const boot = () => replicaJournalDDL(o, null, true).forEach((s) => sql.exec(s));
        const journal = () => sql.exec(`SELECT model, row_id, event FROM _ember_replica_journal ORDER BY seq`).toArray().map((r) => `${r.model} ${r.row_id} ${r.event}`);
        const org = (id: string) => sql.exec(`INSERT INTO "organization" (id, name, slug, createdAt) VALUES (?, ?, ?, '2026-01-01T00:00:00.000Z')`, id, id, id);
        boot();
        org("o1");
        sql.exec(`DELETE FROM _ember_replica_journal`);
        // That version with replication off drops the triggers it knows, and only those (main before #235's slice 6).
        for (const m of REPLICATED_MODELS) if (m !== "subscription") for (const w of ["ins", "upd", "del"]) sql.exec(`DROP TRIGGER IF EXISTS "_ember_replica_journal_${m}_${w}"`);
        sql.exec(`DROP TRIGGER IF EXISTS "_ember_replica_journal_team_bdel"`);
        // No journal for the organizations. The triggers it left still write one row per write of an organization's
        // subscription: the table is there (nothing drops it), and its reader comes back with this version.
        org("o2");
        sql.exec(`INSERT INTO "subscription" (id, plan, referenceId, status) VALUES ('s1', 'pro', 'o1', 'active'), ('su', 'pro', 'u1', 'active')`);
        sql.exec(`DELETE FROM "organization" WHERE id = 'o1'`);
        expect(journal()).toEqual(["subscription s1 upsert", "subscription s1 delete"]);
        boot();
        expect(journal()).toEqual(["subscription s1 upsert", "subscription s1 delete", "* * resync"]);
        boot();
        expect(journal()).toHaveLength(3);
      });
    });

    it("the triggers journal an organization's subscriptions and never a user's", async () => {
      await runInDurableObject(env.SQLBOX.get(env.SQLBOX.idFromName(`replication-${crypto.randomUUID()}`)), (_i, state) => {
        const sql = state.storage.sql;
        const o = codegenOptions(billing(true));
        migrate(sql, o);
        const boot = (subscriptions: boolean) => replicaJournalDDL(o, null, subscriptions).forEach((s) => sql.exec(s));
        const d = "2026-01-01T00:00:00.000Z";
        const org = (id: string) => sql.exec(`INSERT INTO "organization" (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`, id, id, id, d);
        const subscribe = (id: string, ref: string) => sql.exec(`INSERT INTO "subscription" (id, plan, referenceId, status) VALUES (?, 'pro', ?, 'active')`, id, ref);
        let seen = 0;
        /** What was journaled since the last call. */
        const journaled = () => {
          const rows = sql.exec(`SELECT seq, model, row_id, event, org FROM _ember_replica_journal WHERE seq > ? ORDER BY seq`, seen).toArray();
          seen = Number(rows.at(-1)?.seq ?? seen);
          return rows.map((r) => `${r.model} ${r.row_id} ${r.event} ${r.org}`);
        };
        // On before the subscriptions are: no trigger on them, and none left once they are off again.
        boot(false);
        org("o1");
        subscribe("s0", "o1");
        expect(journaled()).toEqual(["* * resync null", "organization o1 upsert o1"]);
        boot(true);
        expect(journaled(), "written while it was off").toEqual(["* * resync null"]);
        boot(true);
        expect(journaled()).toEqual([]);

        sql.exec(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u1', 'A', 'a@x', 0, ?, ?)`, d, d);
        subscribe("su", "u1");
        sql.exec(`UPDATE "subscription" SET status = 'canceled' WHERE id = 'su'`);
        sql.exec(`DELETE FROM "subscription" WHERE id = 'su'`);
        expect(journaled(), "a user's").toEqual([]);

        subscribe("s1", "o1");
        sql.exec(`UPDATE "subscription" SET status = 'past_due' WHERE id = 's1'`);
        expect(journaled()).toEqual(["subscription s1 upsert o1", "subscription s1 upsert o1"]);

        // Before its organization (an import): the organization's own insert brings it.
        subscribe("s2", "o2");
        subscribe("s3", "o2");
        expect(journaled()).toEqual([]);
        org("o2");
        expect(journaled()).toEqual(["organization o2 upsert o2", "subscription s2 upsert o2", "subscription s3 upsert o2"]);

        // Moved between organizations, to a user, and back.
        const move = (id: string, ref: string) => sql.exec(`UPDATE "subscription" SET referenceId = ? WHERE id = ?`, ref, id);
        move("s3", "o1");
        expect(journaled()).toEqual(["subscription s3 delete o2", "subscription s3 upsert o1"]);
        move("s3", "u1");
        expect(journaled()).toEqual(["subscription s3 delete o1"]);
        move("s3", "o1");
        expect(journaled()).toEqual(["subscription s3 upsert o1"]);
        sql.exec(`DELETE FROM "subscription" WHERE id = 's3'`);
        expect(journaled()).toEqual(["subscription s3 delete o1"]);

        // Better Auth keeps an organization's ended subscriptions: they leave its shard with it, and what comes after is nobody's.
        sql.exec(`DELETE FROM "organization" WHERE id = 'o1'`);
        expect(journaled().sort()).toEqual(["organization o1 delete o1", "subscription s0 delete o1", "subscription s1 delete o1"]);
        expect(sql.exec(`SELECT id FROM "subscription" ORDER BY id`).toArray().map((r) => r.id)).toEqual(["s0", "s1", "s2"]);
        sql.exec(`UPDATE "subscription" SET status = 'canceled' WHERE id = 's1'`);
        sql.exec(`DELETE FROM "subscription" WHERE id = 's1'`);
        expect(journaled()).toEqual([]);

        // Both lookups by an index: a webhook never scans the table.
        const plan = (q: string) => sql.exec(`EXPLAIN QUERY PLAN ${q}`).toArray().map((r) => String(r.detail)).join();
        expect(plan(`SELECT id FROM "subscription" WHERE "referenceId" = 'o2'`)).toMatch(/USING (COVERING )?INDEX/);

        boot(false);
        const left = () => sql.exec(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '_ember_replica_journal%' AND (tbl_name = 'subscription' OR sql LIKE '%subscription%')`).toArray();
        expect(left()).toEqual([]);
        subscribe("s4", "o2");
        expect(journaled(), "the organizations' own triggers stood").toEqual([]);
        boot(true);
        replicaJournalDropDDL().forEach((s) => sql.exec(s));
        expect(left()).toEqual([]);
      });
    });
  });

  it("replicaJournalDDL: writes journal with their organization, team members with their team's, a cascade before it happens", async () => {
    const box = () => env.SQLBOX.get(env.SQLBOX.idFromName(`replication-${crypto.randomUUID()}`));
    await runInDurableObject(box(), (_i, state) => {
      const sql = state.storage.sql;
      const o = codegenOptions(withOrgs());
      migrate(sql, o);
      for (const s of replicaJournalDDL(o)) sql.exec(s);
      const d = "2026-01-01T00:00:00.000Z";
      sql.exec(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u1', 'A', 'a@x', 0, ?, ?)`, d, d);
      sql.exec(`INSERT INTO "organization" (id, name, slug, createdAt) VALUES ('o1', 'Acme', 'acme', ?)`, d);
      sql.exec(`INSERT INTO "member" (id, organizationId, userId, role, createdAt) VALUES ('m1', 'o1', 'u1', 'owner', ?)`, d);
      sql.exec(`INSERT INTO "team" (id, name, memberCount, organizationId, createdAt) VALUES ('t1', 'Core', 1, 'o1', ?)`, d);
      sql.exec(`INSERT INTO "teamMember" (id, teamId, userId) VALUES ('tm1', 't1', 'u1')`);
      sql.exec(`UPDATE "user" SET name = 'B' WHERE id = 'u1'`);
      sql.exec(`DELETE FROM "team" WHERE id = 't1'`);
      const rows = sql.exec(`SELECT model, row_id, event, org, user_id FROM _ember_replica_journal ORDER BY seq`).toArray();
      expect(rows).toEqual([
        // First boot with replication on: a resync of every organization.
        { model: "*", row_id: "*", event: "resync", org: null, user_id: null },
        { model: "organization", row_id: "o1", event: "upsert", org: "o1", user_id: null },
        { model: "member", row_id: "m1", event: "upsert", org: "o1", user_id: "u1" },
        { model: "team", row_id: "t1", event: "upsert", org: "o1", user_id: null },
        { model: "teamMember", row_id: "tm1", event: "upsert", org: "o1", user_id: "u1" },
        { model: "user", row_id: "u1", event: "upsert", org: null, user_id: "u1" },
        // BEFORE DELETE on the team: its members, with the organization (the cascaded rows below cannot find it).
        { model: "teamMember", row_id: "tm1", event: "delete", org: "o1", user_id: "u1" },
        { model: "teamMember", row_id: "tm1", event: "delete", org: null, user_id: "u1" },
        { model: "team", row_id: "t1", event: "delete", org: "o1", user_id: null },
      ]);
      const resyncs = () => sql.exec(`SELECT COUNT(*) AS n FROM _ember_replica_journal WHERE event = 'resync'`).one().n;
      // Another boot with it on: no new resync.
      for (const s of replicaJournalDDL(o)) sql.exec(s);
      expect(resyncs()).toBe(1);
      // Turned off: the triggers go away.
      for (const s of replicaJournalDropDDL()) sql.exec(s);
      expect(sql.exec(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '_ember_replica_journal%'`).toArray()).toEqual([]);
      // On again: writes made while off were never journaled, so the journal asks for a resync again.
      for (const s of replicaJournalDDL(o)) sql.exec(s);
      expect(resyncs()).toBe(2);
    });
  });
});
