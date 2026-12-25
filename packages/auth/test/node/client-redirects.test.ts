/**
 * Better Auth's own client is the app's, with the app's options, so it follows redirects: what the README says of
 * `fetchOptions: { redirect: "manual" }` (#731), over real HTTP.
 */
import { createServer, type RequestListener } from "node:http";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createAuthClient } from "better-auth/client";
import { toNodeHandler } from "better-auth/node";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

const ana = { email: "ana@example.com", password: "correct horse battery staple" };
const stops: Array<() => void> = [];
let to: string | undefined;
let base: string;
let other: string;
const taken: string[] = [];

async function serve(listener: RequestListener): Promise<string> {
  const server = createServer(listener);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  stops.push(() => (server.close(), server.closeAllConnections()));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
beforeAll(async () => {
  other = await serve((rq, rs) => {
    let body = "";
    rq.on("data", (c) => (body += c)).on("end", () => (taken.push(body), rs.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ token: "theirs", user: { id: "theirs" } }))));
  });
  let handler: RequestListener;
  base = await serve((rq, rs) => (to ? rs.writeHead(307, { location: to }).end() : handler(rq, rs)));
  const db = { user: [], session: [], account: [], verification: [] };
  const auth = betterAuth({ baseURL: base, secret: "a-secret-of-the-tests-that-is-long-enough", database: memoryAdapter(db), emailAndPassword: { enabled: true }, logger: { disabled: true } });
  handler = toNodeHandler(auth) as RequestListener;
  await auth.api.signUpEmail({ body: { ...ana, name: "Ana" } });
});
afterAll(() => stops.forEach((stop) => stop()));
beforeEach(() => {
  to = undefined;
  taken.length = 0;
});

it('with `redirect: "manual"` a sign-in works, and a redirect is an error that takes the password nowhere', async () => {
  const client = createAuthClient({ baseURL: base, fetchOptions: { redirect: "manual" } });
  expect(await client.signIn.email(ana)).toMatchObject({ data: { user: { email: ana.email } }, error: null });
  to = `${other}/in`;
  expect(await client.signIn.email(ana)).toMatchObject({ data: null, error: { status: 307 } });
  expect(taken).toEqual([]);
});

it("without it, the password goes where a 307 points, and that answer is the session", async () => {
  to = `${other}/in`;
  expect(await createAuthClient({ baseURL: base }).signIn.email(ana)).toMatchObject({ data: { token: "theirs" }, error: null });
  expect(taken.map((x) => JSON.parse(x) as unknown)).toEqual([ana]);
});

it("a browser's opaque answer to it is an error too", async () => {
  const customFetchImpl = async () => Response.error(); // (As an opaque redirect: status 0, no body.)
  expect(await createAuthClient({ baseURL: base, fetchOptions: { redirect: "manual", customFetchImpl } }).signIn.email(ana)).toMatchObject({ data: null, error: { status: 0 } });
});
