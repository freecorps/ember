// What a member may have come to by a spread, by `Object.assign`, or from the class above (`ember migrate convex`, touches.ts):
//
//   const part = { note() { … } };  const desk = { name: "a", ...part };  desk.note();
//
// It is asked for each member of a name that is called, of an app that may have thousands of them and thousands of spreads. So what a
// spread takes is told once, and found by the names that it asks for, or by the member that its type has; not gone over for each member.
import ts from "typescript";

/** What an expression may be: a type, or the literal that is there. */
export interface Given {
  t: ts.Type;
  made?: ts.Node;
}
type Mix = ts.CallExpression | ts.ObjectLiteralExpression;
/** What a mix takes: `...part`, the second argument of `Object.assign({}, part)`. */
interface Taken {
  n: Mix;
  e: ts.Expression;
}
/** One that has these names may be of the type. */
interface Asks {
  names: readonly string[];
  by: Set<Taken>;
}
export interface MixedBy {
  checker: ts.TypeChecker;
  /** The literals with a spread, and the calls of `assign`. */
  mixed: readonly Mix[];
  derived: readonly ts.ClassLikeDeclaration[];
  /** What `e` may be; `isCut`: it was asked for while it, or what it goes by, is being told, and may lack something. */
  sources(e: ts.Expression): { all: readonly Given[]; isCut: boolean };
  /** What the object goes by that `n` changes: its first argument, or not told. */
  goesBy(n: ts.CallExpression, o: ts.Expression | undefined): readonly ts.Type[];
  /** Whether a value of the type may be what is written at `o`. */
  mayBe(o: ts.Node, t: ts.Type): boolean;
  /** What a value has to have to be of the type, one for each part of it; `"any"`: nothing. */
  asksOf(t: ts.Type): ReadonlyArray<readonly string[] | "any">;
  /** The names that what is written at `o` has; `"any"`: it goes by another type. */
  namesOf(o: ts.Node): ReadonlySet<string> | "any";
  /** It is said to be of another type too (`new Own() as unknown as Client`). */
  isCast(o: ts.Node): boolean;
  /** Whether a value may be of both types. */
  isOne(a: ts.Type, b: ts.Type): boolean;
  isOpen(t: ts.Type): boolean;
  /** How many members of the app have the name. */
  often(name: string): number;
}

/** The mixes, and the classes, that a member may have come to. */
interface To {
  nodes: ReadonlySet<ts.Node>;
  /** The calls of `assign`, of which it is asked what they change. */
  types: ReadonlySet<ts.CallExpression>;
}

const add = <K, V>(to: Map<K, Set<V>>, k: K, v: V): void => void (to.get(k)?.add(v) ?? to.set(k, new Set([v])));
const partsOf = (t: ts.Type): readonly ts.Type[] => (t.isUnion() ? t.types : [t]);

export class MixedIn {
  private readonly by: MixedBy;
  /** Those of which it is not told what they are: at first all, then those that were cut. */
  private readonly todo = new Set<Taken>();
  /** They take any member: of a type that says nothing, of a list of arguments. */
  private readonly ofAny = new Set<Mix>();
  private readonly ofMember = new Map<ts.Node, Set<Mix>>();
  private readonly ofMade = new Map<ts.Node, Set<Mix>>();
  /** Of those that say what they are by a type: all, those that ask for nothing, and by one of the names that each asks for. */
  private readonly typed = new Map<ts.Type, Set<Mix>>();
  private readonly asksNothing = new Set<Mix>();
  private readonly ofName = new Map<string, Map<string, Asks>>();
  private readonly classes = new Map<ts.Node, Set<ts.ClassLikeDeclaration>>();
  private readonly anyClass = new Set<ts.ClassLikeDeclaration>();
  constructor(by: MixedBy) {
    this.by = by;
    const members = (t: ts.Type): readonly ts.Node[] | undefined => {
      const parts = partsOf(t);
      return parts.some((p) => by.isOpen(p)) ? undefined : parts.flatMap((p) => p.getProperties().flatMap((q) => q.declarations ?? []));
    };
    const byType = new Map<ts.Type, readonly ts.Node[] | undefined>();
    const taken = (n: Mix, e: ts.Expression): void => {
      const t = by.checker.getTypeAtLocation(e);
      if (!byType.has(t)) byType.set(t, members(t));
      const all = byType.get(t);
      if (!all) return void this.ofAny.add(n);
      for (const d of all) add(this.ofMember, d, n);
      this.todo.add({ n, e });
    };
    for (const n of by.mixed) {
      if (ts.isObjectLiteralExpression(n)) {
        for (const p of n.properties) if (ts.isSpreadAssignment(p)) taken(n, p.expression);
        continue;
      }
      const [o, ...xs] = n.arguments;
      if (!o) continue;
      if (ts.isSpreadElement(o) || xs.some(ts.isSpreadElement)) this.ofAny.add(n);
      else for (const x of xs) taken(n, x);
    }
    for (const c of by.derived) {
      const all = members(by.checker.getTypeAtLocation(c));
      if (!all) this.anyClass.add(c);
      for (const d of all ?? []) add(this.classes, d, c);
    }
  }

