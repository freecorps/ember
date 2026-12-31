// `ember migrate convex` (PLAN §22 L9, docs/migrate-from-convex.md): ports a Convex `convex/` folder to an Ember
// `ember/` folder mechanically. Queries, mutations and the helpers they use become synchronous (PLAN D6); imports,
// validators, system tables, ConvexError, crons and convex-helpers triggers/middlewares are rewritten; everything that
// needs a human (helpers mixing database access and I/O, awaits on unknown promises, APIs without an equivalent,
// "use node" files) goes to a markdown report.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import ts from "typescript";
import { dirname, join, relative, resolve, sep } from "../paths.ts";
import { Analysis, keyOf, type Finding } from "./analyze.ts";
import { compatFile, NOT_CONVERTED_FILE } from "./auth-compat.ts";
import { BETTER_AUTH_PKG } from "./auth-config.ts";
import { packageName, quiet } from "./auth-path.ts";
import { BetterAuth, promotedFiles } from "./better-auth.ts";
import { updateOneThrew } from "./component-version.ts";
import { claimsItem, replacedClaims, unconvertedItems } from "./identity.ts";
import { componentCalls, emberInstalls, entryFindings, entryItems } from "./component-calls.ts";
import { componentFindings, findLocalComponents } from "./components.ts";
import { classifyCrons, type CronReport } from "./crons.ts";
import { emberConfigFile, envFindings, envReads, hasSetting, hasStorageRule, platformEnvFindings, readConvexAppConfig, type ConvexAppConfig, type EmberInstall } from "./env.ts";
import { isOverflow, longChain, longChains, PARTS, TOO_LONG } from "./chains.ts";
import { checkLibraries, type LibraryCheck } from "./deps.ts";
import { isDiscovered, RESERVED } from "../modules.ts";
import { bufferItems } from "./buffers.ts";
import { usesOf } from "./builders.ts";
import { dbUsesItem } from "./db-uses.ts";
import { idPatterns } from "./id-patterns.ts";
import { runOnceItem } from "./run-once.ts";
import { checkRead, errorText, FileError, inFile, isLeftOut, leftOutFile, NO_PARSE } from "./left-out.ts";
import { declares, effectsOf, loadedFrom, mayLoadLater, packagesOf, usersOf } from "./module-effects.ts";
import { outsideModules, rebased } from "./outside.ts";
import { type Packaged, packageItems } from "./package-functions.ts";
import { renderReport } from "./report.ts";
import { loadedBy, Loads } from "./loads.ts";
import { reportReservedTables } from "./reserved-tables.ts";
import { MOST_DEEP, MOST_HANDED, STEPS, WORK } from "./records.ts";
import { rootReport, type RootReport } from "./roots.ts";
import { Routes } from "./routes.ts";
import { shareDeclarations } from "../shared-sources.ts";
import { streamItems } from "./streams.ts";
import { editText, exportsOf, missingExport, rewriteTest, TEST_COMPONENTS, testComponents, testComponentsFile, testFiles, type TestResult } from "./test-files.ts";
import { keptCachesItems } from "./states.ts";
import { heldBuildersItems, stateReadsItems, survivedTriggersItems, triggersItem, triggersOrderItem, unloadedTriggersItems } from "./trigger-writes.ts";
import { withinCandidates, type WithinCandidate } from "./within.ts";
import { FileRewriter, type ErrorSite, type MigrationState, type RefusedBuilder } from "./rewrite.ts";

export type { Finding, Severity } from "./analyze.ts";
export type { CronClass, CronReport, CronSuggestion } from "./crons.ts";
export type { WithinCandidate } from "./within.ts";
export { checkLibraries, libraryLines, type LibraryCheck, type LibraryFinding } from "./deps.ts";
export { verifyMigration, type VerifyResult } from "./verify.ts";
export { rootsJson, type BlockerInfo, type ExplainedFinding, type RootCause, type RootCauseKind, type RootItemRef, type RootReport } from "./roots.ts";

export interface MigrateOptions {
  /** The Convex functions directory (`convex/`). */
  src: string;
  /** Where the Ember functions go (default `<src>/../ember`). Ignored with `inPlace`. */
  out?: string;
  /** Rewrite the files of `src` itself. */
  inPlace?: boolean;
  /** Analyse and report; write nothing. */
  dryRun?: boolean;
  /** Write into a non-empty `out`. */
  force?: boolean;
  /**
   * What to do when the codemod throws on a file (left-out.ts): leave it out, with a manual item and a module that refuses to
   * load in its place (`ember migrate convex`), or throw a `FileError` that names it (default).
   */
  leaveOut?: boolean;
  /** The library check already made (`checkLibraries(src)`); default: made here. */
  libraries?: LibraryCheck;
}

export type FileStatus = "converted" | "copied" | "unchanged" | "skipped" | "generated" | "failed";
export interface FileResult {
  /** Path relative to the source root (posix). */
  file: string;
  status: FileStatus;
  /** Change → how many (`await removed: 12`). */
  changes: Record<string, number>;
  /** Why a file was skipped. */
  note?: string;
  /** The module outside the source root this is a copy of (`../backend/auth.ts`, outside.ts). */
  from?: string;
}

export interface MigrateResult {
  src: string;
  outDir: string;
  files: FileResult[];
  /** The files the codemod failed on, with the error: each has a manual item, and a module that throws in its place (left-out.ts). */
  notConverted: Array<{ file: string; error: string }>;
  findings: Finding[];
  errors: ErrorSite[];
  triggers: Array<{ module: string; name: string; table: string }>;
  /** The convex-helpers builders not converted, each refusing every call, with the functions behind it (builders.ts). */
  refused: RefusedBuilder[];
  /** Whether the folder has a query or a mutation (one that was synchronous already too). */
  hasFunctions: boolean;
  /** Functions made synchronous / that stay async, by role. */
  sync: { converted: number; handlers: number; helpers: number; blocked: number };
  /** Files written (absolute), empty on a dry run. */
  written: string[];
  /** New text of each converted or generated file, by path relative to the source root. */
  outputs: Record<string, string>;
  /** The markdown report. */
  report: string;
  /** "manual" findings (what `--check` fails on). */
  manual: number;
  /** Which libraries run in an Ember action (deps.ts). */
  libraries: LibraryCheck;
  /** What each cron of crons.ts becomes with due indexes (crons.ts; suggestions only). */
  crons: CronReport[];
  /** Tables whose rows are written together with a parent's (within.ts; suggestions only). */
  within: WithinCandidate[];
  /** The manual items grouped by root cause (roots.ts; reporting only, what `--json` writes). */
  roots: RootReport;
  /** How much of the ceiling for reading who calls what was used (`WORK` in records.ts; past it, callers are unknown). */
  followed: number;
  /** The same, for whose cache one is (one-load.ts), which has a ceiling of its own. */
  owned: number;
}

const CODE = /\.([cm]?ts|tsx|[cm]?js|jsx)$/;

function walk(dir: string, root = dir, out: string[] = []): string[] {
  for (const name of readdirSync(dir).sort()) {
    if (name === "node_modules" || name === "_generated" || name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, root, out);
    else out.push(relative(root, p));
  }
  return out;
}

