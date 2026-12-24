// Builds every publishable package into packages/*/dist (ESM JS + .d.ts). Run with `bun run build`.
//
// - Libraries: `tsgo -p tsconfig.build.json` (native TypeScript compiler; rewriteRelativeImportExtensions turns the
//   sources' `./x.ts` imports into `./x.js`). The build config drops the "@freecorps/ember-source" condition, so a
//   package's workspace dependencies resolve to their dist/ types: packages build in dependency order.
// - CLI: declarations from tsgo; the JS is one esbuild bundle (dist/index.js) so the private apps/dashboard modules it
//   imports are inlined, with every npm dependency left external. The dashboard SPA and Worker are prebuilt into
//   dist/dashboard/ for `ember dashboard deploy` (the published CLI does not depend on apps/dashboard).
//
// In-repo development does not need this: tests, typecheck and `ember dev` run from the TypeScript sources.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import * as esbuild from "esbuild";

export const ROOT = resolve(import.meta.dir, "..");
const TSC = join(ROOT, "node_modules", ".bin", "tsgo");

interface Pkg {
  dir: string;
  name: string;
  json: Record<string, any>;
}

/** Publishable workspace packages (packages/*, not private), dependencies first. */
export function publishablePackages(): Pkg[] {
  const all: Pkg[] = [];
  for (const d of new Bun.Glob("packages/*/package.json").scanSync({ cwd: ROOT })) {
    const json = JSON.parse(readFileSync(join(ROOT, d), "utf8"));
    if (!json.private) all.push({ dir: join(ROOT, d, ".."), name: json.name, json });
  }
  const byName = new Map(all.map((p) => [p.name, p]));
  const out: Pkg[] = [];
  const seen = new Set<string>();
  const visit = (p: Pkg, path: string[]) => {
    if (seen.has(p.name)) return;
    if (path.includes(p.name)) throw new Error(`dependency cycle: ${[...path, p.name].join(" → ")}`);
    for (const dep of Object.keys({ ...p.json.dependencies, ...p.json.peerDependencies })) {
      const d = byName.get(dep);
      if (d) visit(d, [...path, p.name]);
    }
    seen.add(p.name);
    out.push(p);
  };
  for (const p of all.sort((a, b) => a.name.localeCompare(b.name))) visit(p, []);
  return out;
}

function tsc(dir: string, extra: string[] = []): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(TSC, ["-p", join(dir, "tsconfig.build.json"), ...extra], { stdio: "inherit", cwd: dir });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`tsc failed in ${dir} (exit ${code ?? "signal"})`));
    });
  });
}

async function buildCli(p: Pkg) {
  const out = join(p.dir, "dist/dashboard");
  mkdirSync(out, { recursive: true });
  const external = Object.keys(p.json.dependencies ?? {}).flatMap((d) => [d, `${d}/*`]);
  const { dashboardFromSource, dashboardDir } = await import("../packages/cli/src/dashboard.ts");
  // Resolve every input before starting any task, so a resolution failure leaves no task running.
  const workerEntry = join(dashboardDir(), "src/worker.ts");
  const results = await Promise.allSettled([
    tsc(p.dir, ["--emitDeclarationOnly"]),
    esbuild.build({
      entryPoints: [join(p.dir, "src/index.ts")],
      outfile: join(p.dir, "dist/index.js"),
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node22",
      external,
      logLevel: "warning",
    }),
    dashboardFromSource().then((src) => {
      writeFileSync(join(out, "app.js"), src.js);
      writeFileSync(join(out, "app.css"), src.css);
    }),
    esbuild.build({
      entryPoints: [workerEntry],
      outfile: join(out, "worker.js"),
      bundle: true,
      format: "esm",
      platform: "neutral",
      target: "es2023",
      logLevel: "warning",
    }),
  ]);
  const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed) throw failed.reason;
}

/**
 * Test-only build-time constants (a Vitest `define`), folded to their shipped value in a package's dist/ so no app
 * bundler `define` or global can turn them on in published code (#218: the bucketed catalog's slice-2 test flag,
 * catalog §13, W24; #220: the replicated tables' publisher, slice 1). Each source expression must appear exactly once,
 * and no reference may remain after the fold.
 */
