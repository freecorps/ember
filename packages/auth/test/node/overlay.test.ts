/** `src/overlay.ts` (#497): the one way Ember changes an app's options and plugins, and every place that uses it. */
import type { BetterAuthOptions, BetterAuthPlugin } from "better-auth";
import { genericOAuth, magicLink, organization } from "better-auth/plugins";
import { describe, expect, it } from "vitest";
import { resolveAuthOptions } from "../../src/options.ts";
import { overlay, sectionOf, viewOf, wrapped } from "../../src/overlay.ts";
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
  });

  it("deletes a property of the original, from the view alone", () => {
    const o = Object.freeze({ a: 1, b: 1 }) as { a?: number; b?: number };
    const v = overlay(o, { b: 2 });
    delete v.a;
    delete v.b;
    expect([v.a, "a" in v, v.b, "b" in v, Object.keys(v), { ...o }]).toEqual([undefined, false, undefined, false, [], { a: 1, b: 1 }]);
    v.a = 3;
    expect({ ...v }).toEqual({ a: 3 });
  });

  it("can be frozen: a hook that denies cannot be replaced", () => {
    const o = { a: 1 } as { a: number; b?: number; c?: number };
    const v = overlay(o, { b: 2 });
    Object.freeze(v);
    expect(Object.isFrozen(v)).toBe(true);
    for (const write of [() => (v.a = 5), () => (v.b = 5), () => (v.c = 5), () => delete (v as Partial<typeof v>).a]) expect(write).toThrow(TypeError);
    expect({ ...v }).toEqual({ a: 1, b: 2 });
    o.a = 9;
    expect([v.a, Object.isFrozen(o)]).toEqual([1, false]);
  });

  it("an object that inherits from the view gets its own properties; the view's stay", () => {
    const v = overlay({ a: 1, b: 1, get g() { return 1; } } as Record<string, number>, { b: 2, get c() { return 3; } } as Record<string, number>);
    const child = Object.create(v) as Record<string, number>;
    for (const k of ["a", "b", "c", "d", "g"]) child[k] = 9;
    expect({ ...child }).toEqual({ a: 9, b: 9, c: 9, d: 9, g: 9 });
    expect({ ...v }).toEqual({ a: 1, g: 1, b: 2, c: 3 });
  });

  it("a partial definition keeps the rest of the property", () => {
    const v = overlay({ a: 1 }, {});
    Object.defineProperty(v, "a", { value: 2 });
    expect(Object.getOwnPropertyDescriptor(v, "a")).toEqual({ value: 2, writable: true, enumerable: true, configurable: true });
    Object.defineProperty(v, "a", { writable: false });
    expect(v.a).toBe(2);
    expect(() => (v.a = 3)).toThrow(TypeError);
  });

  it("a property made non-configurable is still written, and cannot be deleted", () => {
    const v = overlay({ a: 1 } as { a?: number }, {});
    Object.defineProperty(v, "a", { configurable: false });
    v.a = 2;
    expect(Object.getOwnPropertyDescriptor(v, "a")).toEqual({ value: 2, writable: true, enumerable: true, configurable: false });
    expect(() => delete v.a).toThrow(TypeError);
  });

  it("a getter of the original's class is written over; its setter, which the getter would not see, does not run", () => {
    const o = new (class {
      #hook = "app";
      get hook() {
        return this.#hook;
      }
      set hook(v) {
        this.#hook = v;
      }
    })();
    const v = overlay(o, {});
    v.hook = "denies";
    expect([v.hook, o.hook]).toEqual(["denies", "app"]);
  });

  it("structuredClone takes a spread of the view, not the view", () => {
    const v = overlay({ a: 1 }, { b: 2 } as object);
    expect(() => structuredClone(v)).toThrow();
    expect(structuredClone({ ...v })).toEqual({ a: 1, b: 2 });
  });

  // Every operation at once, against the ordinary object the view stands for.
  it("behaves as an ordinary object under random operations, and never changes the original", () => {
    let seed = 497;
    const pick = <T>(of: readonly T[]): T => of[(seed = (seed * 1103515245 + 12345) % 2 ** 31) % of.length]!;
    const settable = (value: number, k: string) => ({ get: () => value, set(this: object, x: unknown) { Object.defineProperty(this, k, { value: x, writable: true, enumerable: true, configurable: true }); }, enumerable: true, configurable: true });
    const KEYS = ["a", "b", "g", "x", "y", "n"] as const;
    const attempt = (f: () => unknown) => {
      try {
        return f();
      } catch (e) {
        return (e as Error).name;
      }
    };
    const shape = (o: object) => Object.fromEntries(Reflect.ownKeys(o).map((k) => {
      const { get, set, ...d } = Object.getOwnPropertyDescriptor(o, k)!;
      return [k, { ...d, get: typeof get, set: typeof set, read: Reflect.get(o, k) as unknown }];
    }));
    for (let round = 0; round < 400; round++) {
      const app = { a: 1, b: 2, get g() { return 3; }, x: 4 };
      if (round % 2) Object.freeze(app);
      const before = shape(app);
      const view = overlay<object>(app, { x: 5, get y() { return 6; } });
      const plain = Object.defineProperties({}, { ...Object.getOwnPropertyDescriptors({ a: 1, b: 2 }), g: settable(3, "g"), x: { value: 5, writable: true, enumerable: true, configurable: true }, y: settable(6, "y") }) as object;
      const log: string[] = [];
      for (let i = 0; i < 12; i++) {
        const [k, value] = [pick(KEYS), 10 + i];
        const flag = () => pick([{}, { writable: false }, { writable: true }, { enumerable: false }, { configurable: false }, { value }, { value, configurable: false }, { get: () => value }] as PropertyDescriptor[]);
        const op = pick(["set", "set", "define", "define", "delete", "child", "assign", "prevent", "seal", "freeze"] as const);
        // Sealing ends a run early: seldom.
        if ((op === "prevent" || op === "seal" || op === "freeze") && pick([0, 1, 2]) > 0) continue;
        const d = flag();
        log.push(`${op} ${k} ${JSON.stringify(d)}`);
        const run = (o: object) => attempt(() => {
          if (op === "set") return Reflect.set(o, k, value);
          if (op === "define") return Reflect.defineProperty(o, k, d);
          if (op === "delete") return Reflect.deleteProperty(o, k);
          if (op === "assign") return void Object.assign(o, { [k]: value, n: value });
          if (op === "prevent") return void Object.preventExtensions(o);
          if (op === "seal") return void Object.seal(o);
          if (op === "freeze") return void Object.freeze(o);
          const child = Object.create(o) as object;
          return [Reflect.set(child, k, value), shape(child)];
        });
        expect(run(view), log.join("\n")).toEqual(run(plain));
        expect(shape(view), log.join("\n")).toEqual(shape(plain));
        expect([KEYS.map((x) => x in view), { ...view }, Object.isFrozen(view), Object.isSealed(view)], log.join("\n")).toEqual([KEYS.map((x) => x in plain), { ...plain }, Object.isFrozen(plain), Object.isSealed(plain)]);
      }
      expect(shape(app)).toEqual(before);
    }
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

describe("viewOf and wrapped", () => {
  it("answers one view per app object, also when there is none, so a write to it stays", () => {
    let app: { a?: number } | undefined;
    const view = viewOf(() => app, (o) => overlay(o, {}));
    view().a = 1;
    expect(view().a).toBe(1);
    const first = (app = { a: 2 });
    expect(view().a).toBe(2);
    view().a = 3;
    app = { a: 4 };
    expect(view().a).toBe(4);
    app = first;
    expect([view().a, first.a]).toEqual([3, 2]);
  });

  it("a value written over a wrapped one is wrapped too, and may call the one it replaces", () => {
    type O = { f(): string };
    const app: O = { f: () => "app" };
    const v = overlay(app, wrapped<O, "f">({} as O, "f", () => app.f, (f) => () => `ember(${f()})`));
    const existing = v.f;
    v.f = () => `plugin(${existing()})`;
    expect([v.f(), v.f(), app.f()]).toEqual(["ember(plugin(ember(app)))", "ember(plugin(ember(app)))", "app"]);
  });
});

describe("sectionOf", () => {
  it("is an ordinary object of the values, each read once, in order; the original is not written", () => {
    let reads = 0;
    const o = Object.freeze({ z: 1, get y() { return ++reads; }, x: 1 }) as { z: number; y: number; x: number; w?: number };
    const s = sectionOf(o, { z: 2, w: 3 });
    expect([Object.entries(s), s.y, reads]).toEqual([[["z", 2], ["y", 1], ["x", 1], ["w", 3]], 1, 1]);
    s.x = 5;
    expect([s.x, o.x, structuredClone(s).x]).toEqual([5, 1, 5]);
    expect(sectionOf<{ a?: number }>(undefined, { a: 1 })).toEqual({ a: 1 });
  });

  it("has the methods and accessors of the original's class, run on the original", () => {
    class Section {
      #from = "private";
      own = 1;
      send() {
        return this.#from;
      }
      get from() {
        return this.#from;
      }
    }
    const { send, from, own } = sectionOf(new Section(), { own: 2 });
    expect([send(), from, own]).toEqual(["private", "private", 2]);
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

  it("the core sections: values fixed at the start, the senders read each time, methods run on the app's object, which may be frozen", async () => {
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
    // What Ember replaces at every N is read once, so nothing in it changes under what the Auth DO computed from it.
    limit = 2;
    expect(read()).toEqual([1, false, 128, 1, 1]);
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

  it("a sender the app did not set is not a key, and one an init writes waits for the commit too", async () => {
    const o = resolve({ emailAndPassword: { enabled: true }, emailVerification: { sendOnSignUp: true }, user: { deleteUser: { enabled: true, sendDeleteAccountVerification: async () => undefined } }, plugins: [organization()] });
    const { options } = pluginOf<{ options: object }>(o, "organization");
    expect(["sendResetPassword" in o.emailAndPassword!, "sendVerificationEmail" in o.emailVerification!, "changeEmail" in o.user!, "sendInvitationEmail" in options]).toEqual([false, false, false, false]);
    const sent: string[] = [];
    o.user!.deleteUser!.sendDeleteAccountVerification = async () => void sent.push("init");
    const queued: Array<() => Promise<unknown>> = [];
    await sendScope.run((s) => void queued.push(s), () => o.user!.deleteUser!.sendDeleteAccountVerification!({} as never));
    expect([sent.length, queued.length]).toEqual(N > 1 ? [0, 1] : [1, 0]);
  });

  it.runIf(N > 1)("a hook written in place runs after the registration of its user, on this Auth DO's options only", async () => {
    const log: string[] = [];
    const given = Object.freeze({ organizationHooks: Object.freeze({ beforeAddTeamMember: async () => void log.push("app") }) });
    const o = resolveAuthOptions({ plugins: [organization(given)] }, { project: "p", shards: { ...shards, refAdd: async (u) => void log.push(`refAdd ${u}`) } });
    const { options } = pluginOf<{ options: { organizationHooks: { beforeAddTeamMember(d: unknown): Promise<unknown> } } }>(o, "organization");
    const d = { teamMember: { userId: "u" }, organization: { id: "o" } };
    await options.organizationHooks.beforeAddTeamMember(d);
    options.organizationHooks.beforeAddTeamMember = async () => void log.push("plugin");
    await options.organizationHooks.beforeAddTeamMember(d);
    await given.organizationHooks.beforeAddTeamMember();
    expect(log).toEqual(["refAdd u", "app", "refAdd u", "plugin", "app"]);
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
