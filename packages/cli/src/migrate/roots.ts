// The root-cause report of `ember migrate convex` (#238, docs/migrate-from-convex.md "The root-cause report"):
// reporting only. Nothing here changes what the codemod converts, its findings or the `manual` count.
//
// After the fixed point (`Analysis.settle`), every candidate that stays async is explained again against the FINAL
// sync set (a candidate's own `blockers` are the ones found when it dropped, which can miss callees that dropped
// later). A nested function that dropped only because its parent did was never scanned: its awaits are classified
// from declarations, not types (`Analysis.typeless`; asking the checker would type-check its body, for the report
// alone). Each blocker is either
// - a cascade: a call to a candidate that stays async, `inside X` for a nested function, or a `Promise.all` element
//   that is such a call (the element and its callee are named), or
// - a root, with a stable key: the declaration (file:line and name) of an async function that is not a candidate, or
//   a reason class plus the normalized callee text (`fetch`, `ctx.runAction(<action>)`, timers, `new Promise`,
//   `Promise.race`..., values of unknown or Promise type).
// - an unknown caller (callers.ts): the one call or use, at the top, that is not known to be of a query or a mutation.
//   Every function below it stays async or is copied for that one reason, so the first item that has it is the root
//   item, and the others are its consequences.
//
// Manual findings that do not come from the async analysis (`convex-config`, `unsupported-api`, `mixed-ctx`...) are
// roots by themselves, keyed by code and file:line.
//
// Root item: a manual finding with a root blocker of its own (a root inside a nested function counts for the
// function that holds it: a nested callback is never a manual item by itself). Root cause: a distinct key that blocks
// at least one manual item. Blast radius: the manual items reachable from the root's holders through reverse cascade
// edges. Unblocks alone: the manual items whose candidate becomes synchronous when only that root is resolved. That
// is the greatest fixed point again, on the blocker graph: a candidate is unblocked when every root it reaches
// through cascades (its parent included, for a nested one) is that one root. Each candidate's set of reachable roots
// is tracked as "none, one key, or many", so the propagation is linear in the graph. It is an estimate: resolving a
// root for real can change other classifications.
//
// Determinism: candidates are ordered by file and position, keys are compared as plain strings, and every list is
// sorted before it leaves this module.

import ts from "typescript";
import { isFnNode, norm, skipOuter, useText, type Analysis, type Candidate, type Finding, type FnNode, type Klass, type RootKind } from "./analyze.ts";

export type RootCauseKind = RootKind | "finding";

/** One reason a function stays async, as the report and `--json` name it. */
export interface BlockerInfo {
  kind: "cascade" | "root";
  /** Line of the await or return (of the function itself for `inside X`), in the finding's file. */
  line: number;
  label: string;
  /** cascade: the candidate that stays async. */
  callee?: { name: string; file: string; line: number };
  /** root: the root cause's key. */
  key?: string;
}

export interface RootItemRef {
  file: string;
  line: number;
  code: string;
}

export interface RootCause {
  key: string;
  kind: RootCauseKind;
  /** The declaration for `async-function`, the finding itself for `finding`, else the first place it is awaited. */
  file: string;
  line: number;
  label: string;
  /** Manual items that become synchronous when only this root is resolved (an estimate). */
  unblocks: number;
  unblocksHandlers: number;
  /** Manual items it blocks, directly or through cascades. */
  blastRadius: number;
  blastHandlers: number;
  /** Where it is a direct blocker (the function holding it, with its finding's code; `nested` when not reported). */
  items: RootItemRef[];
}

export type ExplainedFinding = Finding & { blockers?: BlockerInfo[] };

export interface RootReport {
  /** Manual findings with a root blocker of their own. */
  rootItems: number;
  /** Distinct root keys that block at least one manual item. */
  rootCauses: number;
  /** Sorted by unblocks, then blast radius (both descending), then key. */
  roots: RootCause[];
  /** The findings in the result's order; the ones made for a function that stays async carry its blockers. */
  findings: ExplainedFinding[];
}

interface RootRef {
  kind: RootKind;
  key: string;
  label: string;
  /** Set when the key is located (a declaration or one place); else the first occurrence is used. */
  at?: { file: string; line: number };
}
interface Edge {
  node: ts.Node;
  label: string;
  to?: Candidate;
  root?: RootRef;
}

const cmp = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
const byPlace = (x: { file: string; line: number }, y: { file: string; line: number }) => cmp(x.file, y.file) || x.line - y.line;

