// The aliases of a `vitest.config.*` or a `vite.config.*`, which `tsc` may know nothing of (a suite that nothing type-checks).
// The config is read, and not run: what it works out in another way than those here is no alias that this command knows.

import { readFileSync } from "node:fs";
import ts from "typescript";
import { dirname, isAbsolute, join, resolve } from "../paths.ts";

type Value = string | { url: string } | undefined;
const unwrap = (n: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isNonNullExpression(n) ? unwrap(n.expression) : n);
const nameOf = (n: ts.PropertyName | undefined): string | undefined => (n && (ts.isIdentifier(n) || ts.isStringLiteralLike(n)) ? n.text : undefined);

/** What a config says, as far as it is written out. */
export interface ConfigReader {
  /** The path that an expression makes (an absolute one, or as it is written). `swap`: literals read as another text. */
  path(e: ts.Expression, swap?: ReadonlyMap<ts.Node, string>): string | undefined;
  /** Each entry of an `alias`: its name, and the expression of where it leads. */
  aliases(): { name: string; to: ts.Expression }[];
}

export function configReader(sf: ts.SourceFile, file: string): ConfigReader {
  const dir = dirname(file);
  let swapped: ReadonlyMap<ts.Node, string> | undefined;
  /** The constants and the functions of the file, by name. */
  const names = new Map<string, ts.Expression | ts.FunctionDeclaration>();
  for (const st of sf.statements) {
    if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && d.initializer) names.set(d.name.text, unwrap(d.initializer));
    if (ts.isFunctionDeclaration(st) && st.name) names.set(st.name.text, st);
  }
  /** `import.meta.<name>`, and `__dirname`. */
  const isMeta = (n: ts.Expression, name: string): boolean => ts.isPropertyAccessExpression(n) && ts.isMetaProperty(n.expression) && n.name.text === name;

  const read = (e: ts.Expression, given: ReadonlyMap<string, Value>, depth = 0): Value => {
    const n = unwrap(e);
    if (depth > 20) return undefined;
    const at = (x: ts.Expression | undefined) => (x ? read(x, given, depth + 1) : undefined);
    if (ts.isStringLiteralLike(n)) return swapped?.get(n) ?? n.text;
    if (ts.isTemplateExpression(n)) {
      let text = n.head.text;
      for (const s of n.templateSpans) {
        const part = at(s.expression);
        if (typeof part !== "string") return undefined;
        text += part + s.literal.text;
      }
      return text;
    }
    if (isMeta(n, "dirname") || (ts.isIdentifier(n) && n.text === "__dirname" && !names.has("__dirname"))) return dir;
    if (isMeta(n, "filename") || (ts.isIdentifier(n) && n.text === "__filename" && !names.has("__filename"))) return file;
    if (isMeta(n, "url")) return { url: file };
    if (ts.isIdentifier(n)) {
      if (given.has(n.text)) return given.get(n.text);
      const to = names.get(n.text);
      return to && ts.isExpression(to) ? read(to, new Map(), depth + 1) : undefined;
    }
    // `new URL("./convex", import.meta.url)`, and its `.pathname`.
    if (ts.isNewExpression(n) && n.expression.getText(sf) === "URL") {
      const [path, base] = [at(n.arguments?.[0]), at(n.arguments?.[1])];
      return typeof path === "string" && typeof base === "object" ? { url: resolve(dirname(base.url), path) } : undefined;
    }
    if (ts.isPropertyAccessExpression(n) && n.name.text === "pathname") {
      const url = at(n.expression);
      return typeof url === "object" ? url.url : undefined;
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const [a, b] = [at(n.left), at(n.right)];
      return typeof a === "string" && typeof b === "string" ? a + b : undefined;
    }
    if (!ts.isCallExpression(n)) return undefined;
    const called = ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : ts.isIdentifier(n.expression) ? n.expression.text : undefined;
    const own = ts.isIdentifier(n.expression) ? names.get(n.expression.text) : undefined;
    const args = n.arguments.map(at);
    if (own) {
      // (`const at = (path: string) => fileURLToPath(new URL(path, import.meta.url))`)
      if (!ts.isArrowFunction(own) && !ts.isFunctionExpression(own) && !ts.isFunctionDeclaration(own)) return undefined;
      const [only] = own.body && ts.isBlock(own.body) ? own.body.statements : [];
      const result = !own.body ? undefined : !ts.isBlock(own.body) ? own.body : own.body.statements.length === 1 && only && ts.isReturnStatement(only) ? only.expression : undefined;
      if (!result || !own.parameters.every((p) => ts.isIdentifier(p.name) && !p.dotDotDotToken)) return undefined;
      return read(result, new Map(own.parameters.map((p, i) => [(p.name as ts.Identifier).text, args[i]])), depth + 1);
    }
    if (called === "fileURLToPath") return typeof args[0] === "object" ? args[0].url : undefined;
    if (called === "dirname") return typeof args[0] === "string" ? dirname(args[0]) : undefined;
    // (`resolve("convex")` is of the folder that the tests are run in: the config's, as a rule.)
    if ((called === "resolve" || called === "join") && args.length && args.every((a) => typeof a === "string")) return called === "resolve" ? resolve(dir, ...(args as string[])) : join(...(args as string[]));
    return undefined;
  };

  const found: { name: string; to: ts.Expression }[] = [];
  const add = (name: string | undefined, to: ts.Expression) => void (name && found.push({ name, to }));
  const alias = (e: ts.Expression, depth = 0): void => {
    const n = unwrap(e);
    const to = ts.isIdentifier(n) ? names.get(n.text) : undefined;
    if (to && ts.isExpression(to) && depth < 5) return alias(to, depth + 1);
    if (ts.isObjectLiteralExpression(n)) for (const p of n.properties) {
      if (ts.isPropertyAssignment(p)) add(nameOf(p.name), p.initializer);
      if (ts.isSpreadAssignment(p)) alias(p.expression, depth + 1);
    }
    // `[{ find: "@functions", replacement: … }]`
    if (ts.isArrayLiteralExpression(n)) for (const x of n.elements) {
      const o = ts.isObjectLiteralExpression(x) ? new Map(x.properties.flatMap((p) => (ts.isPropertyAssignment(p) ? [[nameOf(p.name), p.initializer] as const] : []))) : undefined;
      const [find, replacement] = [o?.get("find"), o?.get("replacement")];
      if (find && replacement && ts.isStringLiteralLike(find)) add(find.text, replacement);
    }
  };
  const visit = (n: ts.Node): void => {
    if (ts.isPropertyAssignment(n) && nameOf(n.name) === "alias") alias(n.initializer);
    else if (ts.isShorthandPropertyAssignment(n) && n.name.text === "alias") alias(n.name);
    else ts.forEachChild(n, visit);
  };
  return {
    path(e, swap) {
      swapped = swap;
      const v = read(e, new Map());
      swapped = undefined;
      return typeof v === "object" ? v.url : v;
    },
    aliases() {
      found.length = 0;
      visit(sf);
      return [...found];
    },
  };
}

/** Alias → the absolute path that it means, as `paths` of a tsconfig: the name itself, and what is below it. */
export function viteAliases(file: string): Record<string, string[]> {
  const config = configReader(ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true), file);
  const paths: Record<string, string[]> = {};
  for (const { name, to } of config.aliases()) {
    const path = config.path(to);
    // (A relative path is no folder of the config's: Vite takes it from each file that has the import.)
    if (path === undefined || !isAbsolute(path) || Object.hasOwn(paths, name)) continue;
    const below = (s: string) => `${s.replace(/\/$/, "")}/*`;
    if (!name.endsWith("/")) paths[name] = [path];
    paths[below(name)] = [below(path)];
  }
  return paths;
}
