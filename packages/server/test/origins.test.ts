import { v } from "@freecorps/ember-values";
import { afterEach, describe, expect, test, vi } from "vitest";
import { defineApp, type OriginsInput } from "../src/index.ts";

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

  test.each(["https://xn--bcher-kva.example", "https://1.2.3.4", "https://[::1]:8443", "http://127.0.0.1", "https://a_b.example.com", "https://localhost"])("%s is one", (entry) => {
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

test("a function that throws, or gives no list: no other origin, and the reason without a value of the env", () => {
  const log = logs();
  const env = { WEB_URL: "s3cret" };
  const throws: OriginsInput<typeof vars> = (e) => [new URL(e.WEB_URL!).origin];
  expect([allowed(throws, env), said(throws, env)]).toEqual([[], ["error: the function threw TypeError after reading WEB_URL"]]);
  expect(said((() => "https://a.com") as never)).toEqual(["error: the function did not return a list"]);
  expect(said((async () => ["https://a.com"]) as never)).toEqual(["error: the function did not return a list"]);
  expect(said((e) => [e.WEB_URL], env)).toEqual(["error: entry 1, from WEB_URL, is not an origin, such as https://app.example.com"]);
  expect(said((e) => [`https://a.com/${e.WEB_URL}`], env)[0]).toContain("entry 1, from WEB_URL, is not an exact origin");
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
