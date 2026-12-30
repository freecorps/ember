// `ember dev`'s global indexes (#248, docs/design/routing.md §3.7 and §3.11) and projections (#249): the deploy's order over the local state, with
// a file in place of the registry. One session has one version at a time, so it needs no lock and takes no `ready` back.

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProjectionManifest, SchemaManifest } from "@freecorps/ember-server";
import { runtimeCatalog } from "./catalog.ts";
import { DirectoryLayoutError, type Project } from "./config.ts";
import { DIRECTORY_SECRET, indexRefs, shapeProblem } from "./deploy/global-indexes.ts";
import type { DevDirectory } from "./dev-directory.ts";
import { announce, askShard, giveReady, GIDX_VAR, incompleteText, incsDigest, type IndexBuild, type IndexRef, nounOf, type ProjectionRef, removeIndexes, rowlessOf, rowlessText, WalkStop } from "./global-indexes.ts";
import { untilLive, walkShards } from "./shard-walk.ts";
import type { AdminTarget } from "./shards.ts";

/** In the persisted state directory, so that deleting the state deletes it too. */
export const INDEXES_FILE = "ember-indexes.json";
/** How long a reload waits for shards that are still sending their rows; the next one goes on. */
const WORKING_MS = 60_000;

/** The registry's `gidx_builds`, as much of it as a local state needs. */
type Local = { name: string; build: number; removed: number; erased: number; ready: number; incs: string | null; /** What `build` is of, for a projection. */ projection?: ProjectionRef };
type State = { secret: string; indexes: Record<string, Local> };

const names = (xs: ReadonlyArray<{ name: string }>) => xs.map((x) => x.name).join(", ");

export class DevIndexes {
  private readonly file: string | null;
  private readonly bucketed: boolean;
  private readonly stateDir: string;
  private state: State;
  /** The indexes and projections of the app that runs. */
  private indexes: IndexRef[] = [];

  constructor(project: Project, o: { persist: boolean; layout: DevDirectory["layout"] }) {
    this.stateDir = join(project.stateDir, "state");
    this.file = o.persist ? join(this.stateDir, INDEXES_FILE) : null;
    this.bucketed = o.layout === "buckets";
    this.state = this.file && existsSync(this.file) ? (JSON.parse(readFileSync(this.file, "utf8")) as State) : { secret: randomBytes(32).toString("base64url"), indexes: {} };
  }

  private save(): void {
    if (!this.file) return;
    mkdirSync(this.stateDir, { recursive: true });
    writeFileSync(this.file, JSON.stringify(this.state) + "\n", { mode: 0o600 });
  }

  /** The next number of an index: above all it had, and above those of a file that was deleted. */
  private next({ id, name, projection }: IndexRef, kind: "build" | "removed"): Local {
    const r = this.state.indexes[id] ?? { name, build: 0, removed: 0, erased: 0, ready: 0, incs: null };
    return (this.state.indexes[id] = { ...r, name, [kind]: Math.max(r.build + 1, r.removed + 1, Math.floor(Date.now() / 1000)), ready: 0, incs: null, ...(projection ? { projection } : {}) });
  }

  /** The builds a version may name: every bucket heard of them, and no removal came since (`next` clears `incs`). */
  private get builds(): IndexBuild[] {
    return this.indexes.flatMap((i) => {
      const r = this.state.indexes[i.id];
      return r?.incs ? [{ ...i, build: r.build }] : [];
    });
  }

  /** Before the app of `schema` and `projections` runs. What it leaves out is over: its rows are written unseen from here on. */
  plan(schema: SchemaManifest, projections: readonly ProjectionManifest[] = [], log: (line: string) => void = () => {}): void {
    const indexes = indexRefs(schema, projections);
    if (indexes.length && !this.bucketed) throw new DirectoryLayoutError(`${nounOf(indexes)} (${names(indexes)}) live in the buckets of the shard catalog, and the local state is in the global layout, which a local state never leaves. To start a fresh bucketed state, delete ${this.stateDir} (its local data is lost) and leave "directory" out of ember.json, or set its layout to "buckets".`);
    this.indexes = indexes;
    // Another `version`, or shape, of a projection: the rows of the last build go, and it is built again. A deploy refuses another shape of the same version.
    const other = (i: IndexRef | undefined, r: Local) => !!i?.projection && (i.projection.version !== r.projection?.version || i.projection.digest !== r.projection.digest);
    const gone = Object.entries(this.state.indexes).filter(([id, r]) => r.build > r.removed && (!indexes.some((i) => i.id === id) || other(indexes.find((i) => i.id === id), r)));
    for (const [id, r] of gone) {
      const i = indexes.find((x) => x.id === id);
      const problem = i?.projection && r.projection ? shapeProblem(i, r.projection) : null;
      if (problem) log(`warning: ${problem}. ember deploy refuses it; here its rows are built again`);
      this.next({ id, name: r.name }, "removed");
    }
    if (gone.length) this.save();
  }

  /** The vars of the version that runs. */
  vars(): Record<string, string> {
    if (!this.indexes.length) return {};
    return { [DIRECTORY_SECRET]: this.state.secret, [GIDX_VAR]: JSON.stringify(Object.fromEntries(this.builds.map((b) => [b.id, b.build]))) };
  }

