// The two Workers of ../scripts/binding-ip.ts, in one file: `web`, a web app's Worker with the shipped handler of
// `@freecorps/ember-auth/react-start`, and `echo`, in Ember's place, which says what reached it. No address leaves
// `web`: it answers only whose each one is.
import { emberAuthReactStart } from "../../../../packages/auth/src/react-start.ts";

type Env = { ROLE: string; TOKEN: string; ECHO: { fetch(r: Request): Promise<Response> }; ECHO_URL: string };
type Echo = { headers: Record<string, string>; cf: boolean };
/** The headers that say who a visitor is, and the address that the driver writes in each of them. */
export const NAMES = ["cf-connecting-ip", "x-real-ip", "x-forwarded-for", "true-client-ip"] as const;
export const FORGED = "198.51.100.66";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (env.ROLE === "echo") {
      if (url.pathname.endsWith("/gzip")) return new Response(new Response("plain").body!.pipeThrough(new CompressionStream("gzip")), { headers: { "content-encoding": "gzip" }, encodeBody: "manual" } as ResponseInit);
      return Response.json({ headers: Object.fromEntries(request.headers), cf: !!(request as { cf?: unknown }).cf } satisfies Echo);
    }
    if (request.headers.get("authorization") !== `Bearer ${env.TOKEN}`) return new Response(null, { status: 404 });
    const visitor = request.headers.get("cf-connecting-ip");
    // (FORGED before "visitor": should the edge ever let the visitor's own header in, the two are the same.)
    const whose = (ip: string | null | undefined) => (!ip ? "none" : ip.includes(FORGED) ? "FORGED" : ip === visitor ? "visitor" : ip === "2a06:98c0:3600::103" ? "cloudflare" : "other");
    const read = async (asked: Promise<Response>) => {
      const answer = await asked.catch(() => null);
      if (answer?.status !== 200) return { status: answer?.status ?? 0 };
      const { headers, cf } = (await answer.json()) as Echo;
      return { ...Object.fromEntries(NAMES.map((n) => [n, whose(headers[n])])), cf };
    };
    const auth = (path = "") => new Request(`${url.origin}/api/auth${path}`, { headers: request.headers, cf: (request as { cf?: object }).cf } as RequestInit);
    const binding = emberAuthReactStart({ url: "https://ember.internal", fetch: (r) => env.ECHO.fetch(r) });
    const internet = emberAuthReactStart({ url: env.ECHO_URL });
    // The app says that its own `fetch` is a binding, and it is not.
    const mistaken = emberAuthReactStart({ url: env.ECHO_URL, fetch: (r) => fetch(r) });
    const forged = (name: string) => ({ headers: { [name]: FORGED } });
    return Response.json(
      {
        asked: { ...Object.fromEntries(NAMES.map((n) => [n, whose(request.headers.get(n))])), cf: !!(request as { cf?: unknown }).cf },
        binding: await read(binding.handler(auth())),
        internet: await read(internet.handler(auth())),
        mistaken: await read(mistaken.handler(auth())),
        // Without the handler: what a Worker can make the next one see.
        control: await read(env.ECHO.fetch(new Request("https://ember.internal/", forged("x-real-ip")))),
        bindingRaw: await read(env.ECHO.fetch(new Request("https://ember.internal/", forged("cf-connecting-ip")))),
        internetRaw: await read(fetch(`${env.ECHO_URL}/`, forged("cf-connecting-ip"))),
        internetRawRealIp: await read(fetch(`${env.ECHO_URL}/`, forged("x-real-ip"))),
        gzip: await (await binding.handler(auth("/gzip"))).text(),
      },
      { headers: { "x-bip": "web" } },
    );
  },
};
