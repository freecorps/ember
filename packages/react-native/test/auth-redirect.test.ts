// A redirect is no answer of Better Auth's (#731): the session token, or a password, goes to Ember's address alone, and
// nothing that another address answers is taken for a session.
import { afterEach, expect, it, vi } from "vitest";
import { createEmberAuthClient, secureTokenStore } from "../src/index.ts";
import { fakeSecureStore } from "./fakes.ts";

const url = "https://app.example.com";
const stored = () => {
  const store = fakeSecureStore();
  store.map.set("ember.session", "mine");
  return store;
};
const theirs = { "set-auth-token": "theirs", "set-auth-jwt": "h.e30.s", "set-auth-grant": "theirs" };
const body = JSON.stringify({ token: "theirs", user: { id: "u", email: "a@x.dev" } });

afterEach(() => vi.unstubAllGlobals());

it("is not followed, and the error does not say where to: this is a device", async () => {
  const store = stored();
  const seen: unknown[] = [];
  const fetch = (async (_: unknown, init?: RequestInit) => (seen.push(init?.redirect), new Response(body, { status: 307, headers: { ...theirs, location: "https://elsewhere.test/in?token=secret" } }))) as typeof globalThis.fetch;
  const auth = createEmberAuthClient({ url, fetch, tokenStore: secureTokenStore({ secureStore: store }), validateOnLoad: false });
  const error = (path: string) => ({ name: "AuthError", status: 307, code: "REDIRECTED", message: `auth: ${path} answered HTTP 307: a redirect, not an answer of Ember's` });
  await expect(auth.fetchToken()).rejects.toMatchObject(error("/token"));
  await expect(auth.signInEmail({ email: "a@x.dev", password: "pw-123456" })).rejects.toMatchObject(error("/sign-in/email"));
  expect([auth.getState().status, await auth.getSessionToken(), store.map.get("ember.session")]).toEqual(["signedIn", "mine", "mine"]);
  expect(seen).toEqual(["manual", "manual"]);
});

it("React Native's own `fetch` follows it all the same: another origin's session is not taken", async () => {
  const store = stored();
  // (`whatwg-fetch` over XMLHttpRequest: no `redirected`, and the final address in `url`.)
  let at = "https://elsewhere.test/in";
  vi.stubGlobal("fetch", async () => ({ type: "default", status: 200, ok: true, url: at, headers: new Headers(theirs), text: async () => body }));
  const auth = createEmberAuthClient({ url, tokenStore: secureTokenStore({ secureStore: store }), validateOnLoad: false });
  await expect(auth.signInEmail({ email: "a@x.dev", password: "pw-123456" })).rejects.toMatchObject({ code: "REDIRECTED" });
  await expect(auth.fetchToken()).rejects.toMatchObject({ code: "REDIRECTED" });
  expect([await auth.getSessionToken(), store.map.get("ember.session")]).toEqual(["mine", "mine"]);
  at = `${url}/api/auth/sign-in/email`;
  await auth.signInEmail({ email: "a@x.dev", password: "pw-123456" });
  expect(await auth.getSessionToken()).toBe("theirs");
});
