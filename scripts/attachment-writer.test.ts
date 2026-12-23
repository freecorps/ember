// #541: a socket's attachment is written by `Shard.putAttachment` alone, which measures it, with room for what must fit
// later, and never throws. Any other name for `serializeAttachment` in packages/*/src is refused: a name put together at
// run time is not seen.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

/** The functions of `text` that name `serializeAttachment` in code, once per use. */
function writers(text: string): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node, inside: string): void => {
    const name = ts.isMethodDeclaration(n) ? n.name.getText() : inside;
    if ((ts.isIdentifier(n) || ts.isStringLiteralLike(n)) && n.text === "serializeAttachment") out.push(inside);
    ts.forEachChild(n, (c) => visit(c, name));
  };
  visit(ts.createSourceFile("x.ts", text, ts.ScriptTarget.Latest, true), "");
  return out;
}

test("one method writes attachments", () => {
  const root = join(import.meta.dir, "../packages");
  const found: Record<string, string[]> = {};
  for (const pkg of readdirSync(root)) {
    let files: string[] = [];
    try {
      files = readdirSync(join(root, pkg, "src"), { recursive: true, encoding: "utf8" });
    } catch {
      continue; // no src
    }
    for (const f of files.filter((x) => /\.(ts|tsx|mts|js|mjs)$/.test(x) && !x.endsWith(".d.ts"))) {
      const text = readFileSync(join(root, pkg, "src", f), "utf8");
      if (!/serializeAttachment|\\[ux]/.test(text)) continue;
      const w = writers(text);
      if (w.length) found[`${pkg}/src/${f}`] = w;
    }
  }
  expect(found).toEqual({ "runtime/src/shard.ts": ["putAttachment", "putAttachment"] });
});

test("other ways to name it are found", () => {
  for (const code of ["ws.serializeAttachment(a)", `ws["serializeAttachment"](a)`, "const { serializeAttachment: put } = ws", "ws?.serializeAttachment.call(ws, a)", `ws["\\u0073erializeAttachment"](a)`]) {
    expect(writers(`class S { other() { ${code}; } }`), code).toEqual(["other"]);
  }
  expect(writers("// ws.serializeAttachment(a)\nws.deserializeAttachment()")).toEqual([]);
});
