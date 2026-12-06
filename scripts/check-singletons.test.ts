import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkEntryPoints, checkFile, checkRepo, listedEntryPoints, publicAsyncMethods, SHARD_FILE } from "./check-singletons.ts";

const root = join(import.meta.dir, "..");
const messages = (path: string, text: string) => checkFile(path, text).map((v) => v.message);

describe("check-singletons", () => {
  test("the repo passes: every singleton stub goes through the counting helpers", () => {
    expect(checkRepo(root)).toEqual([]);
  });

  test("rejects a direct System DO stub (idFromName(\"system\"), SYSTEM.get)", () => {
    const v = messages("packages/runtime/src/worker.ts", `const s = env.SYSTEM.get(env.SYSTEM.idFromName("system"));`);
    expect(v).toHaveLength(2);
    expect(v.join("\n")).toContain(`idFromName("system")`);
    expect(v.join("\n")).toContain(`singletonStub(env, "system")`);
  });

  test("rejects an Auth DO stub made outside authStub (idFromName(\"auth\"), idFromName(instance), AUTH.get)", () => {
    expect(messages("packages/runtime/src/auth-outbox.ts", `return ns.get(ns.idFromName("auth"));`)).toHaveLength(1);
    expect(messages("packages/auth/src/worker.ts", `const stub = ns.get(ns.idFromName(instance));`)[0]).toContain("idFromName(instance)");
    expect(messages("packages/auth/src/lazy.ts", `env.AUTH.get(id)`)[0]).toContain(`singletonStub(env, "auth")`);
  });

  test("rejects a global:main stub made with shardStub outside stubs.ts", () => {
    expect(messages("packages/runtime/src/shard.ts", `const stub = shardStub(this.env, this.cfg.schema.manifest, REPLICATED_SOURCE);`)[0]).toContain(`singletonStub(env, "global", manifest)`);
    expect(messages("packages/runtime/src/actions.ts", `shardStub(env, manifest, "global:main").query()`)).toHaveLength(1);
    // Any other shard is not a singleton (a dynamic name that turns out to be global:main is counted by shardStub).
    expect(messages("packages/runtime/src/actions.ts", `shardStub(env, manifest, shard)`)).toEqual([]);
  });

  test("the helpers themselves, comments and strings that only mention the calls pass", () => {
    expect(messages("packages/runtime/src/stubs.ts", `ns.get(ns.idFromName("system")); shardStub(env, m, REPLICATED_SOURCE);`)).toEqual([]);
    expect(messages("packages/auth/src/stub.ts", `ns.get(ns.idFromName(instance))`)).toEqual([]);
    expect(messages("packages/runtime/src/x.ts", `// env.SYSTEM.get(env.SYSTEM.idFromName("system"))\n/* shardStub(env, m, REPLICATED_SOURCE) */\nconst s = "idFromName";`)).toEqual([]);
  });

  test("reports the line of the call", () => {
    expect(checkFile("packages/x/src/a.ts", `const a = 1;\n// idFromName("x")\nns.idFromName("system");`)[0]!.line).toBe(3);
  });

  test("SHARD_ENTRY_POINTS lists exactly the Shard's public async methods", () => {
    const shard = readFileSync(join(root, SHARD_FILE), "utf8");
    const listed = listedEntryPoints(shard);
    expect(listed).not.toBeNull();
    expect([...listed!].sort()).toEqual(publicAsyncMethods(shard).sort());
    expect(listed).toEqual(expect.arrayContaining(["query", "mutation", "fetch", "alarm", "webSocketMessage"]));
    // A new public method missing from the list, or a listed one that is gone, fails.
    const added = shard.replace("export class Shard ", "export class Shard {\n  async brandNew(): Promise<void> {}\n}\nclass Unused ");
    expect(checkEntryPoints(added).map((v) => v.message).join("\n")).toContain("Shard.brandNew");
    const gone = shard.replace(/^ {2}async queryBatch\(/m, "  private async queryBatch(");
    expect(checkEntryPoints(gone).map((v) => v.message).join("\n")).toContain("lists queryBatch");
  });
});
