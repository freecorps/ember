// The last word of a channel handle (#808): a message given ahead, for the others once the handle is gone while its member
// stays in the room. The client's handles take one (its `channels.ts`, `LAST_WORD`), and `encryptedChannels` over them.
//
// A channel is asked by a function that knows its handle, so that one which an app made around another (a spread,
// `Object.create`, a `Proxy`), or whose `publish` it replaced, does not pass for one that takes it: the word would go out behind
// the app's `publish`, in clear if that encrypts.

const LAST_WORD = Symbol.for("ember.channel.lastWord");

/** How `channel` takes its last word (again: in place of the one before); undefined when it does not. */
export function lastWordOf<T>(channel: object): ((data: T) => void) | undefined {
  return (channel as { [LAST_WORD]?: (asked: object) => ((data: T) => void) | undefined })[LAST_WORD]?.(channel);
}

/** (Configurable: a `Proxy` may give something else for it, as one does that wraps all it returns.) */
export function takesLastWord<C extends { publish: unknown }, T>(channel: C, give: (data: T) => void): C {
  const { publish } = channel;
  return Object.defineProperty(channel, LAST_WORD, { value: (asked: object) => (asked === channel && channel.publish === publish ? give : undefined), configurable: true });
}
