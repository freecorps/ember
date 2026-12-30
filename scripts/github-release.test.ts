// The page of a version on GitHub (github-release.ts), without GitHub and npm.
//   bun test ./scripts/
import { expect, test } from "bun:test";
import { onNpm, page, place, releaseText } from "./github-release.ts";

const BODY = `[claude-opus-5-6] RESPONDING ON BEHALF OF HEITOR

-----

What this version is for.

Upgrade everything at once.

## Breaking / operator notes

### New

- **A thing** (#7): in code,

\`\`\`md
## not a heading
\`\`\`

## Checks

CI.

---
<!-- a bot's summary -->
`;

test("the text is the release PR's introduction and operator notes, and nothing of its checks, its header or a bot", () => {
  const { intro, notes } = releaseText(BODY.replaceAll("\n", "\r\n"));
  expect(intro).toBe("What this version is for.\n\nUpgrade everything at once.");
  expect(notes).toBe("### New\n\n- **A thing** (#7): in code,\n\n```md\n## not a heading\n```");
  expect(releaseText("Only this.\n\n## Checks\n\nCI.")).toEqual({ intro: "Only this.", notes: null });
});

test("the version before, and which one is the latest", () => {
  const tags = ["v0.9.0", "v0.10.0", "v0.10.1", "v0.11.0-next.2", "v0.11.0-next.10", "v0.11.0", "vscode"];
  expect(place("v0.11.0", tags)).toEqual({ previous: "v0.10.1", prerelease: false, latest: true });
  expect(place("v0.10.0", tags)).toEqual({ previous: "v0.9.0", prerelease: false, latest: false });
  expect(place("v0.11.0-next.10", tags)).toEqual({ previous: "v0.11.0-next.2", prerelease: true, latest: false });
  expect(place("v0.11.0-next.2", tags).previous).toBe("v0.10.1");
  expect(place("v0.9.0", tags).previous).toBeNull();
  expect(() => place("main", tags)).toThrow("no version tag");
});

test("every change is listed once, under its kind, with who made it", () => {
  const text = page({
    tag: "v1.1.0",
    previous: "v1.0.0",
    release: BODY,
    changes: [
      { title: "feat(server, cli): a table", ref: 1, author: "ana" },
      { title: "fix: a fault (#99)", ref: 2, author: "bob" },
      { title: "feat(client)!: another name", ref: 3, author: "ana" },
      { title: "perf(runtime): fewer rows", ref: 4, author: "ana" },
      { title: "chore(deps): newer tools", ref: 5, author: null },
      { title: "No type at all", ref: "abc1234", author: null },
    ],
    newcomers: ["* @bob made their first contribution in https://github.com/freecorps/ember/pull/2"],
    packages: 31,
  });
  expect(text).toBe(`What this version is for.

Upgrade everything at once.

## Breaking / operator notes

### New

- **A thing** (#7): in code,

\`\`\`md
## not a heading
\`\`\`

## What changed

### ⚠️ Breaking

- **client**: another name (#3) by @ana

### ✨ New

- **server, cli**: a table (#1) by @ana

### 🐛 Fixed

- a fault (#99) (#2) by @bob

### ⚡ Faster

- **runtime**: fewer rows (#4) by @ana

<details>
<summary>Tests, docs and the repository (2)</summary>

- **deps**: newer tools (#5)
- No type at all (abc1234)

</details>

## 👋 New contributors

* @bob made their first contribution in https://github.com/freecorps/ember/pull/2

❤️ Thanks to @ana and @bob.

---

📦 [31 packages on npm](https://www.npmjs.com/org/freecorps) at \`1.1.0\` · [every change since v1.0.0](https://github.com/freecorps/ember/compare/v1.0.0...v1.1.0)
`);
});

test("a title mentions nobody and is no HTML", () => {
  const text = page({ tag: "v1.0.0", previous: null, release: null, newcomers: [], packages: 1, changes: [{ title: "fix(cli): @types/node, `@kept` and @someone in v.id<T>, a@b.c", ref: 1, author: "ana" }] });
  expect(text).toContain("- **cli**: `@types/node`, `@kept` and `@someone` in v.id&lt;T>, a@b.c (#1) by @ana\n");
});

test("the page waits until npm shows every package, and says which one it does not", async () => {
  let turn = 0;
  const asked: string[] = [];
  const io = { has: async (name: string) => (asked.push(name), name === "a" || turn >= 2), pause: async () => void turn++, log: () => {} };
  await onNpm(["a", "b"], "1.0.0", io);
  expect(asked).toEqual(["a", "b", "b", "b"]);
  turn = -100;
  await expect(onNpm(["a", "b"], "1.0.0", io, 3)).rejects.toThrow("npm does not show b at 1.0.0");
});