export const DIST_CONSTANTS: Record<string, Array<{ file: string; from: string; to: string; name: string }>> = {
  "@freecorps/ember-runtime": [
    { file: "dist/directory.js", from: 'typeof __EMBER_DIR_TEST__ === "boolean" && __EMBER_DIR_TEST__', to: "false", name: "__EMBER_DIR_TEST__" },
    // The replicated tables' publisher (#220 slice 1, replicated-snapshots.md Appendix C): inert until slice 3.
    { file: "dist/replicated-publish.js", from: 'typeof __EMBER_REPLICAS_TEST__ === "boolean" && __EMBER_REPLICAS_TEST__', to: "false", name: "__EMBER_REPLICAS_TEST__" },
    // The due turn's test seams (#247): never in a published runtime.
    { file: "dist/due.js", from: 'typeof __EMBER_DUE_TEST__ === "boolean" && __EMBER_DUE_TEST__', to: "false", name: "__EMBER_DUE_TEST__" },
    // The transaction guard's test hook (#493): stops a transaction at a write.
    { file: "dist/cut-test.js", from: 'typeof __EMBER_CUT_TEST__ === "boolean" && __EMBER_CUT_TEST__', to: "false", name: "__EMBER_CUT_TEST__" },
    { file: "dist/turn-guard.js", from: 'typeof __EMBER_GUARD_TEST__ === "boolean" && __EMBER_GUARD_TEST__', to: "false", name: "__EMBER_GUARD_TEST__" },
  ],
};

export function foldDistConstants(p: Pkg) {
  for (const c of DIST_CONSTANTS[p.name] ?? []) {
    const file = join(p.dir, c.file);
    const src = readFileSync(file, "utf8");
    if (src.split(c.from).length !== 2) throw new Error(`${p.name}: ${c.file} must hold \`${c.from}\` exactly once (fold of ${c.name})`);
    writeFileSync(file, src.replace(c.from, c.to));
    for (const f of new Bun.Glob("dist/**/*.{js,d.ts,map}").scanSync({ cwd: p.dir })) {
      if (readFileSync(join(p.dir, f), "utf8").includes(c.name)) throw new Error(`${p.name}: ${f} still references ${c.name} after the fold`);
    }
  }
}

/** The files of dist/ that the package's `exports` name (`types` and `default` of each entry), and are not there. */
export function missingOutputs(p: Pkg): string[] {
  const named = (target: unknown): string[] => (typeof target === "string" ? [target] : target && typeof target === "object" ? Object.values(target).flatMap(named) : []);
  const wanted = new Set(named(p.json.exports).filter((f) => f.startsWith("./dist/")).map((f) => f.slice(2)));
  if (!wanted.size) throw new Error(`${p.name}: its "exports" name no file of dist/`);
  return [...wanted].filter((f) => !existsSync(join(p.dir, f)));
}

async function buildOne(p: Pkg) {
  const t = performance.now();
  rmSync(join(p.dir, "dist"), { recursive: true, force: true });
  if (p.name === "@freecorps/ember-cli") await buildCli(p);
  else await tsc(p.dir);
  const missing = missingOutputs(p);
  if (missing.length) throw new Error(`${p.name}: missing after build: ${missing.join(", ")}`);
  foldDistConstants(p);
  console.log(`built ${p.name} (${Math.round(performance.now() - t)} ms)`);
}

export async function build(only?: string[]) {
  const all = publishablePackages();
  const selected = only?.length
    ? all.filter((p) => only.some((o) => p.name === o || p.name.endsWith(`-${o}`)))
    : all;
  const selectedNames = new Set(selected.map((p) => p.name));
  const depsOf = new Map<string, Set<string>>();
  for (const p of selected) {
    const deps = new Set<string>();
    for (const dep of Object.keys({ ...p.json.dependencies, ...p.json.peerDependencies })) {
      if (selectedNames.has(dep)) deps.add(dep);
    }
    depsOf.set(p.name, deps);
  }

  const concurrency = Math.max(
    1,
    Number(process.env.EMBER_BUILD_CONCURRENCY) || Math.min(Math.max(availableParallelism(), 2), 6),
  );
  const done = new Set<string>();
  const pending = new Set(selected);
  const running = new Set<Promise<void>>();
  let firstError: unknown = null;

  const ready = () => [...pending].filter((p) => [...depsOf.get(p.name)!].every((d) => done.has(d)));

  while ((pending.size > 0 || running.size > 0) && !firstError) {
    for (const p of ready()) {
      if (running.size >= concurrency || firstError) break;
      pending.delete(p);
      const task = buildOne(p)
        .then(() => {
          done.add(p.name);
        })
        .catch((err) => {
          firstError ??= err;
        })
        .finally(() => {
          running.delete(task);
        });
      running.add(task);
    }
    if (running.size === 0 && pending.size > 0) {
      throw new Error(`build deadlock: unresolved dependencies for ${[...pending].map((p) => p.name).join(", ")}`);
    }
    if (running.size > 0) await Promise.race(running);
  }
  await Promise.allSettled(running);
  if (firstError) throw firstError;
}

if (import.meta.main) await build(process.argv.slice(2));
