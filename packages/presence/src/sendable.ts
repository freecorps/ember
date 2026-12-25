import { EmberError } from "@freecorps/ember-client";
import { unencodable } from "@freecorps/ember-values";

/** What the raw channel does at `publish` and `setState` (#691), for what is sent later: in a timer, or once it is sealed. */
export function sendable(x: unknown, what: string): void {
  const why = unencodable(x, what);
  if (why) throw new EmberError("bad_args", why, undefined, { outcome: "rejected" });
}
