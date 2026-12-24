// Which functions of an object may be another by the time they are called (`ember migrate convex`):
//
//   const may = checks(ctx); may.book = async () => (await fetch(url)).ok; await may.book(row);
//
// The checker names the declaration of `book`, the one in the literal that `checks` returns, and not what is there now. So every
// place that may put a function in a member is looked at once: `x.book = f`, `x[key] = f`, `Object.assign(x, { book: f })`,
// `Object.defineProperty(x, "book", ...)`, `Reflect.set(x, "book", f)`. It may be the member that is asked for when the type of `x`
// has that very declaration, or when the object that has it may go by that type (`function swap(m: Rules) { m.book = ... }`).
// Which object `x` is, is not asked: a write to one of them counts for all that one literal makes.
// Not seen: a write by a key through plain `any` (`const loose: any = may; loose[key] = f`), which is how most apps fill a record.
import ts from "typescript";
import { type Analysis, outerOf, skipOuter, writeOf } from "./analyze.ts";

/** A member of `of` is given `value`; `name` is undefined for one that is computed, `value` where it is not seen. */
interface Write {
  at: ts.Node;
  of: ts.Type;
  name: string | undefined;
  value: ts.Type | undefined;
}
const isOpen = (t: ts.Type | undefined): boolean => !t || !!(t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown));
const isCalled = (t: ts.Type | undefined): boolean => !!t && (t.isUnion() ? t.types : [t]).some((x) => x.getCallSignatures().length > 0);

export class MemberWrites {
  private readonly a: Analysis;
  private all: readonly Write[] | undefined;
  private readonly known = new Map<ts.Node, ts.Node | null>();
  constructor(a: Analysis) {
    this.a = a;
  }

  /** What may put another function where `d`, a member of an object or of a class, is declared. */
  of(d: ts.Declaration): ts.Node | undefined {
    let at = this.known.get(d);
    if (at === undefined) {
      const name = (d as ts.NamedDeclaration).name;
      const key = name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isPrivateIdentifier(name)) ? name.text : undefined;
      const isMember = key !== undefined && (ts.isObjectLiteralElement(d) || ts.isClassElement(d));
      at = (isMember && (this.all ??= this.find()).find((w) => (w.name === undefined || w.name === key) && this.mayBe(w, d, key))?.at) || null;
      this.known.set(d, at);
    }
    return at ?? undefined;
  }
  private mayBe({ of, name, value }: Write, d: ts.Declaration, key: string): boolean {
    const { checker } = this.a;
    // (By `any`, one of that name: `(may as any)[key] = value` is what most apps fill a plain record with.)
    if (isOpen(of)) return name !== undefined && isCalled(value);
    if (checker.getApparentType(of).getProperty(key)?.declarations?.includes(d)) return true;
    return isCalled(value) && ts.isObjectLiteralExpression(d.parent) && this.goesBy(d.parent, checker.getNonNullableType(of));
  }
  /** Whether an object may go by the type `t`. (Not by `{}` or `object`, which say nothing of what is there; what it has more is no reason against it.) */
  private goesBy(o: ts.ObjectLiteralExpression, t: ts.Type): boolean {
    const { checker } = this.a;
    const own = checker.getTypeAtLocation(o);
    if (checker.getIndexInfosOfType(t).length) return checker.isTypeAssignableTo(own, t);
    const all = checker.getPropertiesOfType(t);
    return all.length > 0 && all.every((p) => {
      const q = own.getProperty(p.name);
      return q ? checker.isTypeAssignableTo(checker.getTypeOfSymbolAtLocation(q, o), checker.getTypeOfSymbolAtLocation(p, o)) : !!(p.flags & ts.SymbolFlags.Optional);
    });
  }

  private find(): Write[] {
    const { checker } = this.a;
    const out: Write[] = [];
    // (`(may as any).book = f`: what `may` is.)
    const typeOf = (e: ts.Expression): ts.Type => checker.getTypeAtLocation(skipOuter(e));
    const put = (to: ts.Expression, name: string | undefined, value: ts.Type | undefined): void => {
      if (isOpen(value) || isCalled(value)) out.push({ at: outerOf(to).parent, of: typeOf(to), name, value });
    };
    /** Every member of `from`, which `to` is given. */
    const putAll = (to: ts.Expression, from: ts.Expression): void => {
      const t = typeOf(from);
      if (isOpen(t)) return put(to, undefined, undefined);
      for (const p of checker.getPropertiesOfType(t)) put(to, p.name, checker.getTypeOfSymbolAtLocation(p, from));
      for (const i of checker.getIndexInfosOfType(t)) put(to, undefined, i.type);
    };
    const nameIn = (e: ts.Expression | undefined): string | undefined => (e && ts.isStringLiteralLike(skipOuter(e)) ? (skipOuter(e) as ts.StringLiteralLike).text : undefined);
    const visit = (n: ts.Node): void => {
      if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) {
        const to = writeOf(outerOf(n) as ts.Expression);
        if (to !== undefined) put(n.expression, ts.isPropertyAccessExpression(n) ? n.name.text : nameIn(n.argumentExpression), to === "other" ? undefined : typeOf(to));
      } else if (ts.isCallExpression(n)) {
        const callee = skipOuter(n.expression);
        const [to, by, ...rest] = n.arguments;
        if (to && by && ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
          const what = `${callee.expression.text}.${callee.name.text}`;
          if (what === "Object.assign") for (const x of [by, ...rest]) ts.isSpreadElement(x) ? put(to, undefined, undefined) : putAll(to, x);
          else if (what === "Object.defineProperties") for (const p of checker.getPropertiesOfType(typeOf(by))) put(to, p.name, undefined);
          else if (what === "Object.defineProperty") put(to, nameIn(by), undefined);
          else if (what === "Reflect.set") put(to, nameIn(by), rest[0] && typeOf(rest[0]));
        }
      }
      ts.forEachChild(n, visit);
    };
    this.a.eachFile(visit);
    return out;
  }
}
