/** `src/overlay.ts` (#497): the one way Ember changes an app's options and plugins, and every place that uses it. */
import type { BetterAuthOptions, BetterAuthPlugin } from "better-auth";
import { genericOAuth, magicLink, organization } from "better-auth/plugins";
import { describe, expect, it } from "vitest";
import { resolveAuthOptions } from "../../src/options.ts";
import { overlay } from "../../src/overlay.ts";
import { apiKey } from "../../src/plugins.ts";
import type { ShardHooks } from "../../src/shards/placement.ts";
import { DEFERRED, deferSends, sendScope } from "../../src/shards/sends.ts";

describe("overlay", () => {
  class Private {
    #n = 0;
    own = "own";
    get next() {
      return ++this.#n;
    }
    count() {
      return this.#n;
    }
    self() {
      return this;
    }
  }

  it("reads a getter and calls a method on the original, each time", () => {
    const o = new Private();
    const v = overlay(o, {});
    expect([v.next, v.next, v.count(), o.count()]).toEqual([1, 2, 2, 2]);
    expect(v.self()).toBe(o);
    expect(v).toBeInstanceOf(Private);
    expect(v.count).toBe(v.count);
    // Another `this` is the caller's.
    const other = {};
    expect(v.self.call(other as Private)).toBe(other);
  });

  it("shows a later change of the original, unless it is overlaid", () => {
    const o = { a: 1, b: 1 };
    const v = overlay(o, { b: 2 });
    o.a = o.b = 3;
    expect({ ...v }).toEqual({ a: 3, b: 2 });
  });

  it("takes writes over a frozen object and a getter without a setter, and leaves the original alone", () => {
    const o = Object.freeze({ a: 1, get b() { return 1; }, c: 1 }) as { a: number; b: number; c: number; d?: number };
    const v = overlay(o, { get c() { return 2; } });
    v.a = v.b = v.c = v.d = 5;
    expect({ ...v }).toEqual({ a: 5, b: 5, c: 5, d: 5 });
    Object.defineProperty(v, "a", { get: () => 6, configurable: true });
    expect(v.a).toBe(6);
    expect({ ...o }).toEqual({ a: 1, b: 1, c: 1 });
    delete v.d;
    expect("d" in v).toBe(false);
    expect(() => delete (v as Partial<typeof v>).c).toThrow(TypeError);
  });

  it("has the original's keys, in its order, and describes a getter without running it", () => {
    let runs = 0;
    const o = { z: 1, get y() { return ++runs; }, x: 1 };
    const v = overlay<Record<string, number>>(o, { w: 1, z: 2 });
    expect(Object.keys(v)).toEqual(["z", "y", "x", "w"]);
    expect("y" in v && Object.hasOwn(v, "y")).toBe(true);
    const copy = Object.defineProperties({}, Object.getOwnPropertyDescriptors(v)) as typeof v;
    expect(runs).toBe(0);
    expect([copy.y, copy.y, runs]).toEqual([1, 2, 2]);
  });

  it("can be overlaid again", () => {
    const o = new Private();
    const v = overlay(overlay(o, { own: "first" }), { own: "second" });
    expect([v.next, v.count(), v.own, o.own]).toEqual([1, 1, "second", "own"]);
    expect(v.self()).toBe(o);
  });
});

const shards: ShardHooks = {
  generateId: () => "id",
  aroundCreate: (_m, data, run) => run(data),
  sessionIds: () => ({ id: "s", token: "t" }),
  magicLinkToken: () => "tagged",
  apiKeySuffix: () => "-e0",
  carrying: (_id, fn) => fn(),
};
const password = { hash: async () => "h", verify: async () => true };

