// The page's requests (src/app/api.ts): the token goes to the dashboard's own Worker, whatever it answers (#731).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, session } from "../src/app/api.ts";

const CALLS = {
  get: () => api.get("/api/me"),
  post: () => api.post("/api/env", { a: 1 }),
  stream: () => api.stream("/api/logs", new AbortController().signal),
  blob: () => api.blob("/api/file"),
  upload: () => api.upload("/api/upload", new Blob(["x"])),
};

beforeEach(() => session.setToken("the-token"));
afterEach(() => {
  session.setToken(null);
  vi.unstubAllGlobals();
});

describe.each(Object.entries(CALLS))("%s", (_, call) => {
  it("follows no redirect with the token, and says that it was one", async () => {
    const fetch = vi.fn(async (_path: string, _init: RequestInit) => ({ type: "opaqueredirect", status: 0, ok: false, statusText: "", headers: new Headers(), body: null, json: async () => null }));
    vi.stubGlobal("fetch", fetch);
    await expect(call()).rejects.toThrow("it answered with a redirect: reload the page to sign in again");
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]![1]).toMatchObject({ redirect: "manual", credentials: "same-origin", headers: { authorization: "Bearer the-token" } });
  });

  it("takes an answer of the Worker's as before", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ ok: true }));
    expect(await call()).toBeDefined();
  });
});
