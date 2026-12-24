import { v } from "@freecorps/ember-values";
import { afterEach, describe, expect, test, vi } from "vitest";
import { defineApp, defineComponent, type OriginsInput } from "../src/index.ts";

const vars = { WEB_URL: v.string(), ADMIN_URL: v.optional(v.string()), LIST: v.string() };
const app = (origins: OriginsInput<typeof vars>) => defineApp({ env: vars, origins }).origins!;
const allowed = (origins: OriginsInput<typeof vars>, env: object = {}) => [...app(origins).allowed(env)];
const said = (origins: OriginsInput<typeof vars>, env: object = {}, secrets: string[] = []) => app(origins).check(env, secrets).map((p) => `${p.level}: ${p.message}`);

afterEach(() => void vi.restoreAllMocks());
const logs = () => vi.spyOn(console, "error").mockImplementation(() => {});

test("no option, nothing there; and what is neither a list nor a function is refused", () => {
  expect("origins" in defineApp()).toBe(false);
  for (const wrong of ["https://a.com", null, {}, 1]) expect(() => defineApp({ origins: wrong as never })).toThrow("defineApp: origins must be a list");
});

test("a list, or a function of the env; components do not take it away", () => {
  expect(allowed(["https://app.example.com", "http://localhost:5173"])).toEqual(["https://app.example.com", "http://localhost:5173"]);
  expect(allowed((env) => [env.WEB_URL, env.ADMIN_URL], { WEB_URL: "https://a.com", ADMIN_URL: "https://b.com:8443" })).toEqual(["https://a.com", "https://b.com:8443"]);
  expect(allowed((env) => (env.LIST ?? "").split(","), { LIST: "https://a.com,https://b.com" })).toEqual(["https://a.com", "https://b.com"]);
  expect(allowed([])).toEqual([]);
  const used = defineApp({ origins: ["https://a.com"] }).use(defineComponent({ name: "one", functions: {} }));
  expect([...used.origins!.allowed({})]).toEqual(["https://a.com"]);
  const list = ["https://a.com"];
  const given = app(list);
  list.push("https://b.com");
  expect([...given.allowed({})]).toEqual(["https://a.com"]);
});

describe("an entry that is no exact origin", () => {
  const exact = "is not an exact origin: scheme, host and port as a browser sends them, with no path, no slash at the end, no default port and no upper case";
  const http = "is http:, which is only for localhost and 127.0.0.1";
  const scheme = "has to start with https://";
  test.each([
    ["*", "has a wildcard: each origin has to be named"],
    ["https://*.example.com", "has a wildcard: each origin has to be named"],
    ["null", '"null" is the origin of any sandboxed page: it cannot be allowed'],
    ["https://a.com/", exact],
    ["https://a.com/path", exact],
    ["https://a.com?x", exact],
    ["https://a.com#", exact],
    ["https://a.com:443", exact],
    ["https://A.com", exact],
    ["https://bücher.example", exact],
    ["https://user@a.com", exact],
    ["https://.a.com", exact],
    ["https://a..com", exact],
    ["https://a.com.", exact],
    [" https://a.com", exact],
    ["https://a.com\n", exact],
    ["https:\\\\a.com", exact],
    ["https://a.com,https://b.com", exact],
    ["a.com", "is not an origin, such as https://app.example.com"],
    ["localhost:3000", scheme],
    ["myapp://", scheme],
    ["chrome-extension://abcdef", scheme],
    ["file:///a", scheme],
    ["http://a.com", http],
    ["http://localhost.a.com", http],
    ["http://sub.localhost:3000", http],
    ["http://192.168.0.1:3000", http],
  ])("%j is left out, and nothing else of the list", (entry, why) => {
    const log = logs();
    expect(allowed(["https://ok.com", entry])).toEqual(["https://ok.com"]);
    expect(said(["https://ok.com", entry])).toEqual([`error: entry 2 ${JSON.stringify(entry)} ${why}`]);
    expect(log.mock.calls).toEqual([[`ember: defineApp({ origins }): entry 2 ${JSON.stringify(entry)} ${why}: it is left out`]]);
  });

  test.each(["https://xn--bcher-kva.example", "https://1.2.3.4", "https://a_b.example.com", "https://nullable.example.com"])("%s is one", (entry) => {
    expect([allowed([entry]), said([entry])]).toEqual([[entry], []]);
  });

  test("not a string, and a hole", () => {
    // eslint-disable-next-line no-sparse-arrays
    expect(said([1, , {}] as never)).toEqual(["error: entry 1 is not a string", "error: entry 2 is not set", "error: entry 3 is not a string"]);
  });
});

