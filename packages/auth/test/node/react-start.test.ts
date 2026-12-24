/** The web app's `/api/auth/*` on Node over real HTTP: `fetch` there decodes a body and leaves its headers. */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { emberAuthReactStart } from "../../src/react-start.ts";

describe("the handler over the network", () => {
  let server: Server;
  let app: ReturnType<typeof emberAuthReactStart>;
  const seen: { method: string; url: string; host: string; body: string; encoding: string }[] = [];
  beforeAll(async () => {
    server = createServer((rq, rs) => {
      const chunks: Buffer[] = [];
      rq.on("data", (c: Buffer) => chunks.push(c));
      rq.on("end", () => {
        seen.push({ method: rq.method!, url: rq.url!, host: rq.headers.host!, body: Buffer.concat(chunks).toString(), encoding: String(rq.headers["accept-encoding"]) });
        if (rq.url!.includes("redirect")) return void rs.writeHead(302, { location: "/elsewhere", "set-cookie": ["a=1; Path=/", "b=2; Expires=Wed, 01 Jan 2031 00:00:00 GMT"] }).end();
        // (Whatever was asked for.)
        const body = gzipSync("plain");
        rs.writeHead(200, { "content-encoding": "gzip", "content-length": body.length }).end(rq.method === "HEAD" ? undefined : body);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    app = emberAuthReactStart({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  });
  afterAll(() => void server.close());
  const call = (path: string, init?: RequestInit) => app.handler(new Request(`https://app.example.com/api/auth${path}`, init));

  it("a body that fetch has decoded does not say that it is encoded, nor how long it was", async () => {
    const answer = await call("/x");
    expect([answer.headers.get("content-encoding"), answer.headers.get("content-length"), await answer.text(), seen.at(-1)!.encoding]).toEqual([null, null, "plain", "identity"]);
    const head = await call("/x", { method: "HEAD" });
    expect([head.status, head.headers.get("content-encoding"), await head.text()]).toEqual([200, null, ""]);
  });

  it("a streamed body arrives whole, at Ember's own host", async () => {
    const body = new Blob(["one", "two"]).stream();
    await call("/x?y=1", { method: "POST", body, duplex: "half" } as RequestInit);
    expect(seen.at(-1)).toMatchObject({ method: "POST", url: "/api/auth/x?y=1", body: "onetwo", host: expect.stringMatching(/^127\.0\.0\.1:/) as string });
  });

  it("a redirect goes back with each of its cookies, and is not followed", async () => {
    const answer = await call("/redirect");
    expect([answer.status, answer.headers.get("location"), answer.headers.getSetCookie()]).toEqual([302, "/elsewhere", ["a=1; Path=/", "b=2; Expires=Wed, 01 Jan 2031 00:00:00 GMT"]]);
    expect(seen.some((r) => r.url === "/elsewhere")).toBe(false);
  });

  it("a server that is not there is a 502", async () => {
    const closed = createServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
    const { port } = closed.address() as AddressInfo;
    await new Promise((r) => closed.close(r));
    expect((await emberAuthReactStart({ url: `http://127.0.0.1:${port}` }).handler(new Request("https://app.example.com/api/auth/x"))).status).toBe(502);
  });
});