  /**
   * Whether the member `m` may be in an object that is of one of `parts`, or is made at one of `from`, by one of them: that object is
   * then in no literal, and no class, that has the rest of it.
   */
  has(m: ts.Node, parts: readonly ts.Type[], from: readonly Given[]): boolean {
    const made = from.filter((y) => y.made);
    const is = ({ nodes, types }: To, gives: (t: ts.Type) => readonly ts.Node[], isAny: readonly ts.Node[]): boolean =>
      isAny.some((n) => n !== m.parent) ||
      made.some((y) => y.made !== m.parent && nodes.has(y.made!)) ||
      parts.some((p) => gives(p).some((n) => n !== m.parent)) ||
      (types.size > 0 && made.some((y) => this.changes(types, y.t).length > 0));
    // (Those of the app, and of the object that it is in, are the same for each member: what they give is kept for the type.)
    return this.of(m).some((to) => {
      let kept = this.kept.get(to);
      if (!kept) this.kept.set(to, (kept = new Map()));
      return is(to, (t) => this.givenBy(to, t, kept!), this.openIn(to));
    });
  }
  private readonly kept = new WeakMap<To, Map<ts.Type, readonly ts.Node[]>>();
  /** Those of them that may be a `t`: no more than two, one of which is not the one that is asked from. */
  private givenBy(to: To, t: ts.Type, kept: Map<ts.Type, readonly ts.Node[]>): readonly ts.Node[] {
    let out = kept.get(t);
    if (out) return out;
    const found: ts.Node[] = [];
    for (const n of to.nodes) if (found.length < 2 && this.by.mayBe(n, t)) found.push(n);
    out = found.length < 2 ? [...found, ...this.changes(to.types, t)] : found;
    kept.set(t, out);
    return out;
  }
  private readonly goes = new Map<ts.CallExpression, readonly ts.Type[]>();
  /** One of the calls that may change a `t`. */
  private changes(calls: ReadonlySet<ts.CallExpression>, t: ts.Type): readonly ts.Node[] {
    for (const n of calls) {
      let all = this.goes.get(n);
      if (!all) {
        const o = n.arguments[0]!;
        this.goes.set(n, (all = this.by.goesBy(n, ts.isSpreadElement(o) ? undefined : o)));
      }
      if (all.some((x) => this.by.isOne(t, x))) return [n];
    }
    return [];
  }
  private readonly open = new WeakMap<To, readonly ts.Node[]>();
  /** Those that say nothing of what they are. */
  private openIn(to: To): readonly ts.Node[] {
    let out = this.open.get(to);
    if (!out) this.open.set(to, (out = [...to.nodes].filter((n) => this.by.isOpen(this.by.checker.getTypeAtLocation(n)))));
    return out;
  }

  private readonly ofMine = new Map<ts.Node, To>();
  private readonly ofParent = new Map<ts.Node, To>();
  private ofApp: To | undefined;
  private of(m: ts.Node): readonly To[] {
    const cut = this.tell();
    let own = this.ofParent.get(m.parent);
    if (!own) {
      own = toOf([...this.takenFrom(m.parent, cut), ...(ts.isClassLike(m.parent) ? this.anyClass : [])]);
      if (!cut.length) this.ofParent.set(m.parent, own);
    }
    let mine = this.ofMine.get(m);
    if (!mine) this.ofMine.set(m, (mine = toOf([...(this.ofMember.get(m) ?? []), ...(ts.isClassLike(m.parent) ? (this.classes.get(m) ?? []) : [])])));
    return [(this.ofApp ??= toOf(this.ofAny)), own, mine];
  }
  /** The mixes that take what may be the object, or the class, at `o`. */
  private takenFrom(o: ts.Node, cut: ReadonlyArray<readonly [Taken, readonly Given[]]>): ReadonlySet<Mix> {
    const out = new Set<Mix>(this.ofMade.get(o));
    const names = this.by.namesOf(o);
    const addAll = (all: Iterable<Mix>): void => {
      for (const n of all) out.add(n);
    };
    if (names === "any" || this.by.isCast(o)) {
      for (const [t, all] of this.typed) if (this.by.mayBe(o, t)) addAll(all);
    } else {
      addAll(this.asksNothing);
      for (const name of names) for (const x of this.ofName.get(name)?.values() ?? []) if (x.names.every((y) => names.has(y))) for (const { n } of x.by) out.add(n);
    }
    for (const [{ n }, all] of cut) if (all.some((x) => (x.made ? x.made === o : this.by.mayBe(o, x.t)))) out.add(n);
    return out;
  }
  /** Finds out what each of them takes. Those that are cut now, with what is known: it is used, and asked again the next time. */
  private tell(): Array<readonly [Taken, readonly Given[]]> {
    let cut: Array<readonly [Taken, readonly Given[]]> = [];
    // (What cut one may be told by now, by one after it.)
    for (let before = Infinity; this.todo.size && this.todo.size < before; ) {
      before = this.todo.size;
      cut = [];
      for (const x of [...this.todo]) {
        // (Told by one that was asked on the way.)
        if (!this.todo.has(x)) continue;
        const { all, isCut } = this.by.sources(x.e);
        if (isCut) cut.push([x, all]);
        else if (this.todo.delete(x)) this.keep(x, all);
      }
    }
    return cut;
  }
  private keep(x: Taken, all: readonly Given[]): void {
    for (const { t, made } of all) {
      if (made) {
        add(this.ofMade, made, x.n);
        continue;
      }
      add(this.typed, t, x.n);
      for (const names of this.by.asksOf(t)) {
        if (names === "any" || !names.length) this.asksNothing.add(x.n);
        else {
          // (By the one that the fewest have.)
          const first = names.reduce((x, y) => (this.by.often(y) < this.by.often(x) ? y : x));
          const key = names.join("\n");
          let of = this.ofName.get(first);
          if (!of) this.ofName.set(first, (of = new Map()));
          const hit = of.get(key);
          if (hit) hit.by.add(x);
          else of.set(key, { names, by: new Set([x]) });
        }
      }
    }
  }
}
const toOf = (all: Iterable<ts.Node>): To => {
  const nodes = new Set<ts.Node>();
  const types = new Set<ts.CallExpression>();
  for (const n of all) ts.isCallExpression(n) ? types.add(n) : nodes.add(n);
  return { nodes, types };
};
