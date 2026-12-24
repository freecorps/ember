// Where Ember is, seen from the page: a page's own origin, or another (README, "The address").
import { afterEach, expect, test, vi } from "vitest";
import { ConvexReactClient, type ConvexReactClientOptions } from "../src/react.ts";
import { api, makeServer, tick } from "./helpers.tsx";

afterEach(() => vi.unstubAllGlobals());

/** What goes over HTTP for a query whose socket does not open. */
async function overHttp(page: string | undefined, ember: ConvexReactClientOptions["ember"] = {}) {
  vi.stubGlobal("location", page === undefined ? undefined : new URL(page));
  const server = makeServer({});
  class Closed {
    readyState = 0;
    addEventListener() {}
    send() {}
    close() {}
  }
  const client = new ConvexReactClient("https://ember.test", { logger: false, unsavedChangesWarning: false, webSocketConstructor: Closed as unknown as typeof WebSocket, ember: { fetch: server.fetch, connectivity: null, heartbeat: false, ...ember } });
  const stop = client.watchQuery(api.me, {}).onUpdate(() => {});
  await tick(20);
  stop();
  await client.close();
  return server.httpRequests.length;
}

test("the first value comes over HTTP while the socket opens, unless a browser would refuse it", async () => {
  expect(await overHttp("https://ember.test/app")).toBe(1);
  expect(await overHttp(undefined)).toBe(1);
  expect(await overHttp("https://web.test/")).toBe(0);
  expect(await overHttp("https://ember.test:8443/")).toBe(0);
  expect(await overHttp("https://web.test/", { httpFirst: true })).toBe(1);
});
