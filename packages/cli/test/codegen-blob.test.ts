// `v.blob()` through codegen (#244, docs/design/blob-fields.md §2): `BlobRef` in documents and results, the content in arguments. An app
// without one gets the files it had. The modules below assert the types: a mismatch is a codegen warning.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { codegen, type CodegenResult } from "../src/codegen/index.ts";
import { openApi } from "../src/codegen/openapi.ts";
import type { Project } from "../src/config.ts";
import { cleanup, sampleProject } from "./helpers.ts";

const SCHEMA = (field: string) => `import { defineSchema, defineTable, v } from "@freecorps/ember-server";
export default defineSchema({
  ${field === "blob" ? "unfinishedBlobs: true," : ""}
  tables: { pages: defineTable({ title: v.string(), html: v.${field}(), drafts: v.optional(v.array(v.${field}())) }) },
});
`;
const PAGES = (field: string) => `import { v } from "@freecorps/ember-server";
import { mutation, query } from "./_generated/server";
export const get = query({ args: { id: v.id("pages") }, handler: (ctx, { id }) => ctx.db.get(id) });
export const list = query({ handler: (ctx) => ctx.db.query("pages").collect().map((p) => ({ title: p.title, html: p.html })) });
export const said = query({ args: { id: v.id("pages") }, returns: v.nullable(v.object({ html: v.${field}() })), handler: (ctx, { id }) => { const p = ctx.db.get(id); return p && { html: p.html }; } });
export const save = mutation({ args: { title: v.string(), html: v.${field}(), drafts: v.optional(v.array(v.${field}())) }, handler: (ctx, a) => ctx.db.insert("pages", a) });
`;
const TYPES = `import type { BlobRef, Doc } from "./_generated/dataModel";
import type { api } from "./_generated/api";
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => {};
assert<Equal<Doc<"pages">["html"], BlobRef>>();
assert<Equal<Doc<"pages">["drafts"], BlobRef[] | undefined>>();
assert<Equal<(typeof api)["pages"]["save"]["_args"]["html"], string | Uint8Array>>();
export {};
`;

/** An app's own things that only sound like the reference: a type of that name, its text as a literal, and the brand on something else. */
const NAMES = `import { v } from "@freecorps/ember-server";
import { query } from "./_generated/server";
export type BlobRef = { path: string; next: BlobRef | null };
export const own = query({ handler: (): BlobRef => ({ path: "a", next: null }) });
export const lit = query({ args: { kind: v.literal("BlobRef") }, returns: v.literal("BlobRef"), handler: () => "BlobRef" as const });
export const branded = query({ handler: () => ({ __blob: true as const, n: 1 }) });
`;
const NAMES_TYPES = `import type { api } from "./_generated/api";
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => {};
type R<F extends keyof (typeof api)["names"]> = (typeof api)["names"][F]["_returnType"];
assert<Equal<R<"own">["path"], string>>();
assert<Equal<R<"lit">, "BlobRef">>();
assert<Equal<(typeof api)["names"]["lit"]["_args"]["kind"], "BlobRef">>();
assert<Equal<R<"branded">["n"], number>>();
export {};
`;

function project(name: string, field: string, types = "") {
  const p = sampleProject(name);
  writeFileSync(join(p.dir, "schema.ts"), SCHEMA(field));
  writeFileSync(join(p.dir, "messages.ts"), "export {};\n");
  writeFileSync(join(p.dir, "crons.ts"), 'import { cronJobs } from "@freecorps/ember-server";\nexport default cronJobs();\n');
  writeFileSync(join(p.dir, "pages.ts"), PAGES(field));
  if (types) writeFileSync(join(p.dir, "types.ts"), types);
  return p;
}
const gen = (p: Project, f: string) => readFileSync(join(p.generatedDir, f), "utf8");

describe("codegen: v.blob()", () => {
  let blobs: Project;
  let texts: Project;
  let results: CodegenResult[];
  beforeAll(async () => {
    [blobs, texts] = [project("codegen-blob", "blob", TYPES), project("codegen-no-blob", "string")];
    results = [await codegen(blobs), await codegen(texts)];
    // The app's own types against the generated ones.
    results.push(await codegen(blobs));
  }, 180_000);
  afterAll(() => [blobs, texts].forEach(cleanup));

  it("a document has the reference, arguments the content, a result the reference; no type error", () => {
    expect(results.map((r) => r.warnings)).toEqual([[], [], []]);
    const [dm, api] = [gen(blobs, "dataModel.d.ts"), gen(blobs, "api.d.ts")];
    expect(dm).toContain("export type BlobRef = { readonly id: string; readonly size: number; readonly __blob: true };");
    expect(dm).toMatch(/html: BlobRef;\s+drafts\?: BlobRef\[\];/);
    expect(api).toMatch(/import type \{ BlobRef, Doc, FileId, Id \} from ".\/dataModel"/);
    expect(api).toMatch(/get: Query<\{[^}]*\}, Doc<"pages"> \| null, never>/);
    expect(api).toMatch(/list: Query<\{\}, \{\s*title: string;\s*html: BlobRef;\s*\}\[\], never>/);
    expect(api).toMatch(/save: Mutation<\{\s*title: string;\s*html: string \| Uint8Array;\s*drafts\?: Array<string \| Uint8Array>;\s*\}/);
    expect(api).toMatch(/said: Query<\{\s*id: Id<"pages">;\s*\}, \{\s*html: BlobRef;\s*\} \| null, never>/);
  });

  it("the OpenAPI document says the same", () => {
    const text = JSON.stringify(openApi(results[0]!.manifest, { title: "blobs" }));
    expect(text).toContain('"html":{"anyOf":[{"type":"string"}');
    expect(text).toContain('"html":{"type":"object","properties":{"id":{"type":"string"}');
  });

  it.each(["string", "blob"])("an app's own names stay its own, with a v.%s()", async (field) => {
    const p = project(`codegen-blob-names-${field}`, field, NAMES_TYPES);
    try {
      writeFileSync(join(p.dir, "names.ts"), NAMES);
      await codegen(p);
      // Again, for the app's types against the generated ones.
      expect((await codegen(p)).warnings).toEqual([]);
      const [api, types, dm] = ["api.d.ts", "types.d.ts", "dataModel.d.ts"].map((f) => gen(p, f)) as [string, string, string];
      const name = field === "blob" ? "names_BlobRef" : "BlobRef";
      expect(types).toContain(`export type ${name} = {`);
      expect(api).toMatch(new RegExp(`own: Query<\\{\\}, ${name}, never>`));
      expect(api).toMatch(/branded: Query<\{\}, \{\s*__blob: true;\s*n: number;\s*\}, never>/);
      expect(api).toMatch(/lit: Query<\{\s*kind: "BlobRef";?\s*\}, "BlobRef", never>/);
      // What the data model does not export, nobody imports from it.
      const imports = [api, types, gen(p, "errors.d.ts"), gen(p, "http.d.ts")].flatMap((t) => t.match(/import type \{[^}]*\} from "\.\/dataModel"/g) ?? []);
      expect(imports.length).toBeGreaterThan(2);
      expect([dm.includes("export type BlobRef"), imports.some((i) => i.includes("BlobRef"))]).toEqual([field === "blob", field === "blob"]);
    } finally {
      cleanup(p);
    }
  }, 180_000);

  it("an app without one has nothing of it", () => {
    for (const f of ["dataModel.d.ts", "api.d.ts", "server.d.ts", "ai/guidelines.md"]) expect(gen(texts, f), f).not.toMatch(/blob/i);
  });
});