test("a variable without a value: its entry alone is left out, and never becomes another origin", () => {
  logs();
  const both: OriginsInput<typeof vars> = (env) => [env.WEB_URL, "https://ok.com"];
  for (const env of [{}, { WEB_URL: "" }, { WEB_URL: { a: 1 } }]) {
    expect(allowed(both, env)).toEqual(["https://ok.com"]);
    expect(said(both, env)).toEqual(["error: entry 1 is not set (no value: WEB_URL)"]);
  }
  expect(app(both).check({})[0]!.unset).toEqual(["WEB_URL"]);
  const made: OriginsInput<typeof vars> = (env) => [`https://${env.WEB_URL}.example.com`, `https://app-${env.ADMIN_URL}.example.com`, `https://${env.LIST}`];
  expect(allowed(made)).toEqual([]);
  expect(allowed(made, { WEB_URL: "", ADMIN_URL: "null", LIST: "" })).toEqual([]);
  expect(said(made)[0]).toBe('error: entry 1 has "undefined" or "null" in its host: what it is made of is not set (no value: WEB_URL, ADMIN_URL, LIST)');
});

test("a part without a value never makes another origin that somebody may own", () => {
  logs();
  const hole = 'has "undefined" or "null" in its host: what it is made of is not set';
  const parts: OriginsInput<typeof vars> = (env) => [`https://shop${env.WEB_URL}.example.com`, `https://${env.WEB_URL}shop.example.com`, `https://shop.${env.WEB_URL}example.com`, "https://ok.com"];
  expect(said(parts)).toEqual([1, 2, 3].map((n) => `error: entry ${n} ${hole} (no value: WEB_URL)`));
  expect(allowed(parts)).toEqual(["https://ok.com"]);
  expect(allowed(parts, { WEB_URL: "x" })).toHaveLength(4);
  // The price: such a name is refused while some variable that was read has no value, and says which.
  const name: OriginsInput<typeof vars> = (env) => ["https://nullable.example.com", ...(env.WEB_URL ? [env.WEB_URL] : [])];
  expect(said(name)).toEqual([`error: entry 1 ${hole} (no value: WEB_URL)`]);
  expect(said(name, { WEB_URL: "https://a.com" })).toEqual([]);

  // Empty, it leaves no trace in the text.
  const glued = "is made with a variable that has no value: put the whole origin in one variable (no value: WEB_URL)";
  expect(said(parts, { WEB_URL: "" })).toEqual([1, 2, 3].map((n) => `error: entry ${n} ${glued}`));
  expect(allowed(parts, { WEB_URL: "" })).toEqual(["https://ok.com"]);
  expect(app(parts).check({ WEB_URL: "" })[0]!.unset).toEqual(["WEB_URL"]);
  // One that is only asked about, or an entry by itself, takes no other with it.
  const asked: OriginsInput<typeof vars> = (env) => ["https://a.com", env.WEB_URL ? "https://b.com" : "https://c.com", ...(env.WEB_URL ? [new URL(env.WEB_URL).origin] : [])];
  expect(allowed(asked, { WEB_URL: "" })).toEqual(["https://a.com", "https://c.com"]);
  expect(allowed((env) => ["https://a.com", env.WEB_URL], { WEB_URL: "" })).toEqual(["https://a.com"]);
});

describe("a part without a value, however the function gets to it", () => {
  const p = (part: string) => `https://shop${part}.example.com`;
  const why = (...names: string[]) => [`error: entry 1 is made with a variable that has no value: put the whole origin in one variable (no value: ${names.join(", ")})`];
  const none = { WEB_URL: "", ADMIN_URL: "", LIST: "" };
  test.each<[string, OriginsInput<typeof vars>, object, string[]]>([
    // Another empty one, with a value in its place, would hide it.
    ["a fallback of an empty one", (env) => [env.WEB_URL || p(env.LIST!)], none, ["LIST"]],
    ["beside an empty one that has to be a URL", (env) => [p(env.LIST!), ...(env.WEB_URL ? [new URL(env.WEB_URL).origin] : [])], none, ["LIST"]],
    ["in the branch of an empty one", (env) => (env.WEB_URL ? ["https://a.com"] : [p(env.LIST!)]), none, ["LIST"]],
    ["two parts", (env) => [p(env.WEB_URL! + env.LIST!)], none, ["WEB_URL", "LIST"]],
    // Not set, and no "undefined" to tell it by.
    ["not set, with an empty default", (env) => [p(env.WEB_URL ?? "")], {}, ["WEB_URL"]],
    ["not set, joined", (env) => [["https://shop", env.WEB_URL, ".example.com"].join("")], {}, ["WEB_URL"]],
  ])("%s", (_, list, env, names) => {
    logs();
    expect([allowed(list, env), said(list, env)]).toEqual([[], why(...names)]);
  });

  // (Such a function gives what it made in earlier calls too: that is not checked, contracts.md "Origins".)
  test("what the function is asked again with never gets on the list, also of a function that adds to one it keeps", () => {
    logs();
    const kept: string[] = [];
    expect(allowed((env) => (kept.push("https://a.com", p(env.WEB_URL!)), kept), none)).toEqual(["https://a.com", p("")]);
  });

  test("the same origin written whole stays", () => {
    logs();
    expect(allowed((env) => [p(""), p(env.WEB_URL!)], none)).toEqual([p("")]);
    expect(allowed((env) => [p(env.WEB_URL ?? ""), p("")])).toEqual([p("")]);
  });

  test("a whole default, a condition, a filter and a list are no parts", () => {
    const lists: OriginsInput<typeof vars>[] = [(env) => [env.WEB_URL || "https://a.com"], (env) => [env.WEB_URL ? "https://b.com" : "https://a.com"], (env) => ["https://a.com", env.WEB_URL, env.LIST].filter(Boolean), (env) => ["https://a.com", ...(env.LIST ? env.LIST.split(",") : [])]];
    for (const list of lists) for (const env of [none, {}]) expect([allowed(list, env), said(list, env)]).toEqual([["https://a.com"], []]);
    // Read only when another has a value: it is no reason to refuse a name.
    expect(said((env) => ["https://nullable.example.com", ...(env.WEB_URL ? [env.LIST] : [])], { WEB_URL: "" })).toEqual([]);
  });
});

