// The files that a migration replaces (docs/design/contracts.md "E2EE: migrations"), in an app that keeps the files that no document
// names (`storage: { unreferenced: "keep" }`): the clear copies go with the write that replaces them, "done" says so, what
// another document or another file has still is said, and what a batch left when it died goes as well.
import type { SqlDriver } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { runClientMigration, type ClientMigrationOptions, type E2eeMigrationStatus } from "../../src/migrations.ts";
import { signer } from "../chains.ts";
import { migrationWorld, ORG, type MigrationWorld } from "./migration-app.ts";

const enc = new TextEncoder();
const DAY = 24 * 3_600_000;
const KEEP = { unreferenced: "keep", fileIds: "unique" } as const;

const put = (w: MigrationWorld, text: string) => w.transport().action("mig:writeFile", { bytes: enc.encode(text), sealed: false }) as Promise<string>;
/** A file that the app stored itself, and whose id only it knows. */
const own = (w: MigrationWorld, text: string) => w.transport().action("mig:own", { bytes: enc.encode(text) }) as Promise<string>;
const insert = (w: MigrationWorld, table: "notes" | "vault", doc: Record<string, unknown>) => w.as("ana").mutation(w.api[table].insert!, { doc } as never, ORG as never) as Promise<string>;
const start = (w: MigrationWorld, direction: string, o: object = {}) => w.as("ana").mutation(w.api.mig("start"), { table: "notes", direction, ...o } as never, ORG as never) as Promise<E2eeMigrationStatus>;
const status = (w: MigrationWorld, direction: string) => w.as("ana").query(w.api.mig("status"), { table: "notes", direction } as never, ORG as never) as Promise<E2eeMigrationStatus>;
/** The ids of the shard's files. */
const files = (w: MigrationWorld) => w.t.engine(ORG.shard).importer.page("_storage", 0, 2000).docs.map((f) => (f as { id: string }).id);

async function client(w: MigrationWorld, direction: ClientMigrationOptions["direction"], transport = w.transport()) {
  const org = await w.serverOrg();
  return runClientMigration({
    transport, module: "mig", manifest: w.manifest, table: "notes", direction, keyring: w.keyring(), org, refreshOrg: () => w.serverOrg(),
    minHead: { chainGen: org.state.chainGen, seq: org.state.seq }, shard: "org:acme", legacy: { signer: signer(w.ana.master), kt: false },
  });
}

