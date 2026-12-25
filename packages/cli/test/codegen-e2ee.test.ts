// `.e2ee()` through codegen (docs/design/e2ee.md §4.3): `Doc<T>` is the stored form ("required": `_e2ee` and the fields
// in clear; "optional": the union), `PlainDoc<T>` the decrypted one (the client plugin's hook, PR 5), `mutation({ e2ee })`
// args are the union on the wire with the plaintext ones on the reference (`E2ee<...>`), and manifest.json carries the
// light `e2ee` metadata. The modules below assert the types: a mismatch is a codegen warning (a type error).
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { codegen, type CodegenResult } from "../src/codegen/index.ts";
import type { Project } from "../src/config.ts";
import { cleanup, sampleProject } from "./helpers.ts";

const SCHEMA = `import { defineSchema, defineTable, v } from "@freecorps/ember-server";

const message = { mailboxId: v.string(), folder: v.string(), subject: v.string(), body: v.string(), attachments: v.optional(v.array(v.file())) };
export default defineSchema({
  tables: {
    mailboxes: defineTable({ name: v.string() }),
    sealed: defineTable(message)
      .e2ee({ mode: "required", scope: { kind: "mailbox", field: "mailboxId" }, fields: ["subject", "body", "attachments"], blindIndexes: { subject: { field: "subject", normalize: "lowercase" } } })
      .index("by_folder", ["folder"])
      .index("by_subject_bi", ["_bi_subject"]),
    notes: defineTable(message).e2ee({ mode: "optional", scope: "org", exclude: ["mailboxId", "folder"] }).index("by_subject", ["subject"]),
    pages: defineTable({ title: v.string(), text: v.blob(), more: v.optional(v.blob()) }).e2ee({ mode: "optional", scope: "org", fields: ["title", "text", "more"] }),
  },
  unfinishedSealedBlobs: true,
});
`;

const MAIL = `import { v } from "@freecorps/ember-server";
import type { BlobRef, Doc, E2eeEnvelope, Id, PlainDoc } from "./_generated/dataModel";
import { mutation, query } from "./_generated/server";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => {};

export const send = mutation({
  e2ee: { table: "sealed", id: "id" },
  args: { id: v.id("sealed"), mailboxId: v.string(), folder: v.string(), subject: v.string(), body: v.string() },
  handler: (ctx, args) => {
    assert<Equal<typeof args._e2ee, E2eeEnvelope>>();
    const { id, ...doc } = args;
    return ctx.db.insert("sealed", doc, { id });
  },
});

export const note = mutation({
  e2ee: { table: "notes" },
  args: { mailboxId: v.string(), folder: v.string(), subject: v.string(), body: v.string() },
  handler: (ctx, args) => ctx.db.insert("notes", args),
});

// A \`v.blob()\` among the encrypted fields (docs/design/blob-fields.md §10): sealed bytes beside the envelope.
export const page = mutation({
  e2ee: { table: "pages", id: "id" },
  args: { id: v.id("pages"), title: v.string(), text: v.blob(), more: v.optional(v.blob()) },
  handler: (ctx, { id, ...rest }) => {
    if (rest._e2ee) {
      assert<Equal<typeof rest.text, Uint8Array | null | undefined>>();
      ctx.db.patch(id, rest);
      ctx.db.replace(id, rest);
      const x = ctx.db.get(id)!;
      if (x._e2ee) {
        assert<Equal<typeof x.text, BlobRef | undefined>>();
        ctx.db.patch(id, { ...rest, text: x.text });
      }
    } else ctx.db.replace(id, rest);
  },
});

export const inbox = query({
  args: { folder: v.string() },
  handler: (ctx, { folder }) => ctx.db.query("sealed").withIndex("by_folder", (q) => q.eq("folder", folder)).collect(),
});

export const one = query({
  args: { id: v.id("sealed") },
  returns: v.union(v.object({ _id: v.id("sealed"), _creationTime: v.number(), folder: v.string() }), v.null()),
  handler: (ctx, { id }) => ctx.db.get(id),
});

export const subjects = query({
  handler: (ctx) => ctx.db.query("notes").collect().map((n) => (n._e2ee ? null : n.subject)),
});

// A query whose inferred return type is a named alias (printed by name in api.d.ts): its tables are still found,
// through the aliases it refers to (CodeRabbit).
export type InboxPage = { page: Doc<"sealed">[] };
export type InboxBox = { inbox: InboxPage; count: number };
export const aliased = query({
  handler: (ctx): InboxBox => {
    const page = ctx.db.query("sealed").collect();
    return { inbox: { page }, count: page.length };
  },
});
// A property named like an alias is no reference to it (CodeRabbit): \`propNamed\` returns no document.
export const propNamed = query({ handler: () => ({ InboxPage: 1, subject: "summary" as const, kind: "InboxBox" as const }) });
// A query returning "required" and "optional" documents lists both (an optional one is exempt only where listed).
export const mixed = query({
  handler: (ctx) => ({ sealed: ctx.db.query("sealed").collect(), notes: ctx.db.query("notes").collect() }),
});

// The generated (client) types: the stored document, and the decrypted one.
type Sealed = Doc<"sealed">;
assert<Equal<Sealed["_e2ee"], E2eeEnvelope>>();
assert<Equal<"subject" extends keyof Sealed ? true : false, false>>();
assert<Equal<Sealed["_bi_subject"], string | undefined>>();
assert<Equal<PlainDoc<"sealed">["subject"], string>>();
assert<Equal<PlainDoc<"mailboxes">, Doc<"mailboxes">>>();
type Note = Doc<"notes">;
assert<Equal<Extract<Note, { _e2ee: E2eeEnvelope }>["subject"], undefined>>();
assert<Equal<Exclude<Note, { _e2ee: E2eeEnvelope }>["subject"], string>>();
assert<Equal<Extract<Doc<"pages">, { _e2ee: E2eeEnvelope }>["text"], BlobRef | undefined>>();
assert<Equal<PlainDoc<"pages">["text"], BlobRef>>();
export const _id: Id<"sealed"> | null = null;

// App types named like the generated helpers (api.d.ts declares E2ee and imports E2eeArgs): renamed there, no clash.
// One also named like the module-qualified fallback (mail_E2ee), printed first: the renamed E2ee picks a free name.
export type mail_E2ee = { other: string };
export const helperQualified = query({ handler: (): mail_E2ee => ({ other: "x" }) });
export type E2ee = { flag: boolean };
export type E2eeArgs = { count: number };
export const helperNamed = query({ handler: (): E2ee => ({ flag: true }) });
export const helperNamed2 = query({ handler: (): E2eeArgs => ({ count: 1 }) });
`;