/** The files on disk, with `texts` (by absolute path) in the place of theirs, or where there is none. */
function hostWith(texts: ReadonlyMap<string, string>, options: ts.CompilerOptions): ts.CompilerHost {
  const host = ts.createCompilerHost(options, true);
  const { readFile, fileExists, directoryExists } = host;
  const dirs = new Set<string>();
  for (const f of texts.keys()) for (let d = dirname(f); !dirs.has(d); d = dirname(d)) dirs.add(d);
  host.readFile = (f) => texts.get(f) ?? readFile(f);
  host.fileExists = (f) => texts.has(f) || fileExists(f);
  host.directoryExists = (d) => dirs.has(d) || !!directoryExists?.(d);
  return shareDeclarations(host, options, (f) => texts.has(f));
}

/** `aliases`: the options of the nearest tsconfig.json, for a folder without its own. */
function compilerOptions(src: string, aliases: ts.CompilerOptions): ts.CompilerOptions {
  const base: ts.CompilerOptions = {
    allowJs: true,
    checkJs: false,
    noEmit: true,
    strict: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.Preserve,
    allowImportingTsExtensions: true,
  };
  const cfg = join(src, "tsconfig.json");
  const { paths, baseUrl, pathsBasePath } = aliases;
  if (!existsSync(cfg)) return { ...base, ...(paths ? { paths, pathsBasePath } : {}), ...(baseUrl ? { baseUrl } : {}) };
  const read = ts.readConfigFile(cfg, (p) => readFileSync(p, "utf8"));
  if (read.error) return base;
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, src);
  return { ...base, ...parsed.options, noEmit: true, allowJs: true };
}

/**
 * Runs the codemod (see the module comment). Throws on a bad `src`/`out`, and on a file it fails on unless `leaveOut`: then
 * everything is converted again from the start without it, so nothing is kept that was made for it as a converted file.
 */
export function migrateConvex(options: MigrateOptions): MigrateResult {
  const left = new Map<string, string>();
  const look: Look = { part: 0 };
  for (;;) {
    try {
      return convert(options, left, look);
    } catch (e) {
      // (Once more, with the chains cut that are too long for the stack: chains.ts.)
      const part = isOverflow(e instanceof FileError ? e.cause : e) ? PARTS.find((x) => x > look.part && look.isLong?.(x)) : undefined;
      if (part) {
        look.part = part;
        continue;
      }
      if (!options.leaveOut || !(e instanceof FileError) || [...e.files.keys()].some((f) => left.has(f))) throw e;
      for (const [f, error] of e.files) left.set(f, errorText(error));
    }
  }
}
/** The chains of functions that are too long for the stack: the part of the limits (`PARTS`) that they are cut at, 0 as long as it holds them. */
interface Look { part: number; isLong?: (part: number) => boolean }

const EMBER_CONFIG = /^ember\.config\.(ts|js|mts)$/;

