// The rule for an answer that came by a redirect (#731). Over HTTP: packages/client/test/redirect.test.ts.
import { afterEach, describe, expect, it, vi } from "vitest";
import { redirected } from "../src/index.ts";

/** `react-native@0.79.7`, Libraries/Blob/URL.js: what this rule could ask of it. */
class Native079 {
  readonly _url: string;
  constructor(url: string) {
    this._url = url.endsWith("/") || /[?#]/.test(url) ? url : `${url}/`;
  }
  get origin(): string {
    throw new Error("URL.origin is not implemented");
  }
  get href(): string {
    return this._url;
  }
}
/** The same of 0.80.0 to 0.88.1. */
class Native080 extends Native079 {
  override get origin(): string {
    return /^(https?:\/\/[^/]+)/.exec(this._url)?.[1] ?? "";
  }
}

const answer = (more: object) => ({ type: "default", status: 200, url: "", headers: new Headers(), body: null, ...more }) as unknown as Response;
const IS = "a redirect, not an answer of Ember's";
afterEach(() => vi.unstubAllGlobals());

describe.each([
  ["the platform's", URL],
  ["React Native 0.79's", Native079],
  ["React Native 0.80's", Native080],
  ["no", undefined],
])("the address that answered, with %s URL", (_, url) => {
  const from = (asked: string, answered: string | undefined, ownFetch = true) => {
    vi.stubGlobal("URL", url);
    return redirected(answer({ url: answered }), asked, ownFetch);
  };

  it.each([
    ["https://app.example.com/api/query", "https://app.example.com/api/query"],
    ["https://App.Example.com/api/query", "https://app.example.com/api/query"],
    ["HTTPS://app.example.com:443/api/query", "https://app.example.com/api/query"],
    ["http://localhost:80/api/query", "http://localhost/api/query"],
    ["http://localhost:8787/api/query", "http://LOCALHOST:8787/api/query"],
    ["https://user:pa:ss@app.example.com/api/query", "https://app.example.com/api/query"],
    ["http://[::1]:8787/api/query", "http://[::1]:8787/api/query"],
    ["https://[FE80::A]:443/api/query", "https://[fe80::a]/api/query"],
    ["https://app.example.com", "https://app.example.com/?a=1"],
    ["https://app.example.com?a=1", "https://app.example.com#a"],
    // Nothing to compare: an answer that says none, and (in a page) a relative address of ours.
    ["https://app.example.com/api/query", ""],
    ["https://app.example.com/api/query", undefined],
    ["/api/query", "https://app.example.com/api/query"],
  ])("%s, answered by %s: ours", (asked, answered) => expect(from(asked, answered)).toBeUndefined());

  it.each([
    "https://elsewhere.test/api/query",
    "http://app.example.com/api/query",
    "https://app.example.com:8443/api/query",
    "https://app.example.com:80/api/query",
    "https://app.example.com.elsewhere.test/api/query",
    "https://app.example.com@elsewhere.test/api/query",
    "https://app.example.com:443@elsewhere.test/api/query",
    "https://elsewhere.test/@app.example.com/api/query",
    "https://elsewhere.test?https://app.example.com/api/query",
    "https://elsewhere.test#@app.example.com/api/query",
    "https://[::1]/api/query",
    // One that cannot be read.
    "about:blank",
    "app.example.com/api/query",
    "https://",
  ])("answered by %s: another address, unless the fetch is the app's", (answered) => {
    expect(from("https://app.example.com/api/query", answered)).toBe(IS);
    expect(from("https://app.example.com/api/query", answered, false)).toBeUndefined();
  });

  it("ours with user info, and another's", () => expect(from("https://user:pa:ss@app.example.com/a", "https://elsewhere.test/a")).toBe(IS));

  it("two IPv6 addresses, and two ports of one", () => {
    expect(from("http://[::1]:8787/a", "http://[::2]:8787/a")).toBe(IS);
    expect(from("http://[::1]:8787/a", "http://[::1]:8788/a")).toBe(IS);
  });
});

it("the status is Ember's own, never the one that another address answered with", () => {
  const ours = "https://app.example.com/api/query";
  const to = new Headers({ location: "https://elsewhere.test/a?token=secret" });
  expect(redirected(answer({ status: 307, url: ours, headers: to }), ours, true)).toBe(`HTTP 307: a redirect to https://elsewhere.test, not an answer of Ember's`);
  for (const status of [200, 307, 401]) {
    expect(redirected(answer({ status, url: "https://elsewhere.test/a", headers: to }), ours, true)).toBe(IS);
    expect(redirected(answer({ status, redirected: true, headers: to }), ours, false)).toBe(IS);
  }
});

it("what is left of the answer is given up, whatever its body can do", async () => {
  const cancel = vi.fn(() => Promise.reject(new Error("locked")));
  const bodies = [{ cancel }, { cancel: () => { throw new Error("no"); } }, { cancel: () => undefined }, { pipe() {} }, null, undefined];
  for (const body of bodies) expect(redirected(answer({ status: 302, body }), "https://app.example.com", true)).toContain("a redirect");
  expect(cancel).toHaveBeenCalledOnce();
  await new Promise((r) => setTimeout(r)); // (A rejection that nobody took would fail this file.)
});

it("says whose answer was asked for, when it is not Ember's", () => {
  expect(redirected(answer({ status: 302 }), "https://api.push.example", true, "APNs")).toBe("HTTP 302: a redirect, not an answer of APNs");
});
