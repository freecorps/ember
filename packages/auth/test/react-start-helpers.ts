/** The web app's server of `@freecorps/ember-auth/react-start`, a visitor's browser, and Start's store of the request. */
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import "@tanstack/start-server-core/request-response";
import { expect } from "vitest";
import { emberAuthReactStart, keepTokenPrivate, type EmberAuthReactStartOptions } from "../src/react-start.ts";
import { ORIGIN, rnd, worker } from "./helpers.ts";

export const EMBER = "https://ember.internal";
export const APP = ORIGIN;
export const PASSWORD = "correct horse battery";

/** TanStack Start's own store of the request being served, and what its response helpers wrote. */
type StartEvent = { request: Request; requestUrl: URL; responseState?: { headers: Headers } };
/** `f` as Start runs the code of a page, below the app's request middleware unless `guarded` is false. `handed`: the request that a middleware before it made. */
export async function inPage<T>(request: Request, f: () => Promise<T>, guarded = true, handed = request): Promise<{ value: T; headers: Headers }> {
  const events = (globalThis as Record<symbol, unknown>)[Symbol.for("tanstack-start:event-storage")] as { run<R>(event: StartEvent, f: () => R): R };
  const event: StartEvent = { request, requestUrl: new URL(request.url) };
  const headers = () => event.responseState?.headers ?? new Headers();
  try {
    return { value: await events.run(event, () => (guarded ? keepTokenPrivate({ request: handed, next: f }) : f())), headers: headers() };
  } catch (e) {
    throw Object.assign(e as Error, { headers: headers() });
  }
}

/** The app's server, and every request that it sent to Ember. */
export function start(options: Partial<EmberAuthReactStartOptions> & { answer?: (request: Request) => Response | Promise<Response> } = {}) {
  const sent: Request[] = [];
  const { answer, ...rest } = options;
  const app = emberAuthReactStart({
    url: EMBER,
    fetch: async (request) => {
      sent.push(request.clone());
      return answer ? answer(request) : worker.fetch(request);
    },
    ...rest,
  });
  return { ...app, sent };
}

/** A visitor's browser, which only knows the web app. */
export class Browser {
  jar = new Map<string, string>();
  constructor(readonly app: { handler(request: Request): Promise<Response> }) {}
  cookie = () => [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
  async req(path: string, init: { method?: string; body?: unknown; headers?: Record<string, string>; cf?: object } = {}) {
    const headers = new Headers({ origin: APP, ...init.headers });
    if (this.jar.size) headers.set("cookie", this.cookie());
    if (init.body !== undefined) headers.set("content-type", "application/json");
    const answer = await this.app.handler(new Request(`${APP}${path}`, { method: init.method ?? (init.body === undefined ? "GET" : "POST"), headers, body: init.body === undefined ? null : JSON.stringify(init.body), ...(init.cf && { cf: init.cf }) } as RequestInit));
    for (const line of answer.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(line)!;
      if (!value || /max-age=0/i.test(line)) this.jar.delete(name!);
      else this.jar.set(name!, value);
    }
    return answer;
  }
  page = (headers: Record<string, string> = {}, cf?: object) => new Request(`${APP}/notes`, { headers: { ...(this.jar.size ? { cookie: this.cookie() } : {}), ...headers }, ...(cf && { cf }) } as RequestInit);
}
export async function signedUp(app = start()) {
  const browser = new Browser(app);
  const email = `${rnd()}@start.test`;
  const answer = await browser.req("/api/auth/sign-up/email", { body: { email, password: PASSWORD, name: "</script><script>alert(1)" } });
  expect(answer.status).toBe(200);
  const { user } = (await answer.json()) as { user: { id: string } };
  app.sent.length = 0;
  return { app, browser, email, userId: user.id };
}
export const sql = <T>(query: string, ...args: unknown[]) =>
  runInDurableObject((env as unknown as { AUTH: DurableObjectNamespace }).AUTH.get((env as unknown as { AUTH: DurableObjectNamespace }).AUTH.idFromName("auth")), (_, state) => state.storage.sql.exec(query, ...args).toArray() as T[]);
export const failure = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => undefined,
    (x: unknown) => x as Error,
  );
  expect(e).toBeInstanceOf(Error);
  return e!;
};