/** One conversion, written only once it is whole. `left`: the files that are not to be converted (paths in the folder), and why. */
function convert(options: MigrateOptions, left: ReadonlyMap<string, string>, look: Look): MigrateResult {
  const src = resolve(options.src);
  if (!existsSync(src) || !statSync(src).isDirectory()) throw new Error(`${src} is not a directory (pass --src <convex dir>)`);
  const outDir = options.inPlace ? src : resolve(options.out ?? join(dirname(src), "ember"));
  if (!options.inPlace) {
    if (outDir === src) throw new Error("--out is the source directory: use --in-place to rewrite it");
    if (outDir.startsWith(src + sep)) throw new Error(`--out (${outDir}) is inside the source directory`);
    if (!options.dryRun && !options.force && existsSync(outDir) && readdirSync(outDir).length) throw new Error(`${outDir} is not empty (pass --force to write into it)`);
  }

  // The original sources' libraries, before anything is written (with --in-place the output lands in src, and its
  // generated files import Ember's own packages).
  const libraries = options.libraries ?? checkLibraries(src);
  const all = walk(src);
  const files: FileResult[] = [];
  const skipped = new Map<string, string>();
  // Local components (#238 item 2): not converted, reported once each (components.ts).
  const components = findLocalComponents(src, all);
  const inComponent = new Map<string, string>();
  const read = (f: string) => readFileSync(join(src, f), "utf8");
  const promoted = promotedFiles(components, read);
  for (const c of components) for (const f of c.files) if (!promoted.has(f)) inComponent.set(f, `local Convex component \`${c.name}\` (${c.config}): not converted`);
  /** convex.config.ts's `defineApp({ env })`, moved into ember.config.ts (env.ts, #245). */
  let appConfig: { file: string; config: ConvexAppConfig; installs: EmberInstall[] } | null = null;
  /** Of its components: what is left for a person. */
  const installItems: Finding[] = [];
  const installed: Array<{ from: string; file: string; line: number }> = [];
  const manualConfig = new Set<string>();
  /** Better Auth's component (better-auth.ts): the names convex.config.ts installs it as. */
  const authNames: string[] = [];
  const unreadNames: Finding[] = [];
  const authDirs = new Map(components.map((c) => [`./${c.dir}/convex.config`, c]));
  for (const f of all) {
    if (inComponent.has(f)) continue;
    if (/^auth\.config\.(ts|js)$/.test(f)) {
      skipped.set(f, "Convex auth providers: Ember's ember/auth.config.ts is Better Auth (defineAuth), not converted");
      manualConfig.add(f);
    } else if (/^convex\.config\.(ts|js)$/.test(f)) {
      const config = inFile(() => f, () => readConvexAppConfig(f, read(f)));
      const isAuth = (m: string) => BETTER_AUTH_PKG.test(m) || !!authDirs.get(m.replace(/\.(ts|js)$/, ""))?.files.some((x) => CODE.test(x) && read(x).includes("@convex-dev/better-auth"));
      const auth = config.installed.filter((c) => isAuth(c.module));
      for (const c of config.installed) {
        const local = authDirs.get(c.module.replace(/\.(ts|js)$/, ""));
        if (c.name === null && (local || isAuth(c.module))) unreadNames.push({ file: f, line: c.line, severity: "manual", code: "convex-config", message: `the name \`${local ? local.dir : "@convex-dev/better-auth"}\` is installed as is not a literal in this file (\`app.use(…, { name })\`), so which \`components.<name>\` ${local && !isAuth(c.module) ? "is it" : "is Better Auth's component"} is not known here, and ${local && !isAuth(c.module) ? "its uses are not listed" : "only the name given to `createClient` is converted: any other use of it is left as it was"}. Write the name out and run the codemod again` });
      }
      // (A name that is not read is not guessed: `createClient(components.x)` may still say it.)
      for (const c of auth) if (c.name !== null) authNames.push(c.name || (BETTER_AUTH_PKG.test(c.module) ? "betterAuth" : authDirs.get(c.module.replace(/\.(ts|js)$/, ""))!.name));
      const hasEmberConfig = all.some((x) => EMBER_CONFIG.test(x));
      const own = hasEmberConfig || config.unreadEnv ? { installs: [], left: 0, done: [], items: [] } : emberInstalls(f, config);
      for (const c of own.done) installed.push({ ...c, file: f });
      installItems.push(...own.items);
      const uses = config.uses - auth.length - own.done.length;
      if ((config.env !== null || own.installs.length) && !hasEmberConfig && !config.unreadEnv) appConfig = { file: f, config, installs: own.installs };
      if (config.unreadEnv) {
        // Never dropped silently (Prunae, #471): an env the codemod cannot read is moved by a person.
        skipped.set(f, "defineApp's env is not an inline object literal of named validators (a variable, a shorthand, a spread or a computed key): move it into ember/ember.config.ts's defineApp({ env }) by hand");
        manualConfig.add(f);
      } else if (config.env === null && auth.length > 0 && uses === 0) {
        skipped.set(f, "Better Auth's component: Ember runs Better Auth itself (ember/auth.config.ts)");
      } else if ((config.env === null && !own.installs.length) || uses > own.left || hasEmberConfig) {
        skipped.set(f, `Convex components: install Ember components in ember/ember.config.ts (defineApp().use(...))${appConfig ? `; ${[...(config.env !== null ? ["its env"] : []), ...own.done.map((c) => c.from)].join(", ")} moved there` : ""}`);
        manualConfig.add(f);
      } else skipped.set(f, `${[...(config.env !== null ? ["defineApp({ env })"] : []), ...(own.installs.length ? ["its components"] : [])].join(" and ")} moved to ember.config.ts`);
    }
  }
  const code = all.filter((f) => CODE.test(f) && !f.endsWith(".d.ts") && !skipped.has(f) && !inComponent.has(f));
  const sibling = dirname(outDir) === dirname(src);
  const outside = outsideModules(src, code, all, sibling);
  const start = (f: string) => outside.texts.get(f) ?? read(f);
  const compiler = compilerOptions(src, outside.options);
  const host = hostWith(new Map([...outside.texts].map(([f, text]) => [join(src, f), text])), compiler);
  const known = new Set(code);
  // (Only tests use them: test-files.ts converts these, and no rule for the app's code looks at them.)
  const resolveCode = (from: string, spec: string): string | undefined => {
    const to = ts.resolveModuleName(spec, join(src, from), compiler, host).resolvedModule?.resolvedFileName;
    const f = to && relative(src, to);
    return f && known.has(f) ? f : undefined;
  };
  const tests = testFiles(code, start, resolveCode);
  const own = [...code.filter((f) => !tests.has(f)), ...outside.copies.keys()];
  // (One of convex.config.ts, say: nothing is converted without it.)
  for (const [f, error] of left) if (!own.includes(f)) throw new FileError(new Map([[f, error]]));
  const failed = new Map([...left, ...own.flatMap((f): Array<[string, string]> => (!left.has(f) && isLeftOut(start(f)) ? [[f, "an earlier run failed on it, and it was not ported since"]] : []))]);
  const abs = new Map(own.filter((f) => !failed.has(f)).map((f) => [join(src, f), f]));
  // (With what is not converted: its calls of the app's functions are read, callers.ts. What a test does says nothing of the app.)
  const others = [...new Set([...all.filter((f) => CODE.test(f) && !f.endsWith(".d.ts")), ...failed.keys()])].filter((f) => !tests.has(f)).map((f) => join(src, f)).filter((f) => !abs.has(f));
  const program = ts.createProgram([...abs.keys(), ...others], compiler, host);
  const rel = (file: string) => abs.get(file) ?? relative(src, file);
  // (Every rule looks a file up by TypeScript's name for it: one that has another there would be left as it is without a word, #1034.)
  checkRead(src, abs, (file) => program.getSourceFile(file)?.fileName);
  // (TypeScript makes something of a file that has a syntax error, and what it made of it is not what was meant.)
  const broken = [...abs].flatMap(([file, f]): Array<[string, string]> => {
    const sf = program.getSourceFile(file);
    const at = sf && program.getSyntacticDiagnostics(sf)[0];
    return at ? [[f, `${NO_PARSE}, line ${sf.getLineAndCharacterOfPosition(at.start).line + 1}: ${ts.flattenDiagnosticMessageText(at.messageText, " ")}`]] : [];
  });
  if (broken.length) throw new FileError(new Map(broken));
  /** The module of the app an import of one names (paths relative to the folder), and its source as the conversion starts from it. */
  const resolved = new Map<string, string | undefined>();
  const resolveIn = (from: string, spec: string): string | undefined => {
    const key = `${dirname(from)}\n${spec}`;
    if (!resolved.has(key)) resolved.set(key, find(from, spec));
    return resolved.get(key);
  };
  const find = (from: string, spec: string): string | undefined => {
    const to = ts.resolveModuleName(spec, join(src, from), compiler, host).resolvedModule?.resolvedFileName;
    return to && !/\/(node_modules|_generated)\/|\.d\.[cm]?ts$/.test(to) && CODE.test(to) ? rel(to) : undefined;
  };
  const sourceOf = (f: string) => program.getSourceFile(join(src, f));
  const httpModule = code.filter((f) => /^http\.(ts|tsx|js|mjs)$/.test(f));
  const name = (file: string) => outside.copies.get(rel(file)) ?? rel(file);
  const a = new Analysis(program, new Set(abs.keys()), rel, name);
  a.folder = src;
  // (Of what is left out too: the rules read on in it.)
  const chains = (part: number) => longChains(a, [...abs.keys(), ...others].flatMap((file) => program.getSourceFile(file) ?? []), part);
  look.isLong = (part) => chains(part).size > 0;
  if (look.part) {
    const cut = chains(look.part);
    a.cut = cut;
    const long = new Map<string, string>();
    for (const [f, steps] of cut) {
      const file = abs.get(f.getSourceFile().fileName);
      if (file !== undefined && !long.has(file)) long.set(file, longChain(a, f, steps));
    }
    if (long.size) throw new FileError(long);
  }
  a.tests = {
    files: [...tests].map((f) => ({ file: f, text: start(f) })),
    resolve: (from, spec) => {
      const f = resolveCode(from, spec);
      return f === undefined ? undefined : join(src, f);
    },
  };
  // (One that is there already: the app was converted before, and its auth ported.)
  const ported = join(outDir, "auth.config.ts");
  if (outDir !== src && existsSync(ported)) a.replacedClaims = new Set(replacedClaims(readFileSync(ported, "utf8")));
  a.findings.push(...outside.findings);
  // What a file that is not converted registers is not read: a write to any table may fire it.
  const registers = (f: string) => /convex-helpers\/server\/triggers|\.\s*register\s*\(/.test(start(f));
  if ([...failed.keys()].some(registers)) a.unknownTrigger();
  const taken = new Set(all.map((f) => f.replace(CODE, "")));
  /** A module name none of the app's has, as a file or as a folder: `authCompat`, `emberAuthCompat`, `emberEmberAuthCompat`… */
  const free = (name: string): string => (taken.has(name) || all.some((f) => f.startsWith(`${name}/`)) ? free(`ember${name[0]!.toUpperCase()}${name.slice(1)}`) : name);
  const auth = new BetterAuth(a, [...all, ...outside.copies.keys(), ...outside.plain], components, authNames, start, outside.linked);
  auth.compatModule = free("authCompat");
  auth.placeholderModule = free("notConverted");
  if (auth.active) {
    a.auth = auth;
    auth.updateThrew = updateOneThrew(src);
    auth.prepare();
  }
  inFile(() => a.at && rel(a.at.getSourceFile().fileName), () => a.run());
  a.findings.push(...unreadNames);
  const http = loadedFrom(httpModule, sourceOf, resolveIn);
  const routes = new Routes(a, auth.routes, (sf) => http.has(rel(sf.fileName)));
  auth.leftOut = (n) => routes.has(n);
  auth.plan();
  for (const what of routes.closes) auth.config?.close(what);
  auth.config?.written(program.getSourceFiles().filter((sf) => !sf.isDeclarationFile && !sf.fileName.includes("/node_modules/")));
  if (auth.active) reportReservedTables(a, auth.optionsNode);

  const errorsModule = free("errors");
  const st: MigrationState = { a, errorsModule, errors: new Map(), triggers: [], refused: [], wrappers: new Set(), auth, routes, entries: new Map() };
  if (auth.unauthenticated.length) st.errors.set("Unauthenticated", { code: "Unauthenticated", raw: new Set(["Unauthenticated"]), sites: [...auth.unauthenticated] });
  const outputs = new Map<string, string>();
  for (const [f, error] of failed) {
    const from = outside.copies.get(f);
    const text = start(f);
    outputs.set(f, isLeftOut(text) ? text : leftOutFile(from ?? f, text, error));
    files.push({ file: f, status: "failed", changes: {}, note: `The codemod failed on it: ${error}`, ...(from !== undefined ? { from } : {}) });
    const users = [...abs].filter(([file, x]) => ts.preProcessFile(program.getSourceFile(file)?.text ?? "").importedFiles.some((i) => resolveIn(x, i.fileName) === f)).map(([file]) => `\`${name(file)}\``);
    a.findings.push({
      file: from ?? f,
      line: 1,
      severity: "manual",
      code: "file-not-converted",
      message:
        `the codemod failed on this file (${error}), and left all of it out. The module in its place throws as it loads, with the original in comments, so the app cannot run until you port it by hand` +
        `${registers(f) ? "; the triggers it registers go in ember/triggers.ts, where they run on the writes of every mutation, also of those built without `wrapDB`, and of the writes of other triggers unless one is `trigger(fn, { nested: false })`: check what else writes to their tables" : ""}. ` +
        `${users.length ? `${users.join(", ")} import${users.length === 1 ? "s" : ""} it: what ${users.length === 1 ? "it calls" : "they call"} there is taken as not known, and stays as it was, \`await\` included. ` : ""}` +
        (error.startsWith(NO_PARSE) ? "Correct it, and run the codemod again" : error.startsWith(TOO_LONG) ? "Make the chain shorter (a loop, or a function that does the work of several), and run the codemod again" : "This is a fault of the codemod, not of your code: report it with the error, or change what it fails on and run the codemod again"),
    });
    if (/better-?auth/i.test(text)) auth.config?.close(`what ${from ?? f} has of Better Auth, which was not converted`, "tables");
  }
  const dropped: Map<ts.Node, ts.Node | undefined> = new Map();
  /**
   * Says of each copy whether the output loads it, and of every module that Convex loaded with Better Auth and Ember does
   * not, what it did as it loaded (module-effects.ts).
   */
  const lostModules = (): void => {
    const code = new Set(files.filter((r) => r.status !== "skipped" && CODE.test(r.file)).map((r) => r.file));
    const parsed = new Map<string, ts.SourceFile>();
    const written = (f: string): ts.SourceFile | undefined => {
      if (!code.has(f) || !outputs.has(f) || failed.has(f)) return sourceOf(f); // (a failed one: as it will be once ported)
      const sf = parsed.get(f) ?? ts.createSourceFile(f, outputs.get(f)!, ts.ScriptTarget.ES2022, true);
      parsed.set(f, sf);
      return sf;
    };
    const roots = [...code].filter((f) => !outside.copies.has(f) && isDiscovered(f) && !/^import\.config\./.test(f) && (RESERVED.has(f.replace(/\.\w+$/, "")) || !(sourceOf(f) && mayLoadLater(a, sourceOf(f)!))));
    const loaded = loadedFrom([...roots, ...(auth.config?.modules ?? [])], written, resolveIn, { used: true });
    const imported = loadedFrom([...code].filter((f) => !outside.copies.has(f)), written, resolveIn);
    for (const f of code) if (outside.copies.has(f)) a.findings.push(outside.review(f, imported.has(f) ? "imported" : "unused"));
    if (!auth.active) return;
    const original = loadedFrom([...httpModule, ...auth.modules], sourceOf, resolveIn);
    for (const f of original) {
      const sf = loaded.has(f) ? undefined : sourceOf(f);
      const effects = sf ? effectsOf(sf, auth.path) : [];
      if (!sf || !effects.length) continue;
      const what = effects.map((st) => `\`${quiet(st)}\` (line ${a.line(st)})`).join(", ");
      a.find(effects[0]!, "manual", outside.copies.has(f) || f.startsWith("../") ? "outside-module" : "auth-config", `${what}: what this module does as it loads. In Convex it loaded with Better Auth or with http.ts; nothing in the converted app loads it${outside.copies.has(f) ? ` (its copy is ${f})` : ""}, so that would never run. Do it in ember/auth.config.ts${auth.config ? ": a `todo(…)` there makes `ember deploy` refuse until you do, since it may be what restricts who signs in" : ""}`);
      auth.config?.close(`what ${a.name(sf.fileName)} does as it loads (${effects.map((st) => `line ${a.line(st)}`).join(", ")})`, "tables");
    }
    const config = auth.config;
    const shared = new Set([...(config?.packages ?? []).map(packageName), ...packagesOf(loadedFrom([...(config?.modules ?? []), ...(config?.later ?? [])], written, resolveIn, { later: true }), written)]);
    // A client of a package (`new Resend(key)`) that the options' callbacks use may keep what the package was told before it was
    // made, and the two apps do not load their modules in the same order: nothing else may do something with that package.
    const clients = new Map([...(auth.active && config ? auth.path.clients : [])].map(([d, by]) => [d, { by, file: rel(d.getSourceFile().fileName) }]));
    const homes = new Set([...clients.values()].map((c) => c.file));
    const told = new Set<string>();
    const near = usersOf(clients.size ? new Set([...original, ...imported]) : [], new Set([...clients.values()].map((c) => c.by)), sourceOf, resolveIn, homes);
    for (const [f, by] of near) {
      const sf = sourceOf(f);
      const effects = sf ? effectsOf(sf, auth.path).filter((st) => !(ts.isVariableStatement(st) && st.declarationList.declarations.every((d) => clients.has(d)))) : [];
      const c = [...clients.values()].find((x) => x.by === by);
      if (!sf || !effects.length || !c) continue;
      told.add(f);
      a.find(effects[0]!, "manual", "auth-config", `${effects.map((st) => `\`${quiet(st)}\` (line ${a.line(st)})`).join(", ")}: what this module does as it loads. It uses \`${c.by}\`, and so does a client that Better Auth's callbacks use (${c.file}). Ember loads the app's modules in another order than Convex did, so what one tells the package may reach the client in one app and not in the other. Check it: a \`todo(…)\` in ember/auth.config.ts makes \`ember deploy\` refuse until you do`);
      config?.close(`what ${a.name(sf.fileName)} does to \`${c.by}\` as it loads, which a client in ${c.file} uses too`);
    }
    // What two modules tell one package that the options reach: the last one may win, and it need not be the same one in both.
    for (const by of shared) {
      const all = [...usersOf(new Set([...original, ...imported]), new Set([by]), sourceOf, resolveIn).keys()].filter((f) => !told.has(f)).sort();
      const acts = all.flatMap((f) => {
        const st = effectsOf(sourceOf(f)!, auth.path).filter((x) => !declares(x, a, auth.path) && !(ts.isVariableStatement(x) && x.declarationList.declarations.every((d) => clients.has(d))));
        return st.length ? [{ f, st }] : [];
      });
      if (acts.length < 2 || !config) continue;
      const where = acts.map(({ f, st }) => `${a.name(sourceOf(f)!.fileName)}: ${st.map((x) => `\`${quiet(x)}\` (line ${a.line(x)})`).join(", ")}`).join("; ");
      a.find(acts[0]!.st[0]!, "manual", "auth-config", `${acts.length} modules that use \`${by}\`, as Better Auth's options do, do something as they load (${where}). Ember loads the app's modules in another order than Convex did, so what one tells the package may be what another replaces. Do it in one module, in the order that counts: a \`todo(…)\` in ember/auth.config.ts makes \`ember deploy\` refuse until you do`);
      config.close(`what ${acts.length} modules do to \`${by}\` as they load, in an order that is not the same now`, "tables");
    }
    for (const [f, by] of usersOf(shared.size ? imported : [], shared, written, resolveIn)) {
      const sf = original.has(f) || told.has(f) ? undefined : sourceOf(f);
      const effects = sf ? effectsOf(sf, auth.path) : [];
      if (!sf || !effects.length) continue;
      a.find(effects[0]!, "manual", "auth-config", `${effects.map((st) => `\`${quiet(st)}\` (line ${a.line(st)})`).join(", ")}: what this module does as it loads. In Convex it did not load with Better Auth or with http.ts; Ember loads every module of the app together, and this one uses \`${by}\`, as Better Auth's options do: what it changes there would reach them now. Check it: a \`todo(…)\` in ember/auth.config.ts makes \`ember deploy\` refuse until you do`);
      config?.close(`what ${a.name(sf.fileName)} does to \`${by}\` as it loads, which Better Auth's options use too`, "tables");
    }
  };

  const packaged: Packaged[] = [];
  const threw = new Map<string, unknown>();
  for (const [file, f] of abs) {
    const sf = program.getSourceFile(file);
    if (!sf) continue;
    const rw = new FileRewriter(sf, f, st);
    let text: string | null;
    try {
      text = rw.run();
    } catch (e) {
      threw.set(f, e); // (the others are still tried, to name every one that fails)
      continue;
    }
    const useNode = sf.statements.some((s) => ts.isExpressionStatement(s) && ts.isStringLiteral(s.expression) && s.expression.text === "use node");
    if (useNode) {
      const imports = sf.statements.filter(ts.isImportDeclaration).map((d) => (d.moduleSpecifier as ts.StringLiteral).text);
      a.findings.push({
        file: name(file),
        line: 1,
        severity: "review",
        code: "use-node",
        message: `"use node" (Node runtime in Convex): Ember actions run in workerd with nodejs_compat (PLAN §22 L13); imports: ${imports.length ? imports.map((m) => `\`${m}\``).join(", ") : "none"}`,
      });
    }
    const from = outside.copies.get(f);
    const empty = text !== null && !text.trim() && auth.edited(sf) && (!options.inPlace || from !== undefined);
    if (from !== undefined && empty) a.findings.push(outside.review(f, "empty"));
    if (empty) {
      files.push({ file: f, status: "skipped", changes: {}, note: "only Better Auth's setup: it is in ember/auth.config.ts now", ...(from ? { from } : {}) });
      continue;
    }
    // (Where all that it exported went away, what still imports it needs a module: TS2306.)
    if (text !== null && ts.isExternalModule(sf) && !ts.isExternalModule(ts.createSourceFile(file, text, ts.ScriptTarget.Latest))) text = `${text.trim() ? `${text.trimEnd()}\n` : ""}export {};\n`;
    // (A copy has to be written, and an import that only changed its path is a change.)
    const moved = outside.texts.has(f);
    files.push({ file: f, status: text === null && !moved ? "unchanged" : "converted", changes: { ...Object.fromEntries(rw.counts), ...(moved ? { "import paths": 1 } : {}) }, ...(from ? { from } : {}) });
    if (text !== null || moved) outputs.set(f, text ?? sf.text);
    for (const [node, kept] of rw.dropped) dropped.set(node, kept);
    packaged.push(...rw.packaged);
  }
  if (threw.size) throw new FileError(threw);
  lostModules();
  // (In the order Convex registers the triggers, which is the one it runs them in.)
  let order: string[] = [];
  inFile(() => a.at && rel(a.at.getSourceFile().fileName), () => {
    a.reportBlocked();
    streamItems(a);
    heldBuildersItems(a);
    packageItems(a, packaged);
    triggersItem(a);
    unloadedTriggersItems(a);
    triggersOrderItem(a);
    survivedTriggersItems(a);
    stateReadsItems(a);
    keptCachesItems(a);
    dbUsesItem(a);
    claimsItem(a);
    unconvertedItems(a);
    entryItems(a);
    bufferItems(a);
    const isId = (e: ts.Expression) => !!a.checker.getPropertyOfType(a.checker.getTypeAtLocation(e), "__tableName");
    a.eachFile((sf) => idPatterns(sf, { isId, usesOf: (name) => usesOf(a, name) }).forEach((x) => a.find(x.node, "review", "id-pattern", x.message)));
    runOnceItem(a);
    if (st.triggers.length) order = new Loads(a).inOrder(new Set(a.triggerRegistrations.map((r) => r.call.getSourceFile()))).map((sf) => rel(sf.fileName).replace(CODE, ""));
  });
  const generated = (f: string, text: string, changes: Record<string, number> = {}) => {
    outputs.set(f, text);
    files.push({ file: f, status: "generated", changes });
  };
  if (auth.config) {
    const from = [...skipped.keys()].find((f) => /^auth\.config\.(ts|js)$/.test(f));
    const others = from !== undefined && !onlyBetterAuth(read(from));
    if (from) skipped.delete(from);
    if (from && others) a.findings.push({ file: from, line: 1, severity: "manual", code: "auth-config", message: "Convex's auth providers besides Better Auth's have no counterpart in the generated ember/auth.config.ts (Better Auth's options): a caller signs in through Better Auth, so move what another provider did there (a social provider, `genericOAuth`, the `sso` plugin)" });
    generated("auth.config.ts", auth.config.text(auth.copies, auth.indexes), { "auth options": 1, ...(auth.indexes.size ? { indexes: [...auth.indexes.values()].reduce((n, x) => n + x.size, 0) } : {}) });
  }
  if (auth.parts.size) generated(`${auth.compatModule}.ts`, compatFile(auth.parts, { copies: auth.copies, updateThrew: auth.updateThrew, writes: auth.writable() }, errorsModule), { functions: auth.parts.size });
  if (auth.placeholders) generated(`${auth.placeholderModule}.ts`, NOT_CONVERTED_FILE);
  a.forget(dropped);
  // (By the items there are in the end.)
  inFile(() => a.at && rel(a.at.getSourceFile().fileName), () => a.reportCaches());
  a.forget(dropped);
  if (options.inPlace && existsSync(join(src, "_generated"))) {
    a.findings.push({ file: "_generated", line: 1, severity: "review", code: "generated-dir", message: "the Convex _generated/ folder is still here: delete it before `ember codegen` (Ember writes its own)" });
  }
  for (const [f, note] of skipped) {
    files.push({ file: f, status: "skipped", changes: {}, note });
    if (manualConfig.has(f)) a.findings.push({ file: f, line: 1, severity: "manual", code: f.startsWith("auth") ? "auth-config" : "convex-config", message: note });
  }
  const reads = envReads(a, [...abs.keys()].flatMap((file) => program.getSourceFile(file) ?? []));
  a.findings.push(...platformEnvFindings(reads));
  a.findings.push(...installItems);
  // Any word of storage: a call that is not recognized (`const { storage } = ctx`, a package that is given the ctx) would share ids
  // without a sign. Also in the modules outside the folder that the functions import.
  const stores = [...all, ...outside.copies.keys(), ...outside.plain].filter((f) => CODE.test(f) && !f.endsWith(".d.ts") && /storage/i.test(start(f))).map((f) => outside.copies.get(f) ?? f);
  const configs = appConfig && { own: appConfig, publicEnv: [...new Set(reads.filter((r) => r.kind && appConfig!.config.names.includes(r.name)).map((r) => r.name))].sort() };
  /** The app's own `ember.config.ts`: in the folder, or in the output of an earlier run, where a person wrote on. */
  let present = all.filter((x) => EMBER_CONFIG.test(x)).map((file) => ({ file, text: read(file) }))[0];
  if (present === undefined) {
    const text = emberConfigFile({ ...configs, files: stores.length > 0 });
    const changes = { limits: 1, ...(stores.length ? { storage: 1 } : {}), ...(configs && configs.own.config.env !== null ? { "env vars": configs.own.config.names.length } : {}), ...(configs?.publicEnv.length ? { publicEnv: configs.publicEnv.length } : {}), ...(configs?.own.installs.length ? { components: configs.own.installs.length } : {}) };
    const there = outDir === src || !existsSync(outDir) ? undefined : readdirSync(outDir).find((x) => EMBER_CONFIG.test(x));
    if (there !== undefined && readFileSync(join(outDir, there), "utf8") !== text) {
      present = { file: there, text: readFileSync(join(outDir, there), "utf8") };
      files.push({ file: there, status: "skipped", changes: {}, note: "it is in the output folder already, with another text than this command writes: left as it is" });
      a.findings.push({ file: there, line: 1, severity: "review", code: "ember-config", message: `the output folder has an ${there} that is not what this command writes (somebody edited it, or an earlier version wrote it): it is left as it is. This command would write ${Object.keys(changes).join(", ")}: compare, or delete the file to have it written again` });
    } else generated("ember.config.ts", text, changes);
  }
  if (present === undefined) a.findings.push({ file: "ember.config.ts", line: 1, severity: "info", code: "limits", message: "`limits` lets a query or a mutation read 32,000 documents and write 16,000, as in Convex. Ember's defaults are 16,384 documents, and 8,192 rows with those of the indexes" });
  else if (!hasSetting(present.text, "limits")) a.findings.push({ file: present.file, line: 1, severity: "review", code: "limits", message: "a transaction of Convex may read 32,000 documents and write 16,000. Ember's defaults are 16,384 documents, and 8,192 rows with those of the indexes: add `limits: { documentsRead: 32_000, rowsRead: 128_000, rowsWritten: 65_536, triggerRuns: 80_000 }` to defineApp here, or keep the defaults if no function comes near" });
  if (stores.length && present === undefined) {
    a.findings.push({ file: "ember.config.ts", line: 1, severity: "info", code: "file-ids", message: 'files: `storage: { fileIds: "unique" }` gives each stored file an id of its own, as in Convex. Ember\'s default is one id for the same bytes in a shard' });
    a.findings.push({ file: "ember.config.ts", line: 1, severity: "info", code: "file-gc", message: 'files: `storage: { unreferenced: "keep" }` leaves each stored file until `ctx.storage.delete`, as in Convex. Ember\'s default deletes one that no `v.file()` field names after 24 hours. Files that the app forgets are paid for: the migration guide says how to find them' });
    a.findings.push({ file: "ember.config.ts", line: 1, severity: "info", code: "file-delete", message: 'files: `storage: { deleteInUse: "allow" }` lets `ctx.storage.delete` delete a file that a `v.file()` field names, as in Convex. Ember\'s default throws `FileInUse` for it' });
  } else if (present !== undefined && stores.length) {
    if (!hasStorageRule(present.text, "unreferenced")) a.findings.push({ file: present.file, line: 1, severity: "manual", code: "file-gc", message: `the app stores files (${stores[0]}), and each stays in Convex until \`ctx.storage.delete\`. Ember deletes one that no \`v.file()\` field names 24 hours after it was stored (its id is in a string or another untyped field, in another system, or nowhere), and one that the last document let go: add \`storage: { unreferenced: "keep" }\` to defineApp here (or "collect", if that is what the app wants)` });
    if (!hasStorageRule(present.text, "fileIds")) a.findings.push({ file: present.file, line: 1, severity: "manual", code: "file-ids", message: `the app stores files (${stores[0]}), and each has an id of its own in Convex. Ember gives the same bytes in a shard one id, so two rows, or two tenants, may share a file: add \`storage: { fileIds: "unique" }\` to defineApp here (or "shared", if that is what the app wants)` });
    if (!hasStorageRule(present.text, "deleteInUse")) a.findings.push({ file: present.file, line: 1, severity: "manual", code: "file-delete", message: `the app stores files (${stores[0]}), and \`ctx.storage.delete\` deletes one in Convex whoever has its id. Ember throws \`FileInUse\` for one that a \`v.file()\` field names, and code that catches the error leaves the file: add \`storage: { fileIds: "unique", deleteInUse: "allow" }\` to defineApp here (or "refuse", if that is what the app wants)` });
  }
  if (appConfig) {
    const { config, file, installs } = appConfig;
    if (config.env !== null) a.findings.push(...envFindings(config, file, reads));
    componentCalls(a, installs);
  }
  for (const { from, ...at } of installed) if (!st.entries.has(from)) st.entries.set(from, at);
  a.findings.push(...entryFindings(st.entries));
  for (const [f, note] of inComponent) files.push(auth.carried.has(f) ? { file: f, status: "copied", changes: {} } : { file: f, status: "skipped", changes: {}, note });
  a.findings.push(...componentFindings(a, src, all, components, auth));
  const crons = classifyCrons(a);
  const within = inFile(() => a.at && rel(a.at.getSourceFile().fileName), () => withinCandidates(a));
  const installs = testComponents(src, all, read);
  let hasTestComponents = false;
  /** What tests take of the app's modules. */
  const imported: Array<{ file: string; of: TestResult["taken"] }> = [];
  for (const f of tests) {
    const text = start(f);
    const sf = ts.createSourceFile(f, text, ts.ScriptTarget.Latest, true);
    const r = rewriteTest(sf, {
      moduleOf: (spec) => {
        if (/^\.\.?(\/|$)/.test(spec)) {
          const to = join(dirname(f), spec).replace(CODE, "");
          return to.startsWith("../") ? undefined : all.some((x) => x.replace(CODE, "") === `${to}/index`) ? `${to}/index` : to;
        }
        const to = ts.resolveModuleName(spec, join(src, f), compiler, host).resolvedModule?.resolvedFileName;
        const path = to && !to.includes("/node_modules/") ? relative(src, to) : undefined;
        if (path !== undefined && !path.startsWith("../")) return path.replace(/(\.d)?\.[cm]?[jt]sx?$/, "");
        // (An alias to what Convex generates, which may be in no commit.)
        return to === undefined ? /(?:^|\/)(_generated\/(?:api|server|dataModel))(?:\.js)?$/.exec(spec)?.[1] : undefined;
      },
      moved: (spec) => spec,
      glob: (pattern) => pattern,
      sources: (module) => {
        const file = all.find((x) => CODE.test(x) && x.replace(CODE, "") === module);
        return file === undefined || tests.has(file) ? undefined : { was: start(file), now: outputs.get(file) ?? read(file) };
      },
      components: installs,
    });
    a.findings.push(...r.findings.map((x) => ({ file: f, ...x })));
    imported.push({ file: f, of: r.taken });
    if (r.components) hasTestComponents = true;
    const moved = outside.texts.has(f);
    if (r.edits.length || moved) outputs.set(f, editText(text, r.edits));
    files.push({ file: f, status: r.edits.length || moved ? "converted" : "unchanged", changes: { ...Object.fromEntries(r.counts), ...(moved ? { "import paths": 1 } : {}) } });
  }
  if (hasTestComponents) generated(`${TEST_COMPONENTS}.ts`, testComponentsFile([...installs.auth][0]!));
  for (const f of all) if (!tests.has(f) && !abs.has(join(src, f)) && !skipped.has(f) && !inComponent.has(f) && !outputs.has(f)) files.push({ file: f, status: "copied", changes: {} });

  // Generated: ember/errors.ts (ConvexError codes) and ember/triggers.ts (convex-helpers triggers).
  const errors = [...st.errors.values()].sort((x, y) => (x.code === "AppError" ? 1 : y.code === "AppError" ? -1 : x.code.localeCompare(y.code)));
  if (errors.length) {
    const f = `${errorsModule}.ts`;
    outputs.set(f, errorsFile(errors, !!st.errorBase));
    files.push({ file: f, status: "generated", changes: { "error codes": errors.length } });
  }
  if (st.triggers.length) {
    st.triggers.sort((x, y) => order.indexOf(x.module) - order.indexOf(y.module));
    const existing = all.find((f) => /^triggers\.(ts|js)$/.test(f));
    if (existing) {
      const base = outputs.get(existing) ?? readFileSync(join(src, existing), "utf8");
      const own = st.triggers.every((t) => t.module === "triggers");
      outputs.set(existing, own ? `${base.trimEnd()}\n\n${triggersDefault(st.triggers, true)}` : `${triggersImports(st.triggers, "triggers", base)}${base.trimEnd()}\n\n${triggersDefault(st.triggers, false, base)}`);
      const r = files.find((x) => x.file === existing);
      if (r) {
        if (r.status === "unchanged" || r.status === "copied") r.status = "converted";
        r.changes = { ...r.changes, triggers: st.triggers.length };
      }
      const modules = new Map(files.flatMap((x) => (CODE.test(x.file) && x.status !== "skipped" ? [[x.file.replace(CODE, ""), x.file] as const] : [])));
      const textOf = (m: string): string => outputs.get(modules.get(m)!) ?? readFileSync(join(src, modules.get(m)!), "utf8");
      for (const m of new Set(st.triggers.map((t) => t.module)))
        if (m !== "triggers" && loadedBy(m, (x) => modules.has(x), textOf).has("triggers"))
          a.findings.push({ file: modules.get(m) ?? existing, line: 1, severity: "manual", code: "triggers-file", message: `ember/triggers.ts imports the trigger of this file, and this file loads ember/triggers.ts: a cycle, in which one of them reads what the other has not made yet, so the app does not load ("is not a function", "before initialization"). Move what is taken from ember/triggers.ts (a builder, a constant) to a module of its own, and import it from there` });
      a.findings.push({ file: existing, line: 1, severity: "review", code: "triggers-file", message: "ember/triggers.ts is a reserved file in Ember (its default export is defineTriggers; functions defined there are not registered): the default export was appended; move any query/mutation it defines to another module" });
    } else {
      outputs.set("triggers.ts", `// From the convex-helpers Triggers found by \`ember migrate convex\` (contracts.md "Triggers").\n${triggersImports(st.triggers, null)}\n${triggersDefault(st.triggers, false)}`);
      files.push({ file: "triggers.ts", status: "generated", changes: { triggers: st.triggers.length } });
    }
  }

  const exported = new Map<string, Set<string> | undefined>();
  for (const { file, of } of imported) for (const t of of) {
    const to = files.find((r) => CODE.test(r.file) && r.file.replace(CODE, "") === t.module);
    if (!to || to.status === "failed") continue;
    if (!exported.has(to.file)) exported.set(to.file, to.status === "skipped" ? new Set() : exportsOf(outputs.get(to.file) ?? read(to.file)));
    const names = exported.get(to.file);
    if (names && !names.has(t.name)) a.findings.push({ file, ...missingExport(t) });
  }

  // Out of the folder, a relative import means something else from an output that is not next to it.
  if (!sibling) {
    for (const r of files) {
      if (r.status === "skipped" || !CODE.test(r.file)) continue;
      const was = outputs.get(r.file) ?? read(r.file);
      const text = rebased(was, r.file, src, outDir);
      if (text === was) continue;
      outputs.set(r.file, text);
      r.status = r.status === "generated" || r.status === "failed" ? r.status : "converted";
      r.changes = { ...r.changes, "import paths": 1 };
    }
  }

  const written: string[] = [];
  const blocked = [...a.candidates.values()].filter((c) => !a.sync.has(c.node) && !a.hidden(c) && c.blockers.some((b) => !b.why.startsWith("inside ")));
  const converted = [...a.candidates.values()].filter((c) => a.converts(c) && c.role !== "nested");
  if (a.tooFar) {
    const n = (x: number) => x.toLocaleString("en-US");
    a.find(a.tooFar, "review", "follow-limit", `the codemod stopped following functions here: it takes ${n(STEPS)} steps for one, ${n(WORK)} for the app, and goes ${n(MOST_DEEP)} deep (${n(MOST_HANDED)} helpers that hand one object on). What comes after them counts as not known, so an item that says that not every call of something is followed may be about this limit and not about your code. Nothing was converted on a guess. Report it, with the size of the app and what this line hands to whom; until then, convert the app in parts, those that others call first`);
  }
  const findings = a.findings.sort((x, y) => x.file.localeCompare(y.file) || x.line - y.line);
  const result: Omit<MigrateResult, "report"> = {
    src,
    outDir,
    files: files.sort((x, y) => x.file.localeCompare(y.file)),
    notConverted: [...failed].map(([file, error]) => ({ file: outside.copies.get(file) ?? file, error })).sort((x, y) => x.file.localeCompare(y.file)),
    findings,
    errors,
    triggers: st.triggers.map(({ module, name, table }) => ({ module, name, table })),
    refused: st.refused,
    hasFunctions: st.refused.length > 0 || [...a.candidates.values()].some((c) => c.role === "handler"),
    sync: { converted: converted.length, handlers: converted.filter((c) => c.role === "handler").length, helpers: converted.filter((c) => c.role !== "handler").length, blocked: blocked.length },
    written,
    outputs: Object.fromEntries([...outputs].sort(([x], [y]) => x.localeCompare(y))),
    manual: a.findings.filter((x) => x.severity === "manual").length,
    libraries,
    crons,
    within,
    roots: rootReport(a, findings),
    followed: a.followed,
    owned: a.owned,
  };
  const report = renderReport(result, options);

  if (!options.dryRun) {
    const emit = (f: string, text: string | Buffer) => {
      const p = join(outDir, f);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, text);
      written.push(p);
    };
    for (const r of files) {
      if (r.status === "skipped") continue;
      const text = outputs.get(r.file);
      if (options.inPlace) {
        // In place, write every file whose final text (rewrites plus anything appended, like the
        // defineTriggers default) differs from what is on disk; copied/unchanged files stay as they are.
        const p = join(src, r.file);
        if (text !== undefined && (!existsSync(p) || readFileSync(p, "utf8") !== text)) emit(r.file, text);
      } else if (text !== undefined) emit(r.file, text);
      else if (r.status === "copied" || r.status === "unchanged") emit(r.file, readFileSync(join(src, r.file)));
    }
  }
  return { ...result, report };
}