describe("the clear files of an encrypt", () => {
  for (const side of ["server", "client"] as const) {
    it(`${side}: gone when it is done; the app's own stay, and those that others have are named`, async () => {
      const w = await migrationWorld({ storage: KEEP, ...(side === "client" ? { wkms: ["scope-aes-gcm"] } : {}) });
      const [mine, twin] = [await own(w, "the app's"), await own(w, "in two files")];
      const [a, cover, shared, copy] = [await put(w, "a"), await put(w, "cover"), await put(w, "in two documents"), await put(w, "in two files")];
      // One file in two notes: the last of them lets it go.
      await insert(w, "notes", { title: "1", body: "x", attachments: [a, shared], cover });
      await insert(w, "notes", { title: "2", body: "x", attachments: [a, copy] });
      const vault = await insert(w, "vault", { title: "v", plain: shared });
      if (side === "server") {
        await start(w, "encrypt", { batchSize: 1 });
        await w.t.finishScheduled();
      } else await client(w, "encrypt");
      const done = await status(w, "encrypt");
      expect(done).toMatchObject({ state: "done", changed: 2, filesReplaced: 4, filesHeld: 2 });
      expect(done.lastError).toBeUndefined();
      expect([...done.heldFiles!].sort()).toEqual([copy, shared].sort());
      const left = await files(w);
      expect(left).toEqual(expect.arrayContaining([mine, twin, shared]));
      for (const gone of [a, cover, copy]) expect(left).not.toContain(gone);
      // Five sealed ones, and nothing more goes later.
      expect(left).toHaveLength(8);
      await w.t.advance(2 * DAY);
      expect(await files(w)).toEqual(left);
      void vault;
    });
  }

  it("a batch that dies after it has stored sealed files leaves the clear ones; the sealed ones go, and the resumed job ends", async () => {
    let die = true;
    const w = await migrationWorld({ storage: KEEP, commitHook: () => { if (die) throw new Error("the shard died"); }, noCleanup: () => die });
    const [mine, clear] = [await own(w, "the app's"), await put(w, "clear")];
    await insert(w, "notes", { title: "1", body: "x", attachments: [clear] });
    await start(w, "encrypt");
    await w.t.finishScheduled();
    expect(await files(w)).toContain(clear);
    expect(await files(w)).toHaveLength(3);
    await w.t.advance(2 * DAY);
    expect((await files(w)).sort()).toEqual([mine, clear].sort());
    die = false;
    await w.as("ana").mutation(w.api.mig("resume"), { table: "notes", direction: "encrypt" } as never, ORG as never);
    await w.t.finishScheduled();
    expect(await status(w, "encrypt")).toMatchObject({ state: "done", filesReplaced: 1 });
    expect(await files(w)).not.toContain(clear);
    expect(await files(w)).toHaveLength(2);
  });

  it("the client asks again while the bytes are not gone, and is told once", async () => {
    const w = await migrationWorld({ storage: KEEP, wkms: ["scope-aes-gcm"] });
    await insert(w, "notes", { title: "1", body: "x", attachments: [await put(w, "clear")] });
    const driver = (w.t.engine(ORG.shard).importer as unknown as { d: { driver: SqlDriver } }).d.driver;
    const real = w.transport();
    let ends = 0;
    const mutation: typeof real.mutation = async (fn, args) => {
      // The object's delete is under way, as on a shard whose collector has not ended its turn.
      if (fn === "mig:apply" && args.isDone && !(args.items as unknown[]).length) {
        if (++ends === 1) driver.exec(`INSERT INTO "_files" ("id", "sha256", "refcount", "state", "key", "token", "created_at", "updated_at") SELECT 'gone', "sha256", 0, 'deleting', 'k', 't', 1, 9e15 FROM (SELECT "sha256" FROM "e2ee$migration_files" LIMIT 1)`);
        if (ends === 4) driver.exec(`DELETE FROM "_files" WHERE "id" = 'gone'`);
      }
      return real.mutation(fn, args);
    };
    const told: unknown[] = [];
    const org = await w.serverOrg();
    const done = await runClientMigration({
      transport: { ...real, mutation }, module: "mig", manifest: w.manifest, table: "notes", direction: "encrypt", keyring: w.keyring(), org, refreshOrg: () => w.serverOrg(),
      minHead: { chainGen: org.state.chainGen, seq: org.state.seq }, shard: "org:acme", legacy: { signer: signer(w.ana.master), kt: false },
      onBatch: async (s) => void (s.waits && told.push([s.state, s.waits, (await status(w, "encrypt")).lastError])),
    });
    const why = "1 old files are being deleted from the storage. If this stays, look for errors of the R2 bucket in the logs";
    expect(told).toEqual([["running", why, `waiting: ${why}`]]);
    expect(ends).toBe(4);
    expect(done).toMatchObject({ state: "done", filesReplaced: 1 });
    expect([done.lastError, done.filesHeld]).toEqual([undefined, undefined]);
  });

  it("the server's last batch waits five seconds each time", async () => {
    let driver: SqlDriver | undefined;
    const ends: number[] = [];
    const w: MigrationWorld = await migrationWorld({
      storage: KEEP,
      commitHook: (_ctx, a) => {
        if (!a.isDone || a.items.length) return;
        ends.push(w.t.now());
        if (ends.length === 1) driver!.exec(`INSERT INTO "_files" ("id", "sha256", "refcount", "state", "key", "token", "created_at", "updated_at") SELECT 'gone', "sha256", 0, 'deleting', 'k', 't', 1, 9e15 FROM (SELECT "sha256" FROM "e2ee$migration_files" LIMIT 1)`);
        if (ends.length === 3) driver!.exec(`DELETE FROM "_files" WHERE "id" = 'gone'`);
      },
    });
    driver = (w.t.engine(ORG.shard).importer as unknown as { d: { driver: SqlDriver } }).d.driver;
    await insert(w, "notes", { title: "1", body: "x", attachments: [await put(w, "clear")] });
    await start(w, "encrypt");
    await w.t.finishScheduled();
    expect(ends.map((at) => at - ends[0]!)).toEqual([0, 5_000, 10_000]);
    expect(await status(w, "encrypt")).toMatchObject({ state: "done", filesReplaced: 1 });
  });

  for (const side of ["server", "client"] as const) {
    it(`${side}: more files than one look takes, none of them waited for; those that stay are counted once`, async () => {
      const w = await migrationWorld({ storage: KEEP, ...(side === "client" ? { wkms: ["scope-aes-gcm"] } : {}) });
      const held = await put(w, "held");
      await insert(w, "vault", { title: "v", plain: held });
      const clear = [held];
      for (let i = 0; i < 600; i++) clear.push(await put(w, `file ${i}`));
      for (let i = 0; i < clear.length; i += 100) await insert(w, "notes", { title: `${i}`, body: "x", attachments: clear.slice(i, i + 100) });
      const t0 = w.t.now();
      if (side === "server") {
        await start(w, "encrypt");
        while ((await status(w, "encrypt")).state === "running") {
          const [next] = w.t.scheduled();
          await w.t.advance(Math.max(0, next!.runAt - w.t.now()));
        }
      } else await client(w, "encrypt");
      expect(w.t.now() - t0).toBeLessThan(5_000);
      expect(await status(w, "encrypt")).toMatchObject({ state: "done", filesReplaced: 601, filesHeld: 1, heldFiles: [held] });
      expect(await files(w)).toHaveLength(602);
    });
  }

  it("only files of the document itself are deleted, whatever a runner names", async () => {
    const w = await migrationWorld({ storage: KEEP, wkms: ["scope-aes-gcm"] });
    const [mine, clear] = [await own(w, "the app's"), await put(w, "clear")];
    await insert(w, "notes", { title: mine.slice(1), body: "x", attachments: [clear] });
    const real = w.transport();
    const mutation: typeof real.mutation = (fn, args) => real.mutation(fn, fn === "mig:apply" ? { ...args, items: (args.items as object[]).map((x) => ({ ...x, replaced: [mine, clear, "no file"] })) } : args);
    expect(await client(w, "encrypt", { ...real, mutation })).toMatchObject({ state: "done", filesReplaced: 1 });
    expect(await files(w)).toContain(mine);
    expect(await files(w)).not.toContain(clear);
  });
});