const CLIENT = `import type { api } from "./_generated/api";
import type { BlobRef, E2eeEnvelope, Id } from "./_generated/dataModel";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => {};
type Send = (typeof api)["mail"]["send"];
type Note = (typeof api)["mail"]["note"];

// On the wire: "required" takes the sealed form only; "optional" either.
assert<Equal<Send["_args"], Omit<{ id: Id<"sealed">; mailboxId: string; folder: string; subject: string; body: string }, "subject" | "body"> & { subject?: undefined; body?: undefined } & { _e2ee: E2eeEnvelope } & { _bi_subject?: string }>>();
const ok: Note["_args"] = { mailboxId: "m", folder: "f", subject: "s", body: "b" };
const sealed: Note["_args"] = { mailboxId: "m", folder: "f", _e2ee: {} as E2eeEnvelope };
// @ts-expect-error fields in clear beside _e2ee
const mixed: Note["_args"] = { mailboxId: "m", folder: "f", subject: "s", _e2ee: {} as E2eeEnvelope };
// The client hook: the plaintext arguments and the table, for the E2EE plugin.
assert<Equal<NonNullable<Send["_e2ee"]>["table"], "sealed">>();
assert<Equal<NonNullable<Send["_e2ee"]>["args"]["subject"], string>>();
// A body: on the wire sealed bytes, null or nothing; for the plugin new content, the one that was read, or null to remove it.
type Page = (typeof api)["mail"]["page"];
const page: Page["_args"] = { id: "p" as Id<"pages">, text: new Uint8Array(1), more: null, _e2ee: {} as E2eeEnvelope };
// @ts-expect-error text beside an envelope
const text: Page["_args"] = { id: "p" as Id<"pages">, text: "in clear", _e2ee: {} as E2eeEnvelope };
assert<Equal<NonNullable<Page["_e2ee"]>["args"], { id: Id<"pages">; title: string; text: string | Uint8Array | BlobRef; more?: string | Uint8Array | BlobRef | null }>>();
export { ok, sealed, mixed, page, text };
`;

