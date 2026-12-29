// Where each parent of a snapshot goes, for its children (docs/design/import-at-scale.md §2, "Routes of parents"): 17 to 34 bytes a
// document, whatever its id and shard. A `Map` of strings takes 190 to 450, and a large snapshot has tens of millions.

/** Id → shard; null: it goes to none. */
export class Routes {
  /** By place: 64 bits of the id's hash, and the number of its shard in `names` and one (0: the place is free). */
  private hashes = new Uint32Array(2 * 1024);
  private shards = new Uint32Array(1024);
  private used = 0;
  private readonly names: Array<string | null> = [];
  private readonly numbers = new Map<string | null, number>();
  /** Ids whose hash another id has: with their text. (Or that were set twice: the last one counts.) */
  private readonly apart = new Map<string, string | null>();
  private readonly hash: (id: string) => readonly [number, number];

  /** `hash`: for a test, which makes ids collide. */
  constructor(hash = hash64) {
    this.hash = hash;
  }

  set(id: string, shard: string | null): void {
    if (this.used * 10 >= this.shards.length * 7) this.grow();
    const [a, b] = this.hash(id);
    const at = this.place(a, b);
    if (this.shards[at]) return void this.apart.set(id, shard);
    let n = this.numbers.get(shard);
    if (n === undefined) this.numbers.set(shard, (n = this.names.push(shard)));
    [this.hashes[2 * at], this.hashes[2 * at + 1], this.shards[at]] = [a, b, n];
    this.used++;
  }

  /** undefined: there is no such id. */
  get(id: string): string | null | undefined {
    if (this.apart.size && this.apart.has(id)) return this.apart.get(id);
    const [a, b] = this.hash(id);
    const n = this.shards[this.place(a, b)]!;
    return n ? this.names[n - 1] : undefined;
  }

  /** The place that has the hash, or the free one where it goes. */
  private place(a: number, b: number): number {
    const mask = this.shards.length - 1;
    let at = a & mask;
    while (this.shards[at] && (this.hashes[2 * at] !== a || this.hashes[2 * at + 1] !== b)) at = (at + 1) & mask;
    return at;
  }

  private grow(): void {
    const [hashes, shards] = [this.hashes, this.shards];
    this.hashes = new Uint32Array(2 * hashes.length);
    this.shards = new Uint32Array(2 * shards.length);
    for (let i = 0; i < shards.length; i++) {
      if (!shards[i]) continue;
      const at = this.place(hashes[2 * i]!, hashes[2 * i + 1]!);
      [this.hashes[2 * at], this.hashes[2 * at + 1], this.shards[at]] = [hashes[2 * i]!, hashes[2 * i + 1]!, shards[i]!];
    }
  }
}

/** Two hashes of 32 bits (cyrb53's). Nobody chooses the ids: a snapshot has those that Convex made. */
export function hash64(id: string): readonly [number, number] {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < id.length; i++) {
    const c = id.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return [a >>> 0, b >>> 0];
}