describe.each([1, 4])("resolveAuthOptions, N = %i", (N) => {
  const resolve = (config: BetterAuthOptions) => {
    const o = resolveAuthOptions(config, { project: "p", password, ...(N > 1 ? { shards } : {}) });
    if (N > 1) deferSends(o);
    return o;
  };
  const pluginOf = <P>(o: BetterAuthOptions, id: string) => o.plugins!.find((p) => p.id === id) as P;

  it("the core sections: getters are read each time, methods run on the app's object, which may be frozen", async () => {
    const sent: string[] = [];
    let limit = 1;
    class Reset {
      #from = "reset";
      enabled = true;
      async sendResetPassword() {
        sent.push(this.#from);
      }
    }
    const config: BetterAuthOptions = {
      emailAndPassword: new Reset(),
      emailVerification: Object.freeze({ get sendVerificationEmail() { const n = limit; return async () => void sent.push(`verify ${n}`); } }),
      user: Object.freeze({ deleteUser: Object.freeze({ enabled: true, sendDeleteAccountVerification: async () => void sent.push("delete") }) }),
      session: Object.freeze({ get expiresIn() { return limit; }, cookieCache: Object.freeze({ maxAge: 7 }) }),
      advanced: { get useSecureCookies() { return limit > 1; }, ipAddress: { get ipv6Subnet() { return limit > 1 ? 64 : 128; } } } as never,
      rateLimit: { get window() { return limit; }, customRules: { "/x": false, get "/y"() { return { window: limit, max: 1 }; } } },
    };
    const o = resolve(config);
    const read = () => [o.session!.expiresIn, o.advanced!.useSecureCookies, o.advanced!.ipAddress!.ipv6Subnet, o.rateLimit!.window, (o.rateLimit!.customRules!["/y"] as { window: number }).window];
    expect(read()).toEqual([1, false, 128, 1, 1]);
    limit = 2;
    expect(read()).toEqual([2, true, 64, 2, 2]);
    expect([o.session!.cookieCache!.maxAge, o.session!.cookieCache!.enabled, o.emailAndPassword!.enabled, o.emailAndPassword!.password]).toEqual([7, true, true, password]);
    expect(Object.keys(o.rateLimit!.customRules!).slice(0, 2)).toEqual(["/x", "/y"]);

    const send = async () => {
      await o.emailAndPassword!.sendResetPassword!({} as never);
      await o.emailVerification!.sendVerificationEmail!({} as never);
      await o.user!.deleteUser!.sendDeleteAccountVerification!({} as never);
    };
    await send();
    expect(sent.splice(0)).toEqual(["reset", "verify 2", "delete"]);
    if (N === 1) return;
    // In a transaction's run each waits for the commit (RC17).
    const queued: Array<() => Promise<unknown>> = [];
    await sendScope.run((s) => void queued.push(s), send);
    expect(sent).toEqual([]);
    for (const s of queued) await s();
    expect(sent).toEqual(["reset", "verify 2", "delete"]);
  });

  it.each(["frozen", "getter"])("the organization plugin's sender, %s: queued in a run, sent once after it", async (shape) => {
    const sent: string[] = [];
    const sendInvitationEmail = async () => void sent.push("invitation");
    const given = shape === "frozen" ? Object.freeze({ sendInvitationEmail }) : { get sendInvitationEmail() { return sendInvitationEmail; } };
    const o = resolve({ plugins: [organization(given)] });
    const { options } = pluginOf<{ options: { sendInvitationEmail: ((d: unknown) => Promise<void>) & { [DEFERRED]?: true } } }>(o, "organization");
    expect(options.sendInvitationEmail[DEFERRED]).toBe(N > 1 ? true : undefined);
    expect(given.sendInvitationEmail).toBe(sendInvitationEmail);
    if (N === 1) return;
    // Two runs, the first rolled back with what it queued.
    let queued: Array<() => Promise<unknown>> = [];
    for (let run = 0; run < 2; run++) {
      queued = [];
      await sendScope.run((s) => void queued.push(s), () => options.sendInvitationEmail({}));
    }
    expect(sent).toEqual([]);
    for (const s of queued) await s();
    expect(sent).toEqual(["invitation"]);
  });

  it("a rebuilt plugin's own methods run on the app's object, which may be a class instance", () => {
    const wrapped = (plugin: BetterAuthPlugin) => {
      class Wrapped {
        #inits = 0;
        constructor() {
          Object.defineProperties(this, Object.getOwnPropertyDescriptors(plugin));
        }
        onRequest() {
          return ++this.#inits;
        }
      }
      return new Wrapped() as unknown as BetterAuthPlugin;
    };
    const plugins = [organization(), magicLink({ sendMagicLink: async () => undefined }), apiKey(), genericOAuth({ config: [{ providerId: "x", clientId: "c", discoveryUrl: "https://idp.example.test" }] })].map((p) => wrapped(p as BetterAuthPlugin));
    const o = resolve({ plugins });
    for (const { id } of plugins) expect((pluginOf<{ onRequest(): number }>(o, id)).onRequest(), id).toBe(1);
  });

  it("the magic-link sender: a class instance's method, and the token tagged only on Auth shards", async () => {
    const sent: string[] = [];
    class Sender {
      #from = "private";
      async sendMagicLink({ token }: { token: string }) {
        sent.push(`${this.#from} ${token === "tagged" ? token : "random"}`);
      }
    }
    const o = resolve({ plugins: [magicLink(Object.freeze(new Sender()))] });
    const { endpoints } = pluginOf<{ endpoints: { signInMagicLink(c: unknown): Promise<unknown> } }>(o, "magic-link");
    const context = { baseURL: "https://app.example.test/api/auth", options: {}, internalAdapter: { createVerificationValue: async () => undefined } };
    await endpoints.signInMagicLink({ body: { email: "a@example.test" }, headers: new Headers(), context });
    expect(sent).toEqual([N > 1 ? "private tagged" : "private random"]);
  });

  it("the session create hook: the app's hooks are read at each session", async () => {
    let name = "first";
    const create = { get before() { const by = name; return async (s: object) => ({ data: { ...s, by } }); } };
    const o = resolve({ databaseHooks: Object.freeze({ session: Object.freeze({ create }) }) as never });
    const run = async () => (await o.databaseHooks!.session!.create!.before!({ userId: "u" } as never, null)) as { data: { by: string } };
    expect((await run()).data.by).toBe("first");
    name = "second";
    expect((await run()).data.by).toBe("second");
  });
});