/** Convex's auth.config.ts with Better Auth's own provider alone (`getAuthConfigProvider()`, or its older literal form). */
function onlyBetterAuth(text: string): boolean {
  const sf = ts.createSourceFile("auth.config.ts", text, ts.ScriptTarget.ES2022, true);
  let list: ts.ArrayLiteralExpression | undefined;
  const visit = (n: ts.Node): void => {
    if (ts.isPropertyAssignment(n) && keyOf(n.name) === "providers" && ts.isArrayLiteralExpression(n.initializer)) list ??= n.initializer;
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return !!list && list.elements.every((e) => /^getAuthConfigProvider\(/.test(e.getText(sf)) || /CONVEX_SITE_URL[\s\S]*applicationID:\s*["']convex["']/.test(e.getText(sf)));
}

const BASE = `
/** For a class of errors of the app: \`class Missing extends ErrorBase<string>\`, whose constructor calls \`super(errors.X(data))\`. */
export class ErrorBase<Data> extends AppError<string, Data> {
  declare name: string;
  constructor(of: AppError<string, unknown>) {
    super(of.code, of.message, of.data as Data, of.status);
  }
}
`;
function errorsFile(errors: ErrorSite[], hasBase: boolean): string {
  const lines = errors.map((e) => {
    const from = e.code === "AppError" ? "ConvexError without a code (data: the original payload)" : `from ${[...e.raw].map((r) => JSON.stringify(r)).join(", ")}`;
    const sites = e.sites.length > 4 ? `${e.sites.slice(0, 4).join(", ")} (+${e.sites.length - 4})` : e.sites.join(", ");
    return `  /** ${from}: ${sites} */\n  ${e.code}: { data: v.any() /* refine */, message: messageOf(${JSON.stringify(e.code)}) },`;
  });
  return `// From the ConvexError codes found by \`ember migrate convex\` (one per code). The payload is the one the Convex code
// threw (\`{ code, ... }\` or a string), so clients reading \`error.data\` keep working; refine each \`v.any()\` into the
// payload's validator and give the errors messages of their own (docs/design/dx.md §3.2).
import { ${hasBase ? "AppError, " : ""}defineErrors, v } from "@freecorps/ember-server";

/** The payload's \`message\` (or the payload itself when it is a string), else the code. */
const messageOf =
  (code: string) =>
  (data: unknown): string =>
    typeof data === "string"
      ? data
      : typeof data === "object" && data !== null && typeof (data as { message?: unknown }).message === "string"
        ? (data as { message: string }).message
        : code;

export const errors = defineErrors({
${lines.join("\n")}
});
${hasBase ? BASE : ""}`;
}

/** What each trigger is called in ember/triggers.ts: two files may have one of the same name, and so may `text`, which has those of `skipModule`. */
function triggerNames(triggers: MigrationState["triggers"], skipModule: string | null, text: string): Map<MigrationState["triggers"][number], string> {
  const used = new Set(text.match(/[\w$]+/g));
  const out = new Map<MigrationState["triggers"][number], string>();
  for (const t of triggers) {
    let name = t.name;
    if (t.module !== skipModule) for (let n = 2; used.has(name); n++) name = `${t.name}${n}`;
    used.add(name);
    out.set(t, name);
  }
  return out;
}

function triggersImports(triggers: MigrationState["triggers"], skipModule: string | null, text = ""): string {
  const names = triggerNames(triggers, skipModule, text);
  // (`lists.mts` is imported as `./lists.mjs`: without an ending it is not found, or is `lists.ts`.)
  const specOf = (file: string): string => `./${file.replace(/\.[jt]sx?$/, "").replace(/\.([cm])ts$/, ".$1js")}`;
  const bySpec = new Map<string, string[]>();
  for (const t of triggers) if (t.module !== skipModule) bySpec.set(specOf(t.file), [...(bySpec.get(specOf(t.file)) ?? []), names.get(t) === t.name ? t.name : `${t.name} as ${names.get(t)}`]);
  const imports = [...bySpec].map(([spec, all]) => `import { ${all.join(", ")} } from ${JSON.stringify(spec)};`);
  return `import { defineTriggers } from "./_generated/server";\n${imports.join("\n")}${imports.length ? "\n" : ""}`;
}

function triggersDefault(triggers: MigrationState["triggers"], own: boolean, text = ""): string {
  const names = triggerNames(triggers, text || own ? "triggers" : null, text);
  const byTable = new Map<string, string[]>();
  for (const t of triggers) byTable.set(t.table, [...(byTable.get(t.table) ?? []), names.get(t)!]);
  const head = own ? 'import { defineTriggers } from "./_generated/server";\n\n' : "";
  return `${head}export default defineTriggers({\n${[...byTable].map(([t, names]) => `  ${/^[A-Za-z_$][\w$]*$/.test(t) ? t : JSON.stringify(t)}: [${names.join(", ")}],`).join("\n")}\n});\n`;
}