/** Builds the report (see the module comment). `findings` is the result's sorted list. */
export function rootReport(a: Analysis, findings: readonly Finding[]): RootReport {
  const place = (n: ts.Node) => ({ file: a.name(n.getSourceFile().fileName), line: a.line(n) });
  const located = (kind: RootKind, label: string, n: ts.Node): RootRef => {
    const at = place(n);
    return { kind, label, key: `${kind}:${label}@${at.file}:${at.line}`, at };
  };
  const fnRoot = (kind: RootKind, f: FnNode): RootRef => located(kind, a.nameOf(f), f);

  /** The caller that is not known, at the top of those of `f`. */
  const callerRoot = (f: FnNode): RootRef => {
    const at = a.callers.topOf(f) ?? f;
    return located("unknown-caller", isFnNode(at) ? a.nameOf(at) : useText(at), at);
  };

  /** The root a classification names (its key, label and, when located, its place). */
  const rootOf = (hint: NonNullable<Klass["root"]>, depth = 0): RootRef => {
    const { kind, at } = hint;
    // (One that only hashes: the call, or the use, that keeps it as it is.)
    const hash = kind === "async-function" && hint.decl && depth < 8 ? a.hashStays(hint.decl) : undefined;
    if (hash && hash.root.decl !== hint.decl) return rootOf(hash.root, depth + 1);
    if (kind === "async-function" && hint.decl) return a.callers.unseen(hint.decl) && !a.isActionOnly(hint.decl) ? callerRoot(hint.decl) : fnRoot(kind, hint.decl);
    const e = ts.isExpression(at) ? skipOuter(at) : at;
    let label: string;
    if (kind === "promise-all" || kind === "held-promise") return located(kind, norm(ts.isVariableDeclaration(e) ? e.name : e), e);
    if (kind === "started-promise") return located(kind, norm(e), e);
    // One root per cache, not one per `await` of what it holds.
    if (kind === "promise-cache") return located(kind, norm((e as { name?: ts.Node }).name ?? e), e);
    if (kind === "fetch") label = "fetch";
    else if (kind === "new-promise") label = "new Promise";
    else if (kind === "run-action" && ts.isCallExpression(e)) label = `ctx.runAction(${e.arguments[0] ? norm(e.arguments[0]) : ""})`;
    else if (kind === "timer" || kind === "promise-method") label = norm(e);
    else if (ts.isCallExpression(e)) {
      // A value of unknown or Promise type returned by a call: keyed on the callee (its declaration when in the project).
      const callee = skipOuter(e.expression);
      const f = a.functionOf(callee);
      if (f) return fnRoot(kind, f);
      const segs = a.chain(callee);
      label = segs ? segs.join(".") : norm(callee);
    } else if (ts.isIdentifier(e)) {
      const d = a.declOf(e);
      return d && a.inProject(d) ? located(kind, e.text, d) : { kind, label: e.text, key: `${kind}:${e.text}` };
    } else return located(kind, norm(e), e);
    return { kind, label, key: `${kind}:${label}` };
  };

  /**
   * The edges of one classification, labelled with the analyzer's own text (the finding's message says the same). A
   * `Promise.all` is split into its elements (Analysis.allBlocks, the rule the conversion uses).
   */
  const edgesOf = (n: ts.Node, k: Klass, prefix: string, depth: number): Edge[] => {
    if (k.via) return [{ node: n, label: `${prefix} ${k.why}`, to: k.via }];
    if (k.all) {
      // The depth the analyzer split this `Promise.all` at, so its pieces are the ones the conversion saw (a deeper
      // call cuts sooner: past its limit allBlocks gives one opaque piece without `all`, which ends the recursion).
      const pieces = depth > 64 ? [] : a.allBlocks(k.all, k.allDepth ?? depth + 1);
      if (pieces.length) return pieces.flatMap((p) => edgesOf(n, p.klass, `${prefix} \`Promise.all\`, ${p.label}:`, depth + 1));
      const root = located("promise-all", norm(k.all), k.all);
      return [{ node: n, label: `${prefix} ${k.why ?? "a Promise"}`, root }];
    }
    if (k.root) return [{ node: n, label: `${prefix} ${k.why ?? "a Promise"}`, root: rootOf(k.root) }];
    return [{ node: n, label: `${prefix} ${k.why ?? "a Promise"}`, root: { kind: "unknown-type", label: k.why ?? "a Promise", key: `unknown-type:${k.why ?? "a Promise"}` } }];
  };

  /** Every reason `c` stays async, against the final sync set: its parent, then its own awaits and returns. */
  const explain = (c: Candidate): Edge[] => {
    const out: Edge[] = [];
    if (c.parent && !a.sync.has(c.parent.node)) out.push({ node: c.node, label: `inside ${c.parent.name} (${a.where(c.parent.node)}), which stays async`, to: c.parent });
    if (!c.parent && c.role !== "helper" && c.role !== "transitive" && a.callers.unseen(c.node)) out.push({ node: c.node, label: `cannot change: not only queries and mutations may call it (${a.useWhat(c.node)})`, root: callerRoot(c.node) });
    // A nested function that dropped only because its parent did was never scanned by the fixed point: asking the
    // checker for its awaits' types would type-check its body for the report alone (≈1 GB on a large app), so those
    // are read from declarations (Analysis.typeless).
    a.typeless = !!c.parent && c.blockers.length === 1 && c.blockers[0]!.why.startsWith("inside ");
    try {
      for (const b of a.ownBlocks(c.node)) out.push(...edgesOf(b.node, b.klass, b.verb, 0));
    } finally {
      a.typeless = false;
    }
    return out;
  };

  // The graph: blocked candidates in file and position order, their edges, reverse cascade edges.
  const blocked = [...a.candidates.values()]
    .filter((c) => !a.sync.has(c.node) && !a.hidden(c))
    .map((c) => ({ c, ...place(c.node), pos: c.node.getStart() }))
    .sort((x, y) => byPlace(x, y) || x.pos - y.pos)
    .map((x) => x.c);
  const edges = new Map<Candidate, Edge[]>();
  const rev = new Map<Candidate, Candidate[]>();
  const own = new Map<Candidate, string[]>();
  const roots = new Map<string, RootRef & { first: { file: string; line: number }; holders: Candidate[] }>();
  for (const c of blocked) {
    const es = explain(c);
    edges.set(c, es);
    const keys: string[] = [];
    for (const e of es) {
      if (e.to && !a.sync.has(e.to.node)) {
        const r = rev.get(e.to);
        if (r) r.push(c);
        else rev.set(e.to, [c]);
      } else if (e.root) {
        const at = place(e.node);
        const prev = roots.get(e.root.key);
        if (!prev) roots.set(e.root.key, { ...e.root, first: at, holders: [c] });
        else {
          if (byPlace(at, prev.first) < 0) prev.first = at;
          if (prev.holders[prev.holders.length - 1] !== c) prev.holders.push(c);
        }
        if (!keys.includes(e.root.key)) keys.push(e.root.key);
      }
    }
    own.set(c, keys);
  }

  // Which roots each candidate reaches through cascades: undefined (none yet), one key, or MANY. Each candidate
  // changes at most twice, so the worklist is linear in the graph.
  const MANY = null;
  const reach = new Map<Candidate, string | typeof MANY>();
  const join = (c: Candidate, v: string | typeof MANY): boolean => {
    const cur = reach.get(c);
    if (cur === MANY || cur === v) return false;
    reach.set(c, cur === undefined ? v : MANY);
    return true;
  };
  const work: Candidate[] = [];
  for (const c of blocked) for (const k of own.get(c)!) if (join(c, k) && work[work.length - 1] !== c) work.push(c);
  while (work.length) {
    const c = work.pop()!;
    const v = reach.get(c)!;
    for (const d of rev.get(c) ?? []) if (join(d, v)) work.push(d);
  }

  const manualOf = (c: Candidate) => {
    const f = a.findingOf.get(c);
    return f && f.severity === "manual" ? f : undefined;
  };
  const isHandler = (f: Finding) => f.code === "async-handler";

  // Root items: a manual finding whose function, or a nested function inside it that stays async, holds a root.
  const items = new Set<Finding>();
  // (Of those with an unknown caller, one for each such caller: the first, preferably of a function it runs.)
  const below = new Map<string, Finding[]>();
  const holds = (key: string, f: Finding, first: boolean) => {
    const all = below.get(key) ?? [];
    if (first) all.unshift(f);
    else all.push(f);
    below.set(key, all);
  };
  const isCaller = (key: string) => key.startsWith("unknown-caller:");
  for (const c of blocked) {
    if (!own.get(c)!.length) continue;
    let x: Candidate | undefined = c;
    while (x && !manualOf(x) && x.role === "nested" && x.parent && !a.sync.has(x.parent.node)) x = x.parent;
    const f = x && manualOf(x);
    if (!f) continue;
    if (own.get(c)!.some((k) => !isCaller(k))) items.add(f);
    else for (const k of own.get(c)!) holds(k, f, false);
  }

  const out: RootCause[] = [];
  const unblocked = new Map<string, Finding[]>();
  for (const c of blocked) {
    const v = reach.get(c);
    const f = manualOf(c);
    if (typeof v === "string" && f) unblocked.set(v, [...(unblocked.get(v) ?? []), f]);
  }
  for (const [key, r] of roots) {
    const seen = new Set<Candidate>(r.holders);
    const queue = [...r.holders];
    for (let i = 0; i < queue.length; i++) {
      for (const d of rev.get(queue[i]!) ?? []) {
        if (seen.has(d)) continue;
        seen.add(d);
        queue.push(d);
      }
    }
    const blast = queue.map(manualOf).filter((f): f is Finding => !!f);
    if (!blast.length) continue;
    const un = unblocked.get(key) ?? [];
    const at = r.at ?? r.first;
    out.push({
      key,
      kind: r.kind,
      file: at.file,
      line: at.line,
      label: r.label,
      unblocks: un.length,
      unblocksHandlers: un.filter(isHandler).length,
      blastRadius: blast.length,
      blastHandlers: blast.filter(isHandler).length,
      items: r.holders.map((c) => ({ ...place(c.node), code: a.findingOf.get(c)?.code ?? "nested" })).sort((x, y) => byPlace(x, y) || cmp(x.code, y.code)),
    });
  }
  // Manual findings outside the async analysis: roots by themselves.
  const fromCandidates = new Map<Finding, Candidate>();
  for (const [c, f] of a.findingOf) fromCandidates.set(f, c);
  const callers: Array<[Finding, RootRef]> = [];
  for (const f of findings) {
    if (f.severity !== "manual" || fromCandidates.has(f)) continue;
    const unseen = a.unseenItems.get(f);
    if (unseen) {
      callers.push([f, callerRoot(unseen)]);
      continue;
    }
    items.add(f);
    const ref = { file: f.file, line: f.line, code: f.code };
    out.push({ key: `finding:${f.code}@${f.file}:${f.line}`, kind: "finding", file: f.file, line: f.line, label: f.code, unblocks: 1, unblocksHandlers: 0, blastRadius: 1, blastHandlers: 0, items: [ref] });
  }
  // The functions with no copy, under the caller to blame: a root of its own when no function waits on it.
  for (const [f, r] of callers) {
    holds(r.key, f, true);
    const ref = { file: f.file, line: f.line, code: f.code };
    const prev = out.find((x) => x.key === r.key);
    if (prev) {
      prev.blastRadius++;
      prev.unblocks++;
      prev.items = [...prev.items, ref].sort((x, y) => byPlace(x, y) || cmp(x.code, y.code));
    } else out.push({ key: r.key, kind: r.kind, file: r.at!.file, line: r.at!.line, label: r.label, unblocks: 1, unblocksHandlers: 0, blastRadius: 1, blastHandlers: 0, items: [ref] });
  }
  for (const all of below.values()) if (!all.some((f) => items.has(f))) items.add(all[0]!);
  // Two findings of the same code on one line share a key: one root cause, both items.
  const merged = new Map<string, RootCause>();
  for (const r of out) {
    const prev = merged.get(r.key);
    if (!prev) merged.set(r.key, r);
    else if (r.kind === "finding") {
      prev.unblocks++;
      prev.blastRadius++;
      prev.items.push(...r.items);
    }
  }
  const sorted = [...merged.values()].sort((x, y) => y.unblocks - x.unblocks || y.blastRadius - x.blastRadius || cmp(x.key, y.key));

  const info = (e: Edge): BlockerInfo => ({
    kind: e.to ? "cascade" : "root",
    line: a.line(e.node),
    label: e.label,
    ...(e.to ? { callee: { name: e.to.name, ...place(e.to.node) } } : e.root ? { key: e.root.key } : {}),
  });
  return {
    rootItems: [...items].filter((f) => f.severity === "manual").length,
    rootCauses: sorted.length,
    roots: sorted,
    findings: findings.map((f) => {
      const c = fromCandidates.get(f);
      if (c) return { ...f, blockers: edges.get(c)!.map(info) };
      const unseen = a.unseenItems.get(f);
      return unseen ? { ...f, blockers: [{ kind: "root" as const, line: f.line, label: `not only queries and mutations may call it (${a.useWhat(unseen)})`, key: callerRoot(unseen).key }] } : { ...f };
    }),
  };
}

/** What `--json` writes: the counts, the roots in report order and the findings with their blockers. */
export function rootsJson(r: { manual: number; findings: readonly Finding[]; roots: RootReport }): string {
  const body = {
    version: 1,
    manual: r.manual,
    review: r.findings.filter((f) => f.severity === "review").length,
    rootItems: r.roots.rootItems,
    rootCauses: r.roots.rootCauses,
    roots: r.roots.roots,
    findings: r.roots.findings,
  };
  return `${JSON.stringify(body, null, 2)}\n`;
}
