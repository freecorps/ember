// The fake account for replicated-rr1.ts's local dry run (`--fake`): the same `Account` calls the real run makes, served
// in memory, with the bench Worker on Miniflare (one instance plays both workers.dev and the custom domain). It lets
// the whole script run locally: deploy, the hostname-free check, attach, the measurements, teardown on error or
// abort, and the verification by listing. Nothing here reaches Cloudflare.

import { createRequire } from "node:module";
import { join } from "node:path";
import type { Account, DnsRecord, Inventory } from "./replicated-rr1.ts";

const require = createRequire(join(import.meta.dir, "../../../../packages/cli/package.json"));

type Mf = { ready: Promise<URL>; dispose(): Promise<void>; getR2Bucket(name: string): Promise<{ list(o?: unknown): Promise<{ objects: { key: string }[] }>; delete(k: string | string[]): Promise<void> }> };

export interface FakeOptions {
  /** The Custom Domain's DNS record survives its detach (exercises the teardown's own DNS deletion). */
  leaveDnsAfterDetach?: boolean;
  /** Pre-existing records and domains on the fake zone (they must survive untouched). */
  preexisting?: { dns: string[]; domains: { hostname: string; service: string }[] };
}

export class FakeAccount implements Account {
  readonly kind = "fake" as const;
  private calls = 0;
  private mf: Mf | null = null;
  private url = "";
  private seq = 0;
  private readonly dns: DnsRecord[] = [];
  private readonly domains: { id: string; hostname: string; service: string; zoneId: string }[] = [];
  private readonly buckets = new Set<string>(["some-other-bucket"]);
  private readonly scripts = new Set<string>(["some-other-worker"]);
  private readonly namespaces: { id: string; name: string; script: string }[] = [{ id: "ns-other", name: "Other", script: "some-other-worker" }];

  constructor(private readonly opts: FakeOptions = {}) {
    for (const name of opts.preexisting?.dns ?? []) this.dns.push({ id: `dns-${++this.seq}`, name, type: "A", content: "192.0.2.1" });
    for (const d of opts.preexisting?.domains ?? []) this.domains.push({ id: `dom-${++this.seq}`, ...d, zoneId: "zone-fake" });
  }

