/** #670: `shardOf` names the Auth shard that a renewal's `verify` asks, so that the runtime counts its checks per shard. */
import { expect, it, vi } from "vitest";
import { apiKeySuffix, taggedRandom } from "../../src/routing.ts";

const vars = vi.hoisted(() => ({ EMBER_AUTH_SHARDS: "4", EMBER_AUTH_PLACE_KEY: "5a".repeat(32) }) as Record<string, string>);
vi.mock("cloudflare:workers", () => ({ DurableObject: class {}, env: vars }));

const { defineAuth, authStaticSettings } = await import("../../src/index.ts");
const { emberAuth } = await import("../../src/worker.ts");
const { emberAuthLazy } = await import("../../src/lazy.ts");

const config = (shards?: number) =>
  defineAuth({
    baseURL: "https://app.test",
    emailAndPassword: { enabled: true },
    ember: { claims: () => ({}), ...(shards ? { shards } : {}) },
  });

/** The Auth shards whose `lookupSession` was called. */
function cluster() {
  const asked: number[] = [];
  const AUTH = {
    idFromName: (name: string) => name,
    get: (id: string) => ({
      async lookupSession() {
        asked.push(Number(/:(\d+)$/.exec(id)?.[1] ?? 0));
        return null;
      },
    }),
  };
  return { asked, env: { AUTH, BETTER_AUTH_SECRET: "shard-of-secret-0123456789abcdef", ...vars } as never };
}

it.each(["emberAuth", "emberAuthLazy"])("%s: the shard that the renewal asks, by the session's id, the token, or the API key", async (which) => {
  const { asked, env } = cluster();
  const c = config(4);
  const auth =
    which === "emberAuth"
      ? emberAuth(c, { project: "shard-of", apiKeys: true, env })
      : emberAuthLazy(async () => ({ default: c }), { project: "shard-of-lazy", apiKeys: true, static: authStaticSettings(c)!, env });
  for (let k = 0; k < 4; k++) {
    // The token's own shard is another one than its session's id says: the id decides.
    const cases: Array<[string, { sid?: string }]> = [
      [taggedRandom((k + 1) % 4), { sid: taggedRandom(k) }],
      [taggedRandom(k), {}],
      ["ek".repeat(30) + apiKeySuffix(k), {}],
    ];
    for (const [token, renewal] of cases) {
      asked.length = 0;
      expect(await auth.verify(token, { renewal: { subject: "ann", used: false, ...renewal } })).toBeNull();
      expect(asked).toEqual([k]);
      expect(auth.shardOf(token, renewal)).toBe(k);
    }
  }
});

it("one Auth object: no shard is named, so the runtime keeps one count", () => {
  const kept = { ...vars };
  for (const k of Object.keys(vars)) delete vars[k];
  try {
    const { env } = cluster();
    const c = config();
    const token = taggedRandom(3);
    expect(emberAuth(c, { project: "one", env }).shardOf(token, { sid: token })).toBeUndefined();
    expect(emberAuthLazy(async () => ({ default: c }), { project: "one-lazy", static: authStaticSettings(c)!, env }).shardOf(token, {})).toBeUndefined();
  } finally {
    Object.assign(vars, kept);
  }
});
