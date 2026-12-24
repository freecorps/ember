// https://github.com/get-convex/agent/blob/3d2a7be81464cb9bdde693d64dd5cc155547b554/example/convex/debugging/rawRequestResponseHandler.ts
// (@convex-dev/agent 0.7.14; Convex, Inc., Apache License 2.0, ../LICENSE). Changed: the imports.
// See the docs at https://docs.convex.dev/agents/debugging
import type { RawRequestResponseHandler } from "../../../src/convex.ts";

export const rawRequestResponseHandler: RawRequestResponseHandler = async (
  ctx,
  { request, response, agentName, threadId, userId },
) => {
  // Optionally dump debug logs without pushing code
  if (process.env.DEBUG !== "true") return;
  // Logging it here, to look up in the logs.
  // Note: really long requests & responses may end up truncated.
  console.log({
    name: "rawRequestResponseHandler event",
    agentName,
    threadId,
    userId,
    // This is to remove undefined values
    request: JSON.parse(JSON.stringify(request)),
    responseHeaders: response.headers,
  });
};