  private tick() {
    this.calls++;
  }
  apiCalls() {
    return this.calls;
  }
  secrets() {
    return ["zone-fake"];
  }
  async zone(name: string) {
    this.tick();
    return { id: "zone-fake", name };
  }
  async dnsRecords() {
    this.tick();
    return this.dns.map((r) => ({ ...r }));
  }
  async deleteDnsRecord(_zoneId: string, id: string) {
    this.tick();
    const i = this.dns.findIndex((r) => r.id === id);
    if (i < 0) throw new Error(`fake: no DNS record ${id}`);
    this.dns.splice(i, 1);
  }
  async customDomains() {
    this.tick();
    return this.domains.map(({ id, hostname, service }) => ({ id, hostname, service }));
  }
  async routes() {
    this.tick();
    return [];
  }
  async attachDomain(host: string, service: string, zoneId: string) {
    this.tick();
    if (!this.scripts.has(service)) throw new Error(`fake: no Worker ${service}`);
    if (this.domains.some((d) => d.hostname.toLowerCase() === host.toLowerCase())) throw new Error(`fake: ${host} already attached`);
    const id = `dom-${++this.seq}`;
    this.domains.push({ id, hostname: host, service, zoneId });
    this.dns.push({ id: `dns-${++this.seq}`, name: host, type: "AAAA", content: "100::" });
    return { id };
  }
  async detachDomain(id: string) {
    this.tick();
    const i = this.domains.findIndex((d) => d.id === id);
    if (i < 0) throw new Error(`fake: no Custom Domain ${id}`);
    const [d] = this.domains.splice(i, 1);
    if (!this.opts.leaveDnsAfterDetach) {
      const j = this.dns.findIndex((r) => r.name.toLowerCase() === d!.hostname.toLowerCase());
      if (j >= 0) this.dns.splice(j, 1);
    }
  }
  async createBucket(name: string) {
    this.tick();
    if (this.buckets.has(name)) throw new Error(`fake: bucket ${name} exists`);
    this.buckets.add(name);
  }
  /** The bucket's keys; null when Miniflare is gone, so its (in-memory) objects cannot be listed. */
  private async listKeys(): Promise<string[] | null> {
    if (!this.mf) return null;
    try {
      const b = await this.mf.getR2Bucket("BUCKET");
      return (await b.list({ limit: 1000 })).objects.map((o) => o.key);
    } catch {
      return null; // workerd is gone (killed with the process group)
    }
  }
  async bucketKeys() {
    this.tick();
    return (await this.listKeys()) ?? [];
  }
  async deleteObject(_bucket: string, key: string) {
    this.tick();
    if (this.mf) await (await this.mf.getR2Bucket("BUCKET")).delete(key);
  }
  async deleteBucket(name: string) {
    this.tick();
    if (!this.buckets.has(name)) return { ok: false, detail: "not found" };
    const keys = await this.listKeys();
    if (keys?.length) return { ok: false, detail: "bucket not empty" };
    this.buckets.delete(name);
    // Unlisted: Miniflare keeps R2 in memory, so its objects went with workerd. Said so, not reported as checked.
    return { ok: true, detail: keys ? "deleted" : "deleted (Miniflare gone: its in-memory objects went with it, emptiness not listed)" };
  }
  async uploadWorker(name: string, source: string, o: { bucket: string; benchToken: string }) {
    this.tick();
    if (!this.buckets.has(o.bucket)) throw new Error(`fake: no bucket ${o.bucket}`);
    const { Miniflare, convertV4MiniflareOptions } = (await import(require.resolve("miniflare"))) as { Miniflare: new (o: unknown) => Mf; convertV4MiniflareOptions: (o: unknown) => unknown };
    await this.mf?.dispose();
    this.mf = null; // a failed upload below leaves no disposed instance behind
    // Miniflare installs exit hooks on SIGINT/SIGTERM that exit at once; the script's own handler (teardown first)
    // must stay the only one, as in the real run, so the listeners Miniflare adds are removed again.
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
    const before = Object.fromEntries(signals.map((s) => [s, new Set(process.listeners(s))]));
    // Miniflare 5 takes a new config shape; the v4 options are converted by Miniflare itself (as packages/cli/src/local.ts).
    try {
      this.mf = new Miniflare(convertV4MiniflareOptions({
        workers: [
          {
            name,
            modules: [{ type: "ESModule", path: "rr1.js", contents: source }],
            compatibilityDate: "2026-10-01",
            durableObjects: { TARGET: { className: "Target", useSQLite: true } },
            r2Buckets: { BUCKET: o.bucket },
            bindings: { BENCH_TOKEN: o.benchToken, RR1_LOCAL: "1" },
          },
        ],
      }));
      this.url = (await this.mf.ready).toString().replace(/\/$/, "");
    } finally {
      // Also when Miniflare fails to start: its listeners never outlive this call.
      for (const s of signals) for (const l of process.listeners(s)) if (!before[s]!.has(l)) process.off(s, l as () => void);
    }
    this.scripts.add(name);
    if (!this.namespaces.some((n) => n.script === name)) this.namespaces.push({ id: `ns-${++this.seq}`, name: "Target", script: name });
  }
  async enableWorkersDev() {
    this.tick();
    return this.url;
  }
  customUrl() {
    return this.url;
  }
  async workerExists(name: string) {
    this.tick();
    return this.scripts.has(name);
  }
  async deleteWorker(name: string) {
    this.tick();
    if (!this.scripts.has(name)) return { ok: false, detail: "not found" };
    if (this.domains.some((d) => d.service === name)) return { ok: false, detail: "fake: a Custom Domain still points at it" };
    this.scripts.delete(name);
    // As on Cloudflare: the real runs listed the account's DO namespaces back at their total right after deleting
    // the Worker (17 before and after every run), so its namespace goes with it and teardown needs no step for it.
    for (let i = this.namespaces.length - 1; i >= 0; i--) if (this.namespaces[i]!.script === name) this.namespaces.splice(i, 1);
    // The bucket's objects outlive the script on Cloudflare; the fake keeps Miniflare up until dispose() for them.
    return { ok: true, detail: "deleted" };
  }
  async doNamespaces(script: string) {
    this.tick();
    return this.namespaces.filter((n) => n.script === script).map(({ id, name }) => ({ id, name }));
  }
  async inventory(): Promise<Inventory> {
    this.tick();
    const bench = (n: string) => n.startsWith("ember-bench-");
    return {
      totals: { workers: this.scripts.size, r2Buckets: this.buckets.size, doNamespaces: this.namespaces.length, queues: 0, d1: 0 },
      emberBench: {
        workers: [...this.scripts].filter(bench),
        r2Buckets: [...this.buckets].filter(bench),
        doNamespaces: this.namespaces.filter((n) => bench(n.script)).map((n) => `${n.script}:${n.name}`),
        queues: [],
        d1: [],
      },
    };
  }
  async graphql() {
    return null;
  }
  async dispose() {
    await this.mf?.dispose();
    this.mf = null;
  }
}
