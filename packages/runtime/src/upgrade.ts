// The request that opens a socket, when the client offers subprotocols (`tokenInUpgrade`, client's upgrade.ts; #1043): the token for
// `defineApp({ admitShard })`, which is judged before the shard is reached. `hello` still says who the socket is.

const HEADER = "sec-websocket-protocol";
const PROTOCOL = "ember";
const TOKEN = "ember.token.";

/** What a client offered: null for one that offers nothing of Ember's (any other, and any client of a version before). */
export function upgradeOffer(headers: Headers): { token: string | null } | null {
  const offered = (headers.get(HEADER) ?? "").split(",").map((p) => p.trim());
  if (!offered.includes(PROTOCOL)) return null;
  const token = offered.find((p) => p.startsWith(TOKEN))?.slice(TOKEN.length);
  if (!token) return { token: null };
  try {
    return { token: atob(token.replaceAll("-", "+").replaceAll("_", "/")) };
  } catch {
    return { token: null };
  }
}

/** The headers without the offer: its token is the Worker's to read. */
export function withoutOffer(headers: Headers): void {
  headers.delete(HEADER);
}

/** The answer that opens the socket, with the subprotocol that the client waits for: a browser closes a socket that takes none of those it offered. */
export function takeOffer(res: Response, offer: { token: string | null } | null): Response {
  if (!offer || !res.webSocket) return res;
  const headers = new Headers(res.headers);
  headers.set(HEADER, PROTOCOL);
  return new Response(null, { status: res.status, headers, webSocket: res.webSocket });
}

/** A socket that says why it is refused, and ends: a browser tells a page nothing of an upgrade that failed. */
export function refusedSocket(code: string, message: string): Response {
  const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
  server.accept();
  server.send(JSON.stringify({ t: "err", code, message }));
  server.close(1008, code);
  return new Response(null, { status: 101, webSocket: client });
}
