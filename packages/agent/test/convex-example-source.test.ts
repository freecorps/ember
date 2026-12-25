// The files of ./convex-example that come from the public example of @convex-dev/agent 0.7.14 (the commit in their
// headers) are its code, but for what those headers say: without that they hash as the originals do.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

/** The code without comment lines, imports, async/await and spacing, and without the few types and names written here. */
const normal = (code: string) =>
  code
    .replace(/^\/\/ .*\n/gm, "")
    .replace(/^import[\s\S]*?;\n/gm, "")
    .replace(/\b(?:async|await)\s+/g, "")
    .replace(/Promise<(\w+)>/g, "$1")
    .replace(/\bauthorizeInQuery\(ctx,/g, "authorizeThreadAccess(ctx,")
    .replace(/: Tool(?:<[^=]*>)? = tool\(/g, " = tool(")
    .replace(/ as never\b/g, "")
    .replace(/!(?=[,;])/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** What a port leaves out goes back, and what it adds goes. Each is there exactly once. */
const swap = (from: string, to: string) => (code: string) => {
  expect(code.split(from), from).toHaveLength(2);
  return code.replace(from, () => to);
};
const back: Record<string, (code: string) => string> = {
  // `authorizeInQuery`, the last function of the file.
  "threads.ts": (code) => {
    const at = code.indexOf("\nexport function authorizeInQuery(");
    expect([at > 0, code.slice(at + 1).match(/^export /gm)]).toEqual([true, ["export "]]);
    return code.slice(0, at);
  },
  "chat/basic.ts": swap("/**\n * Query & subscribe", "export const generateResponseEquivalent = agent.asTextAction({});\n/**\n * Query & subscribe"),
  "chat/streaming.ts": swap("export const listStreamingMessages", 'export const streamStoryInternalAction = storyAgent.asTextAction({\n  stream: true,\n  // stream: { chunking: "word", throttleMs: 200 },\n});\nexport const listStreamingMessages'),
  "agents/config.ts": swap("} satisfies Config;", "  // If you want to use vector search, you need to set this.\n  embeddingModel,\n} satisfies Config;"),
};

// `normal` of the originals, hashed.
test.each([
  ["threads.ts", "e489fcfe8bffa84bb02ff04a020164930dc621001cb4c5c3ffa6c74ee6372b34"],
  ["agents/simple.ts", "532e45804fde561a375a57af86bb87f05f03d0b230d21c9018cf10f8b5a8669b"],
  ["agents/approval.ts", "05c227689661ef55c5f468bc6c647bda28b4d18388e312faa652011c1c624a90"],
  ["agents/config.ts", "d29f083c4482b9f97072f3506085e584b260d8416b4ec481e818a198a5cc103b"],
  ["agents/story.ts", "d6a7e913256b8e214aa49b9a0f990aebae3b8a52390ccf7951476a234b7d3728"],
  ["chat/basic.ts", "e725553ad85ddd83aabea40550459a7e4ddd4c8b60cb98689184b2707abcd1aa"],
  ["chat/streaming.ts", "0b15493c27af11081e3df4ee87ad6cf025fd1856b763e233dc23f98553393c04"],
  ["chat/approval.ts", "e4006b018a58ee5138c824120a4a548a1b2f4463c2ff61a77d66636689fe2b17"],
  ["chat/human.ts", "affecbd5a2815ed41b3caf16854bc7a5f0f9bfb00f8dbb9b8b68e75f202b56f7"],
  ["chat/streamAbort.ts", "2880cf46417dedd944a74ee0cf2da2e659811e1bfca3bc54f57ab12566b4bf11"],
  ["chat/withoutAgent.ts", "3e72b1b5edf7a065675f2c74b0a9cda703565d2bf2f27535b215114c16c965fd"],
  ["tools/weather.ts", "ffde60c21db5cf8495cc9547171b7b86136acf55e7aa07e7965f37b2e1b987b2"],
  ["tools/updateThreadTitle.ts", "5faae469db4e56c58a05b7a47478aa25ef2c9864274a6248f2bddf9d6fa1077a"],
  ["objects/generateObject.ts", "0f099ef0c9e662970d50e865e3c3a41ba1bcad860777172b71a580abe463b94c"],
  ["usage_tracking/tables.ts", "7a8858011d11f4fca462fbdc5f75361f48965ce8e663e0151d109c406864cec0"],
  ["usage_tracking/usageHandler.ts", "1aaa8bf457d7191fd8f56858877c3a397e928cd4055fa37c2eadac9832962144"],
  ["debugging/rawRequestResponseHandler.ts", "70de0043219bed4fdf468c8185a3ae705fd198666a7109b34b13dd30ac152616"],
])("%s is the public example's code", (file, sha256) => {
  const port = readFileSync(new URL(`./convex-example/${file}`, import.meta.url), "utf8");
  expect(createHash("sha256").update(normal(back[file]?.(port) ?? port)).digest("hex")).toBe(sha256);
});