describe("codegen: .e2ee() tables", () => {
  let project: Project;
  let result: CodegenResult;
  const gen = (f: string) => readFileSync(join(project.generatedDir, f), "utf8");

  beforeAll(async () => {
    project = sampleProject("codegen-e2ee");
    writeFileSync(join(project.dir, "schema.ts"), SCHEMA);
    writeFileSync(join(project.dir, "messages.ts"), "export {};\n");
    writeFileSync(join(project.dir, "crons.ts"), 'import { cronJobs } from "@freecorps/ember-server";\nexport default cronJobs();\n');
    writeFileSync(join(project.dir, "mail.ts"), MAIL);
    // A module whose name starts with a digit, exporting a type named like a generated helper: the qualified name must
    // still be an identifier (`_123_E2ee`).
    writeFileSync(join(project.dir, "123.ts"), 'import { query } from "./_generated/server";\nexport type E2ee = { n: number };\nexport const digits = query({ handler: (): E2ee => ({ n: 1 }) });\n');
    writeFileSync(join(project.dir, "client.ts"), CLIENT);
    // "sealed" has the epoch guard (what `E2ee.epochGuard()` marks), "notes" none: one warning, for "notes".
    writeFileSync(join(project.dir, "triggers.ts"), 'import { defineTriggers } from "./_generated/server";\nconst guard = Object.assign(() => {}, { [Symbol.for("ember.e2ee.epochGuard")]: true });\nexport default defineTriggers({ sealed: [guard, () => {}], pages: [guard] });\n');
    result = await codegen(project);
  }, 120_000);
  afterAll(() => cleanup(project));

  it("types the stored and decrypted documents and the args of e2ee mutations, with no type error", () => {
    // The warnings (PR 6): `mixed` returns "sealed" (required) and "notes" (optional), which both encrypt the same
    // field names, where the client cannot tell a forged sealed document from a note in clear (contracts.md); and
    // "notes" has no epoch guard in ember/triggers.ts.
    expect(result.warnings).toEqual([
      'notes: .e2ee() table without the epoch guard in ember/triggers.ts: the server ACCEPTS writes sealed under a superseded epoch (a member removed who kept the old key, a stale offline client). Install it with defineTriggers(e2ee.epochTriggers(schema, { ...yourTriggers }))',
      'mail:mixed: returns "sealed" (.e2ee required) and "notes" (.e2ee optional), which both encrypt "subject", "body", "attachments": in this query a document in clear under a "notes" _id may carry "subject", "body", "attachments", so the client cannot refuse a forged "sealed" document there (it shows with e2eeMeta mode "plaintext"). Rename the fields in one table or return the tables from separate queries',
    ]);
    const dm = gen("dataModel.d.ts");
    expect(dm).toContain("export type E2eeEnvelope = {");
    expect(dm).toContain("export type PlainDoc<TableName extends TableNames>");
    expect(dm).toMatch(/sealed: \{[^|]*folder: string;\n {4}_e2ee: E2eeEnvelope;\n {4}_bi_subject\?: string;\n {2}\};/);
    expect(dm).toMatch(/notes: \{[\s\S]*_e2ee\?: undefined;\n {2}\} \| \{/);
    const api = gen("api.d.ts");
    expect(api).toContain('import type { BlobRef, Doc, FileId, Id, E2eeArgs } from "./dataModel";');
    expect(api).toMatch(/send: Mutation<E2eeArgs<\{[\s\S]*\}, "required", "subject" \| "body", "_bi_subject">, Id<"sealed">, never> & E2ee<"sealed", \{/);
    // The app's own E2ee / E2eeArgs keep their shape under a module-qualified name.
    expect(api).toMatch(/helperQualified: Query<\{\}, mail_E2ee, never>/);
    expect(api).toMatch(/helperNamed: Query<\{\}, mail_E2ee2, never>/);
    expect(api).toMatch(/helperNamed2: Query<\{\}, mail_E2eeArgs, never>/);
    const types = gen("types.d.ts");
    expect(types).toMatch(/export type mail_E2ee = \{\s*other: string;?\s*\}/);
    expect(types).toMatch(/export type mail_E2ee2 = \{\s*flag: boolean;?\s*\}/);
    expect(types).toMatch(/export type _123_E2ee = \{\s*n: number;?\s*\}/);
    // No name declared twice.
    const declared = [...types.matchAll(/^export type (\w+)/gm)].map((m) => m[1]);
    expect(new Set(declared).size).toBe(declared.length);
  });

  it("manifest.json: the tables' e2ee (wkms included) and the functions' light e2ee metadata", () => {
    const m = JSON.parse(gen("manifest.json")) as { schema: { tables: Record<string, { e2ee?: unknown }> }; functions: Array<{ name: string; e2ee?: unknown }> };
    expect(m.schema.tables.sealed!.e2ee).toMatchObject({ mode: "required", fields: ["subject", "body", "attachments"], wkms: ["scope-aes-gcm"] });
    expect(m.schema.tables.mailboxes!.e2ee).toBeUndefined();
    expect(m.functions.find((f) => f.name === "mail:send")!.e2ee).toEqual({ table: "sealed", fields: ["subject", "body"], id: "id" });
    expect(m.functions.find((f) => f.name === "mail:note")!.e2ee).toEqual({ table: "notes", fields: ["subject", "body"] });
    expect(m.functions.find((f) => f.name === "mail:inbox")!.e2ee).toBeUndefined();
    // Client-side argument validation skips them (sealed args are the server's to check).
    expect(gen("validators.js")).not.toContain('"mail:send"');
    expect(gen("validators.js")).toContain('"mail:inbox"');
  });

  it("e2ee.js: the client plugin's manifest (prefixes, scope, wkms, file fields, sealed mutations)", async () => {
    const { e2eeManifest } = (await import(join(project.generatedDir, "e2ee.js"))) as { e2eeManifest: { tables: Record<string, Record<string, unknown>>; functions: Record<string, unknown> } };
    expect(Object.keys(e2eeManifest.tables).sort()).toEqual(["notes", "pages", "sealed"]);
    expect(e2eeManifest.tables.pages!.bodies).toEqual({ text: "required", more: "optional" });
    expect(e2eeManifest.tables.sealed).not.toHaveProperty("bodies");
    const m = JSON.parse(gen("manifest.json")) as { schema: { tables: Record<string, { idPrefix: string }> } };
    expect(e2eeManifest.tables.sealed).toEqual({
      prefix: m.schema.tables.sealed!.idPrefix,
      mode: "required",
      scope: { kind: "mailbox", field: "mailboxId" },
      fields: ["subject", "body", "attachments"],
      wkms: ["scope-aes-gcm"],
      files: { attachments: { kind: "array", item: { kind: "file" } } },
      // PR 6: the client computes and checks `_bi_*`.
      blindIndexes: { subject: { field: "subject", normalize: "lowercase" } },
    });
    expect(e2eeManifest.tables.notes).not.toHaveProperty("blindIndexes");
    expect(e2eeManifest.tables.notes).toMatchObject({ mode: "optional", scope: "org", files: { attachments: { kind: "array", item: { kind: "file" } } } });
    expect(e2eeManifest.functions).toEqual({ "mail:send": { table: "sealed", fields: ["subject", "body"], id: "id" }, "mail:note": { table: "notes", fields: ["subject", "body"] }, "mail:page": { table: "pages", fields: ["title", "text", "more"], id: "id" } });
    // The queries returning documents of a "required" table (inferred `Doc<"sealed">[]`, a `returns:` with `_id:
    // v.id("sealed")`); `subjects` reads "optional" notes only, so it is not listed.
    // `aliased` returns `InboxBox` (named), which holds `InboxPage`, which holds `Doc<"sealed">[]`.
    expect(gen("api.d.ts")).toMatch(/aliased[^\n]*InboxBox/);
    // `propNamed` has a property named `InboxPage` and a literal "InboxBox": neither is a type reference.
    expect(gen("api.d.ts")).toContain("InboxPage: number");
    // `mixed` lists both of its .e2ee() tables (the "optional" notes too: exempt only where listed).
    expect((e2eeManifest as { queries?: unknown }).queries).toEqual({ "mail:aliased": ["sealed"], "mail:inbox": ["sealed"], "mail:mixed": ["notes", "sealed"], "mail:one": ["sealed"] });
    expect(gen("e2ee.d.ts")).toContain("export declare const e2eeManifest: E2eeClientManifest;");
  });

  it("an e2ee mutation over a table without .e2ee() fails codegen", async () => {
    writeFileSync(join(project.dir, "bad.ts"), `import { mutation } from "./_generated/server";\n// @ts-expect-error not an .e2ee() table\nexport const bad = mutation({ e2ee: { table: "mailboxes" }, handler: () => null });\n`);
    await expect(codegen(project)).rejects.toThrow(/bad:bad: e2ee.table mailboxes is not a table declared with \.e2ee\(\)/);
  }, 120_000);

  it("an e2ee mutation with no argument to seal fails codegen (the engine refuses it too)", async () => {
    writeFileSync(join(project.dir, "bad.ts"), `import { v } from "@freecorps/ember-server";\nimport { mutation } from "./_generated/server";\nexport const bad = mutation({ e2ee: { table: "notes" }, args: { mailboxId: v.string() }, handler: () => null });\n`);
    await expect(codegen(project)).rejects.toThrow(/bad:bad: e2ee: no argument is named like an encrypted field/);
  }, 120_000);
});
