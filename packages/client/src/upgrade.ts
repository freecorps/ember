// The token of a socket in the request that opens it (`EmberClientOptions.tokenInUpgrade`, #1043). A browser gives a WebSocket no header of
// the page's, but for the subprotocols that it offers: the token goes as one of them, never in the URL. The Worker reads it (runtime's
// upgrade.ts) and answers with the other.

const PROTOCOL = "ember";
const TOKEN = "ember.token.";

/**
 * The subprotocols to offer. Only a JWT goes, which is good for minutes and is made of what a subprotocol may have: a log of the request keeps
 * this header, unlike `Authorization`, and a session token or an API key would be there for as long as it is good.
 */
export function upgradeProtocols(token: string | null): string[] {
  return token && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(token) ? [PROTOCOL, TOKEN + token] : [PROTOCOL];
}
