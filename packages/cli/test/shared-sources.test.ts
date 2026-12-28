// The declaration files that the TypeScript programs of a process share (src/shared-sources.ts): the same ones while they are the same on
// disk and read with the same options, never one of the app's.
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { afterAll, describe, expect, it } from "vitest";
import { lookOnce, shareDeclarations } from "../src/shared-sources.ts";
import { TMP } from "./helpers.ts";

const dir = join(TMP, `shared-sources-${process.pid}`);
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const pkg = join(dir, "node_modules/shelf/index.d.ts");
const app = join(dir, "app.ts");
const write = (type: string, code = `import { size } from "shelf";\nexport const n: number = size;\n`) => {
  mkdirSync(join(dir, "node_modules/shelf"), { recursive: true });
  writeFileSync(join(dir, "node_modules/shelf/package.json"), JSON.stringify({ name: "shelf", version: "1.0.0", types: "index.d.ts" }));
  writeFileSync(pkg, `export declare const size: ${type};\n`);
  writeFileSync(app, code);
};
const OPTIONS: ts.CompilerOptions = { strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, types: [] };
const programOf = (options = OPTIONS, own?: (f: string) => boolean) => ts.createProgram([app], options, shareDeclarations(ts.createCompilerHost(options, true), options, own));
const errors = (p: ts.Program) => ts.getPreEmitDiagnostics(p).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
const lib = (p: ts.Program) => p.getSourceFiles().find((f) => f.fileName.endsWith("/lib.es5.d.ts"));

it("a second program has the libraries and the packages of the first, and its own files of the app", () => {
  write("number");
  const [one, two] = [programOf(), programOf()];
  expect(errors(one)).toEqual([]);
  expect(errors(two)).toEqual([]);
  expect(lib(one)).toBeDefined();
  expect(lib(two)).toBe(lib(one));
  expect(two.getSourceFile(pkg)).toBe(one.getSourceFile(pkg));
  expect(two.getSourceFile(app)).not.toBe(one.getSourceFile(app));
});

it("a package that changed on disk is read again", () => {
  write("number");
  const one = programOf();
  expect(errors(one)).toEqual([]);
  // (As long as before: its time tells.)
  write("string");
  const two = programOf();
  expect(errors(two)).toEqual(["Type 'string' is not assignable to type 'number'."]);
  expect(lib(two)).toBe(lib(one));
  expect(errors(one)).toEqual([]);
});

it("what one app declares for all is not seen by the next one", () => {
  write("number", "declare global { interface Array<T> { shelved: T } }\nexport const x = [1].shelved;\n");
  expect(errors(programOf())).toEqual([]);
  write("number", "export const x = [1].shelved;\n");
  expect(errors(programOf())).toEqual(["Property 'shelved' does not exist on type 'number[]'."]);
});

it("not shared: with options that change how a file is parsed, or a file that the host has another text of", () => {
  write("number");
  const one = programOf();
  expect(lib(programOf({ ...OPTIONS, target: ts.ScriptTarget.ES2020, lib: ["lib.es2022.d.ts"] }))).not.toBe(lib(one));
  const two = programOf(OPTIONS, (f) => f === pkg);
  expect(two.getSourceFile(pkg)).not.toBe(one.getSourceFile(pkg));
  expect(lib(two)).toBe(lib(one));
});

// (An app in this repository has the packages' sources, and each program would parse those of `@freecorps/ember-server` again.)
it("the sources of Ember's own packages are shared as their declarations are", () => {
  const values = join(import.meta.dirname, "../../values/src/index.ts");
  const program = (own?: (f: string) => boolean) => {
    const options = { ...OPTIONS, allowImportingTsExtensions: true };
    return ts.createProgram([values], options, shareDeclarations(ts.createCompilerHost(options, true), options, own)).getSourceFile(values);
  };
  expect(program()).toBeDefined();
  expect(program()).toBe(program());
  expect(program((f) => f === values)).not.toBe(program());
});

describe("lookOnce", () => {
  const seeing = () => {
    const real = ts.createCompilerHost(OPTIONS, true), asked: string[] = [];
    const count = <T>(what: string, ask: (path: string) => T) => (path: string) => (asked.push(`${what} ${path}`), ask(path));
    const host = lookOnce({ ...real, fileExists: count("file", real.fileExists), directoryExists: count("folder", real.directoryExists!), realpath: count("real", real.realpath!), getDirectories: count("in", real.getDirectories!) });
    return { host, asked };
  };

  it("asks the disk once for each path and question, whatever the answer", () => {
    write("number");
    const { host, asked } = seeing();
    const none = join(dir, "none.ts");
    for (let i = 0; i < 2; i++) {
      expect([host.fileExists(pkg), host.fileExists(none), host.fileExists(dir)]).toEqual([true, false, false]);
      expect([host.directoryExists!(dir), host.directoryExists!(none), host.directoryExists!(pkg)]).toEqual([true, false, false]);
      expect(host.getDirectories!(dir)).toEqual(["node_modules"]);
      expect(host.realpath!(app)).toBe(ts.sys.realpath!(app));
    }
    expect(asked).toEqual([`file ${pkg}`, `file ${none}`, `file ${dir}`, `folder ${dir}`, `folder ${none}`, `folder ${pkg}`, `in ${dir}`, `real ${app}`]);
  });

  it("the next host looks again: what was added, deleted or linked elsewhere since is seen", () => {
    write("number");
    const program = () => ts.createProgram([app], OPTIONS, shareDeclarations(lookOnce(ts.createCompilerHost(OPTIONS, true)), OPTIONS));
    const missing = ["Cannot find module 'shelf' or its corresponding type declarations."];
    expect(errors(program())).toEqual([]);
    rmSync(join(dir, "node_modules/shelf"), { recursive: true });
    expect(errors(program())).toEqual(missing);
    const elsewhere = (type: string) => {
      mkdirSync(join(dir, type), { recursive: true });
      writeFileSync(join(dir, type, "index.d.ts"), `export declare const size: ${type};\n`);
      rmSync(join(dir, "node_modules/shelf"), { force: true });
      symlinkSync(join(dir, type), join(dir, "node_modules/shelf"));
    };
    elsewhere("number");
    expect(errors(program())).toEqual([]);
    elsewhere("string");
    expect(errors(program())).toEqual(["Type 'string' is not assignable to type 'number'."]);
    rmSync(join(dir, "node_modules/shelf"));
    expect(errors(program())).toEqual(missing);
  });
});
