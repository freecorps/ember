// The two Workers of ../scripts/binding-ip.ts, in one file: `web`, a web app's Worker with the shipped handler of
// `@freecorps/ember-auth/react-start`, and `echo`, in Ember's place, which says what reached it. No address leaves
// `web`: it answers only whose each one is.
import { emberAuthReactStart } from "../../../../packages/auth/src/react-start.ts";

type Env = { ROLE: string; TOKEN: string; ECHO: { fetch(r: Request): Promise<Response> }; ECHO_URL: string };
type Echo = { headers: Record<string, string>; cf: boolean };
const NAMES = ["cf-connecting-ip", "x-real-ip", "x-forwarded-for", "true-client-ip"];
const FORGED = "198.51.100.66";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (env.ROLE === "echo") {
      if (url.pathname.endsWith("/gzip")) return new Response(new Response("plain").body!.pipeThrough(new CompressionStream("gzip")), { headers: { "content-encoding": "gzip" }, encodeBody: "manual" } as ResponseInit);
      return Response.json({ headers: Object.fromEntries(request.headers), cf: !!(request as { cf?: unknown }).cf } satisfies Echo);
    }
    if (request.headers.get("authorization") !== `Bearer ${env.TOKEN}`) return new Response(null, { status: 404 });
    const visitor = request.headers.get("cf-connecting-ip");
    const whose = (ip: string | undefined) => (ip === undefined ? "none" : ip === visitor ? "visitor" : ip === FORGED ? "FORGED" : ip === "2a06:98c0:3600::103" ? "cloudflare" : "other");
    const read = async (answer: Response) => {
      if (answer.status !== 200) return { status: answer.status };
      const { headers, cf } = (await answer.json()) as Echo;
      return { ...Object.fromEntries(NAMES.map((n) => [n, whose(headers[n])])), cf };
    };
    const auth = (path = "") => new Request(`${url.origin}/api/auth${path}`, { headers: request.headers, cf: (request as { cf?: object }).cf } as RequestInit);
    const binding = emberAuthReactStart({ url: "https://ember.internal", fetch: (r) => env.ECHO.fetch(r) });
    const internet = emberAuthReactStart({ url: env.ECHO_URL });
    // The app says that its own `fetch` is a binding, and it is not.
    const mistaken = emberAuthReactStart({ url: env.ECHO_URL, fetch: (r) => fetch(r) });
    return Response.json({
      asked: { visitor: visitor !== null, cf: !!(request as { cf?: unknown }).cf, "x-real-ip": whose(request.headers.get("x-real-ip") ?? undefined) },
      binding: await read(await binding.handler(auth())),
      internet: await read(await internet.handler(auth())),
      mistaken: await read(await mistaken.handler(auth())),
      // Without the handler: what a Worker can make the next one see over the internet.
      raw: await read(await fetch(`${env.ECHO_URL}/`, { headers: { "cf-connecting-ip": FORGED } })),
      rawRealIp: await read(await fetch(`${env.ECHO_URL}/`, { headers: { "x-real-ip": FORGED } })),
      gzip: await (await binding.handler(auth("/gzip"))).text(),
    });
  },
};
