// The token of a socket in the request that opens it (`EmberClientOptions.tokenInUpgrade`, #1043). A browser gives a WebSocket no header of
// the page's, but for the subprotocols that it offers: the token goes as one of them, never in the URL, which logs keep. The Worker reads it
// (runtime's upgrade.ts) and answers with the other.

const PROTOCOL = "ember";
const TOKEN = "ember.token.";

/** The subprotocols to offer: none that says more than "ember" without a token, or with one that no header can carry. */
export function upgradeProtocols(token: string | null): string[] {
  if (!token || !/^[\x21-\x7e]+$/.test(token)) return [PROTOCOL];
  return [PROTOCOL, TOKEN + btoa(token).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")];
}