  /** Once it runs: what is left to do for its indexes, `begin` and then `finish`. Never throws. */
  async settle(target: AdminTarget, restart: () => Promise<void>, log: (line: string) => void): Promise<void> {
    if (await this.begin(target, restart, log)) await this.finish(target, log);
  }

  /**
   * Starts the builds of the indexes that this state has not seen: `restart` runs the same code with the new `vars`, and after it nothing here
   * restarts the runtime (#1047: a session says that it is ready only then). Never throws; false: it did not get there, and the next reload does.
   */
  async begin(target: AdminTarget, restart: () => Promise<void>, log: (line: string) => void): Promise<boolean> {
    try {
      await this.erase(target);
      const had = this.builds;
      const fresh = this.indexes.filter((i) => !had.some((b) => b.id === i.id));
      if (fresh.length) {
        await this.start(target, fresh);
        await restart();
      }
      return true;
    } catch (e) {
      this.failed(e, log);
      return false;
    }
  }

  /** The rows of the shards, for every build that is not whole yet. Never throws. */
  async finish(target: AdminTarget, log: (line: string) => void): Promise<void> {
    try {
      const open = this.builds.filter((b) => this.state.indexes[b.id]!.ready !== b.build);
      if (!open.length) return;
      const shards = await this.walk(target, open);
      const rowless = await rowlessOf({ target }, open);
      const whole = open.filter((b) => !rowless.some((x) => x.name === b.name));
      if (whole.length) log(`${nounOf(whole)}: ${names(whole)}: complete (${shards} shard${shards === 1 ? "" : "s"} asked)`);
      for (const x of rowless) log(`warning: projections: ${rowlessText(x)}`);
    } catch (e) {
      this.failed(e, log);
    }
  }

  private failed(e: unknown, log: (line: string) => void): void {
    log(`warning: ${nounOf(this.indexes)}: a build did not end (${(e as Error).message}): ${incompleteText(this.indexes)}. The next reload goes on with it`);
  }

  private async erase(target: AdminTarget): Promise<void> {
    const gone = Object.entries(this.state.indexes).filter(([id, r]) => r.removed > r.erased && r.removed > r.build && (r.projection || !this.indexes.some((i) => i.id === id)));
    if (!gone.length) return;
    const { missed, error } = await removeIndexes({ target }, gone.map(([id, r]) => ({ id, upTo: r.removed })));
    if (missed.length) throw new Error(error ?? "an index bucket did not answer");
    for (const [, r] of gone) r.erased = r.removed;
    this.save();
  }

  private async start(target: AdminTarget, fresh: readonly IndexRef[]): Promise<void> {
    const builds = fresh.map((i) => ({ ...i, build: this.next(i, "build").build }));
    // The numbers are used from here on, whatever happens next.
    this.save();
    const said = await announce({ target }, builds.map((b) => ({ ...b, since: this.state.indexes[b.id]!.removed + 1 })));
    for (const [i, b] of builds.entries()) this.heard(b, said[i]!.least, incsDigest(said[i]!.incs));
    this.save();
  }

  /** What the buckets answered to the announcement of `b`; a later build that one of them knows ends this one. */
  private heard(b: IndexBuild, least: number, incs: string): void {
    const r = this.state.indexes[b.id]!;
    if (least <= b.build && (r.incs === null || r.incs === incs)) return void (r.incs = incs);
    this.spend(b.id, Math.max(least, b.build));
    throw new Error(`${b.name}: the index buckets are not those of the build ${b.build}`);
  }

  /** The build can never end: the next one is above `above`. */
  private spend(id: string, above: number): void {
    const r = this.state.indexes[id]!;
    this.state.indexes[id] = { ...r, build: Math.max(r.build, above), ready: 0, incs: null };
    this.save();
  }

  /** The walk of the deploy, over the local shards. The answer is how many there are. */
  private async walk(target: AdminTarget, builds: readonly IndexBuild[]): Promise<number> {
    const said = await announce({ target }, builds.map((b) => ({ ...b, since: this.state.indexes[b.id]!.removed + 1 })));
    for (const [i, b] of builds.entries()) this.heard(b, said[i]!.least, incsDigest(said[i]!.incs));
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.min(ms, 250)));
    const done = new Set<string>();
    const ask = async (shard: string) => {
      const r = await askShard(target, builds, shard);
      if (!r) done.add(shard);
      return r;
    };
    try {
      const main = await untilLive(ask, sleep);
      const { failed, stopped } = await walkShards({ label: nounOf(builds), doing: "asking", done: "done", main, ask, catalog: () => runtimeCatalog(target), rate: 1_000, workingMs: WORKING_MS, sleep });
      if (stopped !== undefined || failed.length) throw new Error(stopped ?? `${failed[0]!.shard}: ${failed[0]!.error}`);
    } catch (e) {
      if (e instanceof WalkStop && e.later) this.spend(e.later.build.id, e.later.above);
      throw e;
    }
    const { lost, missing } = await giveReady({ target }, builds, said);
    if (lost) this.spend(lost.id, lost.build);
    if (lost || missing !== null) throw new Error(missing ?? `${lost!.name}: an index bucket lost its data`);
    for (const b of builds) this.state.indexes[b.id]!.ready = b.build;
    this.save();
    return done.size;
  }
}
