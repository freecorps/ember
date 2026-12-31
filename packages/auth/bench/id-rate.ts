/**
 * #1145: how many rows a second one Auth object can create, by table and by way, with nothing else to do: what the rate
 * of `id-floor.ts` has to be above. Every way runs inside the object, with no Worker, network or password hash before it,
 * so the object's own work is the only limit. (No command creates a row with an integer id: `CommandUnsupported`.)
 *
 * Run alone under the heavy lock (not part of `bun run check`):
 *   bun run bench:id-rate
 */
import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { ORIGIN, rnd } from "../test/plugins/helpers.ts";
import { magicLinks } from "../test/plugins/auth.config.ts";

const RUNS = 3;
const MS = 1_000;
type Row = Record<string, unknown>;
interface Object_ {
  fetch(r: Request): Promise<Response>;
  auth: { $context: Promise<{ internalAdapter: Record<"createUser" | "createVerificationValue", (o: Row) => Promise<Row>> & { createSession(user: string): Promise<Row> } }> };
}

it("rows a second that one Auth object creates", { timeout: 600_000 }, async () => {
  const stub = env.AUTH_TENANT_SERIAL.get(env.AUTH_TENANT_SERIAL.idFromName(`rate-${rnd()}`));
  const lines = ["| way | table | rows/s, median (min to max) |", "|---|---|---|"];
  await runInDurableObject(stub, async (instance, state) => {
    const object = instance as unknown as Object_;
    const { internalAdapter } = await object.auth.$context;
    let n = 0;
    const user = () => ({ name: "Synthetic", email: `rate-${n++}-${rnd()}@example.test`, emailVerified: false });
    const owner = String((await internalAdapter.createUser(user())).id);
    const call = async (path: string, body?: Row) => {
      const res = await object.fetch(new Request(`${ORIGIN}/api/auth${path}`, { method: body ? "POST" : "GET", redirect: "manual", headers: { "content-type": "application/json", origin: ORIGIN, "cf-connecting-ip": `198.18.${(n >> 8) % 256}.${n++ % 256}` }, ...(body ? { body: JSON.stringify(body) } : {}) }));
      await res.arrayBuffer();
      expect(res.status, path).toBeLessThan(400);
    };
    const ways: Array<[way: string, table: string, make: () => Promise<unknown>, prepare?: () => Promise<unknown>]> = [
      ["a request: `/sign-in/magic-link`", "verification", () => call("/sign-in/magic-link", { email: `rate-${n}@example.test` })],
      ["a request: that link opened, somebody new", "session", () => call(`/magic-link/verify?token=${magicLinks.pop()!.token}`)],
      ["Better Auth's adapter in a loop", "user", () => internalAdapter.createUser(user())],
      ["Better Auth's adapter in a loop", "session", () => internalAdapter.createSession(owner)],
      ["Better Auth's adapter in a loop", "verification", () => internalAdapter.createVerificationValue({ identifier: `rate-${n++}`, value: "x", expiresAt: new Date(Date.now() + 60_000) })],
    ];
    const count = (table: string) => Number(state.storage.sql.exec(`SELECT count(*) AS n FROM "${table}"`).one().n);
    for (const [way, table, make] of ways) {
      const rates: number[] = [];
      for (let run = 0; run < RUNS; run++) {
        const links = way.includes("opened") ? magicLinks.length : Infinity;
        const [before, start] = [count(table), performance.now()];
        for (let i = 0; i < links && performance.now() - start < MS; i++) await make();
        rates.push(((count(table) - before) * 1000) / (performance.now() - start));
      }
      rates.sort((a, b) => a - b);
      lines.push(`| ${way} | \`${table}\` | ${[rates[1]!, rates[0]!, rates[2]!].map((r) => Math.round(r).toLocaleString("en")).join(" / ")} |`);
    }
  });
  console.log(lines.join("\n"));
});
