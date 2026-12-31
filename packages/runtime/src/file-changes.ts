// When a file last changed with no commit that says so (#887): its upload was confirmed or refused, or it was deleted or collected. The live
// queries that read it run again (`Shard.filesMoved`). This is for the clients that were away: they come back with the version of what they
// hold (`resume`), and the change log knows documents only. So the shard's meta says up to which version an answer that read files may be old.
//
// The rule: the mark is never lower than a version at which a client can hold the old answer. A client holds all its values as of the newest
// version that it was sent, whatever that patch was about. So who is subscribed hears of a file before the version goes past its mark:
// `Shard.committing`, through which every commit goes, first sends what is not told yet.

/** `<version> <deploy>/<rule>` in `_ember_rt_meta`. A runtime that does not know it leaves it alone. */
const FILES_CHANGED = "files_changed";

interface FileChangesHost {
  getMeta(k: string): string | null;
  setMeta(k: string, v: string): void;
  /** `defineApp({ storage: { deleteInUse } })`: under the other rule, a file that was deleted answers otherwise. */
  rule(): string;
}

export class FileChanges {
  /** What the start of this instance found. */
  private floor = 0;
  private tag = "";
  /** The stored version. Undefined: read it (a transaction that wrote it may have been undone). */
  private at: number | undefined = undefined;

  constructor(private readonly host: FileChangesHost) {}

  /**
   * At each start: `from` is the deploy that the shard ran under until now, `to` the one from now on, in whose transaction this is. What is
   * stored counts only if the runtime of `from` kept it. An older one (before an upgrade, or for the time of a rollback) wrote nothing here, and
   * its files may have changed at any version up to `version`, the shard's own. One row written for each deploy. `null`: the Worker has no
   * `EMBER_VERSION`, so nothing tells whether an older release ran since the last start: what is stored never counts, and no row is written
   * for a start.
   */
  start(from: string | null, to: string | null, version: number): void {
    const [at, tag] = (this.host.getMeta(FILES_CHANGED) ?? "").split(" ");
    const kept = from !== null && tag === this.tagOf(from);
    this.tag = this.tagOf(to);
    this.floor = kept ? Number(at) : version;
    this.at = undefined;
    if (tag !== this.tag || (to !== null && !kept)) this.host.setMeta(FILES_CHANGED, `${this.floor} ${this.tag}`);
  }

  /** In the transaction of the change. `version`: the last one at which somebody may still have got the answer from before. */
  changed(version: number): void {
    if (this.stored() < version) this.host.setMeta(FILES_CHANGED, `${version} ${this.tag}`);
    this.at = undefined;
  }

  /** An answer that read files, of this version or an earlier one, may be old. Never asked inside a transaction. */
  last(): number {
    return Math.max(this.floor, (this.at ??= this.stored()));
  }

  private stored(): number {
    return Number(this.host.getMeta(FILES_CHANGED)?.split(" ")[0] ?? -1);
  }

  private tagOf(deploy: string | null): string {
    return `${deploy ?? ""}/${this.host.rule()}`;
  }
}