test("the visitor's own machine: allowed, never logged, and told to who asks", () => {
  const log = logs();
  const own = ["http://localhost:3000", "http://127.0.0.1", "https://localhost", "https://app.localhost:1", "https://127.1.2.3", "https://0.0.0.0", "https://[::1]:8443"];
  expect(allowed(own)).toEqual(own);
  expect(said(own)).toEqual(own.map((o, i) => `local: entry ${i + 1} ${JSON.stringify(o)} is an origin of the visitor's own machine`));
  expect(said((env) => [env.WEB_URL], { WEB_URL: "http://localhost:3000" })).toEqual(["local: entry 1, from WEB_URL, is an origin of the visitor's own machine"]);
  expect(said(["https://localhost.example.com", "https://mylocalhost", "https://1.127.0.0"])).toEqual([]);
  expect(log).not.toHaveBeenCalled();
});

test("a function that throws, or gives no list: no other origin, and the reason without a value of the env", () => {
  const log = logs();
  const env = { WEB_URL: "s3cret" };
  const throws: OriginsInput<typeof vars> = (e) => [new URL(e.WEB_URL!).origin];
  expect([allowed(throws, env), said(throws, env)]).toEqual([[], ["error: the function threw TypeError after reading WEB_URL"]]);
  expect(said((() => "https://a.com") as never)).toEqual(["error: the function did not return a list"]);
  expect(said((async () => ["https://a.com"]) as never)).toEqual(["error: the function did not return a list"]);
  expect(said((e) => [e.WEB_URL], env)).toEqual(["error: entry 1, from WEB_URL, is not an origin, such as https://app.example.com"]);
  expect(said((e) => [`https://a.com/${e.WEB_URL}`], env)[0]).toContain("entry 1, from WEB_URL, is not an exact origin");
  // Nor one that it did not get from `env`, beside one that it did or alone.
  const elsewhere = "s3cret";
  for (const list of [() => [elsewhere], (e: { WEB_URL?: string }) => [elsewhere, e.WEB_URL]]) expect(allowed(list, env)).toEqual([]);
  expect(said(() => [elsewhere])).toEqual(["error: entry 1 is not an origin, such as https://app.example.com"]);
  expect(log).toHaveBeenCalled();
  expect(JSON.stringify(log.mock.calls)).not.toContain("s3cret");
});

test("an entry of a secret is not known, and says so; the others are checked", () => {
  const list: OriginsInput<typeof vars> = (env) => [env.WEB_URL, env.ADMIN_URL, env.ADMIN_URL, ...(env.LIST ?? "").split(",")];
  expect(said(list, { LIST: "https://a.com/" }, ["WEB_URL", "ADMIN_URL"])).toEqual([
    "unknown: entry 1 comes from WEB_URL",
    "unknown: entry 2 comes from ADMIN_URL",
    "unknown: entry 3 comes from ADMIN_URL",
    `error: entry 4, from LIST, is not an exact origin: scheme, host and port as a browser sends them, with no path, no slash at the end, no default port and no upper case`,
  ]);
  // A value that is known is checked, also of a secret.
  expect(said((env) => [env.WEB_URL], { WEB_URL: "https://a.com" }, ["WEB_URL"])).toEqual([]);
  expect(said((env) => [JSON.parse(env.WEB_URL!) as string], {}, ["WEB_URL"])).toEqual(["unknown: the function threw SyntaxError after reading WEB_URL"]);
});

test("read once for each env, and each reason logged once", () => {
  const log = logs();
  let asked = 0;
  const origins = app((env) => (asked++, [env.WEB_URL, "x"]));
  const env = { WEB_URL: "https://a.com" };
  expect(origins.allowed(env)).toBe(origins.allowed(env));
  origins.allowed({ WEB_URL: "https://b.com" });
  expect([asked, log.mock.calls.length]).toEqual([2, 1]);
});

test("types: the variables that `env` declares, each maybe without a value", () => {
  defineApp({ env: vars, origins: (env) => [env.WEB_URL] });
  // @ts-expect-error not declared
  defineApp({ env: vars, origins: (env) => [env.OTHER] });
  // @ts-expect-error may have no value
  defineApp({ env: vars, origins: (env) => [env.WEB_URL.trim()] }).origins;
});
