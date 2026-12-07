import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkEntryPoints, checkFile, checkRepo, listedEntryPoints, publicMethods, SHARD_FILE, shardMembers, MENTIONS } from "./check-singletons.ts";

const root = join(import.meta.dir, "..");
const messages = (path: string, text: string) => checkFile(path, text).map((v) => v.message);
const shard = readFileSync(join(root, SHARD_FILE), "utf8");

describe("check-singletons", () => {
  // Parses the files of packages/*/src that mention a rule's names; under a full parallel run that can take seconds.
  test("the repo passes: every singleton stub goes through the counting helpers", () => {
    expect(checkRepo(root)).toEqual([]);
  }, 30_000);

  test("rejects a direct System DO stub (idFromName(\"system\"), env.SYSTEM)", () => {
    const v = messages("packages/runtime/src/worker.ts", `const s = env.SYSTEM.get(env.SYSTEM.idFromName("system"));`);
    expect(v.filter((m) => m.includes(`idFromName("system")`) && m.includes("singletonStub"))).toHaveLength(1);
    expect(v.filter((m) => m.includes("reads the SYSTEM Durable Object binding") && m.includes(`singletonStub(env, "system")`))).toHaveLength(2);
  });

  test("rejects an Auth DO stub made outside authStub (idFromName(\"auth\"), idFromName(instance), env.AUTH)", () => {
    expect(messages("packages/runtime/src/auth-outbox.ts", `return ns.get(ns.idFromName("auth"));`)).toHaveLength(1);
    expect(messages("packages/auth/src/worker.ts", `const stub = ns.get(ns.idFromName(instance));`)[0]).toContain("idFromName(instance): singletons go through");
    expect(messages("packages/auth/src/lazy.ts", `env.AUTH.get(id)`)[0]).toContain(`singletonStub(env, "auth")`);
  });

  test("every way to an id or a stub by name or id string (getByName, idFromString, ?., brackets, a bare destructured method)", () => {
    const one = (code: string, expected: string) => {
      const v = messages("packages/runtime/src/x.ts", code);
      expect(v, code).toHaveLength(1);
      expect(v[0], code).toContain(expected);
    };
    // A named stub without an id (newer workerd), on an alias of the namespace: the call, not the binding read.
    one(`ns.getByName("system").state()`, `getByName("system"): singletons go through`);
    one(`ns?.getByName(name)`, "getByName(name): a singleton (global:main, System, Auth) goes through singletonStub / authStub; another named Durable Object needs a reviewed NAMED_ID_FILES entry");
    one(`ns.idFromName?.("auth")`, `idFromName("auth")`);
    one(`ns["idFromName"]("system")`, `idFromName("system")`);
    one(`ns?.["getByName"](shard)`, "getByName(shard)");
    one(`stub = ns.get(ns.idFromString(hex))`, "idFromString(hex)");
    one(`const { idFromName } = ns; idFromName("system")`, `idFromName("system")`);
    // Another named Durable Object (not a singleton): told to add a reviewed entry.
    one(`env.ROOMS.idFromName(room)`, "needs a reviewed NAMED_ID_FILES entry");
    // The method read as a value and called another way.
    one(`ns.idFromName.call(ns, "system")`, "reads idFromName as a value");
    one(`ns["getByName"].apply(ns, ["system"])`, "reads getByName as a value");
    one(`Reflect.apply(ns.idFromName, ns, ["auth"])`, "reads idFromName as a value");
    one(`const f = ns.idFromString.bind(ns); f(hex)`, "reads idFromString as a value");
  });

  test("any read of the SHARD, SYSTEM or AUTH binding outside the helpers (dot, ?., brackets, destructuring, aliases)", () => {
    const reads = (code: string) => messages("packages/runtime/src/x.ts", code).filter((m) => /(reads|destructures) the (SHARD|SYSTEM|AUTH) Durable Object binding/.test(m));
    expect(reads(`const ns = env.SYSTEM; ns.get(id)`)).toHaveLength(1);
    expect(reads(`env?.SYSTEM?.get(id)`)).toHaveLength(1);
    expect(reads(`env["SYSTEM"].get(id)`)).toHaveLength(1);
    expect(reads("env[`AUTH`].get(id)")).toHaveLength(1);
    expect(reads(`this.env.SHARD.get(env.SHARD.idFromString(x))`)).toHaveLength(2);
    expect(reads(`if (!deps.env.SYSTEM) return;`)).toHaveLength(1);
    expect(reads(`const { SYSTEM: sys, AUTH } = env;`)).toHaveLength(2);
    expect(reads(`const { "SHARD": s } = env;`)).toHaveLength(1);
    // Names that only mention the bindings: strings, types, declarations.
    expect(messages("packages/cli/src/build.ts", `const DO = [{ className: "Shard", binding: "SHARD" }]; type E = { SYSTEM: DurableObjectNamespace }; const b = opts.binding ?? "AUTH";`)).toEqual([]);
  });

  test("rejects a global:main stub made with shardStub outside stubs.ts", () => {
    expect(messages("packages/runtime/src/shard.ts", `const stub = shardStub(this.env, this.cfg.schema.manifest, REPLICATED_SOURCE);`)[0]).toContain(`singletonStub(env, "global", manifest)`);
    expect(messages("packages/runtime/src/actions.ts", `shardStub(env, manifest, "global:main").query()`)).toHaveLength(1);
    // Any other shard is not a singleton (a dynamic name that turns out to be global:main is counted by shardStub).
    expect(messages("packages/runtime/src/actions.ts", `shardStub(env, manifest, shard)`)).toEqual([]);
    // Through a namespace or an import alias (the public, uncounted export reached from a package).
    expect(messages("packages/flags/src/x.ts", `import * as runtime from "@freecorps/ember-runtime";\nruntime.shardStub(env, manifest, "global:main");`)).toHaveLength(1);
    expect(messages("packages/flags/src/x.ts", `import { shardStub as stubOf } from "@freecorps/ember-runtime";\nstubOf(env, manifest, REPLICATED_SOURCE);`)).toHaveLength(1);
    expect(messages("packages/flags/src/x.ts", `import { shardStub as stubOf } from "@freecorps/ember-runtime";\nstubOf(env, manifest, shard);`)).toEqual([]);
  });

  test("the helpers themselves, comments, strings and template literals that only mention the calls pass", () => {
    expect(messages("packages/runtime/src/stubs.ts", `env.SYSTEM.get(env.SYSTEM.idFromName("system")); shardStub(env, m, REPLICATED_SOURCE);`)).toEqual([]);
    expect(messages("packages/auth/src/stub.ts", `ns.get(ns.idFromName(instance))`)).toEqual([]);
    expect(messages("packages/runtime/src/x.ts", `// env.SYSTEM.get(env.SYSTEM.idFromName("system"))\n/* shardStub(env, m, REPLICATED_SOURCE) */\nconst s = "idFromName";`)).toEqual([]);
    // A template literal with a nested template and a "//" inside: the code after it is still read as code.
    expect(messages("packages/runtime/src/x.ts", "const u = `${a ? `b` : \"c\"}//x`; env.SYSTEM.get(id);")).toHaveLength(1);
    expect(messages("packages/runtime/src/x.ts", "const u = `${'`'} env.SYSTEM.get(id) ${\"`\"}`;")).toEqual([]);
  });

  test("reports the line of the call", () => {
    expect(checkFile("packages/x/src/a.ts", `const a = 1;\n// idFromName("x")\nns.idFromName("system");`)[0]!.line).toBe(3);
  });

  test("SHARD_ENTRY_POINTS lists exactly the Shard's public methods", () => {
    const listed = listedEntryPoints(shard);
    expect(listed).not.toBeNull();
    expect([...listed!].sort()).toEqual(publicMethods(shard).sort());
    expect(listed).toEqual(expect.arrayContaining(["query", "mutation", "fetch", "alarm", "webSocketMessage"]));
    // A new public method missing from the list, or a listed one that is gone, fails.
    const added = shard.replace("export class Shard ", "export class Shard {\n  async brandNew(): Promise<void> {}\n}\nclass Unused ");
    expect(checkEntryPoints(added).map((v) => v.message).join("\n")).toContain("Shard.brandNew");
    const gone = shard.replace(/^ {2}async queryBatch\(/m, "  private async queryBatch(");
    expect(checkEntryPoints(gone).map((v) => v.message).join("\n")).toContain("lists queryBatch");
  });

  test("method shapes, read from the TypeScript AST: generic, public, non-async, arrow fields, private and static", () => {
    const cls = `export class Shard extends DurableObject {
  constructor(ctx: DurableObjectState, env: Env) { super(ctx, env); }
  async plain(): Promise<void> {}
  async generic<T extends object>(x: T): Promise<T> { return x; }
  public async pub(): Promise<number> { return 1; }
  promised(): Promise<number> { return Promise.resolve(1); }
  sync(): number { return 1; }
  override async alarm(): Promise<void> {}
  arrow = async (): Promise<void> => {};
  protected prot(): void {}
  private async hidden(): Promise<void> {}
  #secret(): void {}
  static make(): void {}
  private helper = () => 1;
  readonly data = 1;
  get leak(): number { return 1; }
  private get fine(): number { return 1; }
}
export const SHARD_ENTRY_POINTS = ["plain", "generic", "pub", "promised", "sync", "alarm", "prot"] as const satisfies readonly string[];`;
    expect(shardMembers(cls)).toEqual({ methods: ["plain", "generic", "pub", "promised", "sync", "alarm", "prot"], fields: ["arrow", "leak"], computed: [] });
    expect(checkEntryPoints(cls).map((v) => v.message)).toEqual([
      "Shard.arrow is a public function-valued field or accessor (get/set), reachable over RPC: make it a method (listed in SHARD_ENTRY_POINTS) or private; neither can run in a counting scope",
      "Shard.leak is a public function-valued field or accessor (get/set), reachable over RPC: make it a method (listed in SHARD_ENTRY_POINTS) or private; neither can run in a counting scope",
    ]);
    // A list naming a field (not a prototype method) is refused too: scopeEntryPoints would throw at load.
    expect(checkEntryPoints(cls.replace(`"prot"]`, `"prot", "arrow"]`)).map((v) => v.message)).toContain("SHARD_ENTRY_POINTS lists arrow, which is not a public method of Shard");
  });

  test("computed member names: a string literal counts as its text, any other computed name is refused", () => {
    const cls = (members: string, listed: string) => `export class Shard extends DurableObject {
${members}
}
export const SHARD_ENTRY_POINTS = [${listed}] as const;`;
    // `["query"]()` is RPC method `query`: an empty list misses it, as it would miss `query()`.
    expect(checkEntryPoints(cls(`  async ["query"](): Promise<void> {}`, "")).map((v) => v.message)).toEqual(["Shard.query is a public method missing from SHARD_ENTRY_POINTS (its calls would not be counted per operation)"]);
    expect(checkEntryPoints(cls(`  async ["query"](): Promise<void> {}`, `"query"`))).toEqual([]);
    expect(checkEntryPoints(cls("  async [`run`](): Promise<void> {}", `"run"`))).toEqual([]);
    // A computed arrow field is a field like any other.
    expect(checkEntryPoints(cls(`  ["query"] = async (): Promise<void> => {};`, "")).map((v) => v.message)).toEqual([
      "Shard.query is a public function-valued field or accessor (get/set), reachable over RPC: make it a method (listed in SHARD_ENTRY_POINTS) or private; neither can run in a counting scope",
    ]);
    // A name the check cannot read is refused; a private one is fine.
    expect(checkEntryPoints(cls(`  async [name](): Promise<void> {}`, "")).map((v) => v.message)).toEqual([
      "Shard has a public member with a computed name, [name], that is not a string literal: RPC may expose it under a name SHARD_ENTRY_POINTS cannot list; use a plain method name, or make it private",
    ]);
    expect(checkEntryPoints(cls(`  private async [name](): Promise<void> {}`, ""))).toEqual([]);
  });

  test("checkRepo's prefilter keeps every file a rule could flag (one snippet per rule)", () => {
    const snippets = [
      `ns.idFromName(x)`,
      `ns.getByName(x)`,
      `ns.idFromString(x)`,
      `env.SHARD`,
      `env.SYSTEM`,
      `const { AUTH } = env`,
      `shardStub(env, m, REPLICATED_SOURCE)`,
      `import { nativeShardStub } from "./stubs.ts"; nativeShardStub(env, m, s);`,
      `env.\\u0053YSTEM`,
      `env["\\x53YSTEM"].get(id)`,
      `env["\\x41UTH"]`,
      `shardStub(env, m, DIR_ROOT)`,
      `shardStub(env, m, dirName(b))`,
      `const s = "_dir:root";`,
    ];
    for (const code of snippets) {
      expect(MENTIONS.test(code)).toBe(true);
      expect(messages("packages/runtime/src/x.ts", code).length).toBeGreaterThan(0);
    }
  });

  test("W24: the directory objects are named only in stubs.ts (dirStub / rootStub) and directory.ts (#218)", () => {
    const dir = (path: string, code: string) => messages(path, code).filter((m) => m.includes("dirStub(env, b) / rootStub(env)"));
    // A raw idFromName of a `_dir:` name fails anywhere else, and names the helpers.
    expect(dir("packages/runtime/src/actions.ts", `env.SHARD.idFromName("_dir:3")`)).toHaveLength(2); // the id and the literal
    expect(messages("packages/runtime/src/actions.ts", `ns.idFromName(DIR_ROOT)`)[0]).toMatch(/a shard catalog directory id, idFromName\(DIR_ROOT\)/);
    // An uncounted, location-hinted shardStub to the root or a bucket fails (the review's probe a, b, c).
    expect(dir("packages/runtime/src/actions.ts", `import { DIR_ROOT } from "./directory.ts";\nshardStub(env, m, DIR_ROOT).dirOccupancy(a);`)).toHaveLength(1);
    expect(dir("packages/runtime/src/actions.ts", `shardStub(env, m, "_dir:root")`)).toHaveLength(1);
    expect(dir("packages/runtime/src/actions.ts", `shardStub(env, m, dirName(b))`)).toHaveLength(1);
    // Aliased imports and a namespace import are the same names (#218 review).
    expect(dir("packages/runtime/src/actions.ts", `import { DIR_ROOT as ROOT } from "./directory.ts";\nshardStub(env, m, ROOT).dirRootStatus();`)).toHaveLength(1);
    expect(dir("packages/runtime/src/actions.ts", `import { dirName as dn } from "./directory.ts";\nshardStub(env, m, dn(3));`)).toHaveLength(1);
    expect(dir("packages/runtime/src/actions.ts", `import * as d from "./directory.ts";\nshardStub(env, m, d.dirName(3)); shardStub(env, m, d.DIR_ROOT);`)).toHaveLength(2);
    expect(dir("packages/flags/src/x.ts", "shardStub(env, m, `_dir:${b}`)")).toHaveLength(1);
    // A namespace read by a string key is the same name (CodeRabbit on #295).
    expect(dir("packages/runtime/src/actions.ts", `import * as d from "./directory.ts";\nshardStub(env, m, d["DIR_ROOT"]).dirRootStatus();`)).toHaveLength(1);
    expect(dir("packages/runtime/src/actions.ts", `import * as d from "./directory.ts";\nshardStub(env, m, d["dirName"](3));`)).toHaveLength(1);
    // A raw id call through an alias gets the directory message, not the generic one (Mira on #295).
    expect(messages("packages/runtime/src/actions.ts", `import { dirName as dn } from "./directory.ts";\nns.idFromName(dn(3));`)[0]).toMatch(/a shard catalog directory id, idFromName\(dn\(3\)\): .*dirStub\(env, b\) \/ rootStub\(env\)/);
    expect(messages("packages/runtime/src/actions.ts", `import { DIR_ROOT as $R } from "./directory.ts";\nns.idFromName($R);`)[0]).toMatch(/a shard catalog directory id, idFromName\(\$R\)/);
    // A name that merely contains an alias is not one (`dnx(3)`, `my$R`).
    expect(messages("packages/runtime/src/actions.ts", `import { dirName as dn, DIR_ROOT as $R } from "./directory.ts";\nns.idFromName(dnx(3) + my$R);`)[0]).not.toMatch(/a shard catalog directory id/);
    // The helpers' file and the definitions pass; so do names that only contain `_dir:` later (`e2ee_dir:<user>`).
    expect(messages("packages/runtime/src/stubs.ts", `import { DIR_ROOT, dirName } from "./directory.ts";\nenv.SHARD.idFromName(DIR_ROOT); env.SHARD.idFromName(dirName(b));`)).toEqual([]);
    expect(messages("packages/runtime/src/directory.ts", "export const DIR_ROOT = \"_dir:root\"; export const dirName = (b: number) => `_dir:${b}`;")).toEqual([]);
    expect(messages("packages/e2ee/src/x.ts", "const s = `e2ee_dir:${userId}`; const t = \"e2ee_dir:a\";")).toEqual([]);
    // Comments do not count.
    expect(messages("packages/runtime/src/shard.ts", `// shardStub(env, m, DIR_ROOT) or "_dir:root"\nconst x = 1;`)).toEqual([]);
  });

  test("nativeShardStub (the uncounted public helper) is refused outside stubs.ts and the runtime's index.ts", () => {
    expect(messages("packages/runtime/src/x.ts", `import { nativeShardStub } from "./stubs.ts";\nnativeShardStub(env, manifest, shard);`)).toHaveLength(2);
    expect(messages("packages/flags/src/x.ts", `const s = nativeShardStub;`)[0]).toMatch(/names nativeShardStub/);
    expect(messages("packages/runtime/src/index.ts", `export { locationHintFor, nativeShardStub as shardStub } from "./stubs.ts";`)).toEqual([]);
    expect(messages("packages/runtime/src/stubs.ts", `export function nativeShardStub() {}`)).toEqual([]);
  });
});
