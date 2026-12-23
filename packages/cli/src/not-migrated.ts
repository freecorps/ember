// The builders `ember migrate convex` could not convert (#240): each is a `.use(notMigrated("…"))`, whose functions refuse
// every call. Codegen warns while one is left, and so do `ember dev` and `ember deploy`, which run it. A deploy goes on:
// unlike a missing auth option (auth-todo.ts), a builder that refuses lets nobody in.

type Modules = Record<string, unknown>;
interface Component {
  component: { functions?: unknown; children?: readonly Component[] };
}
/** The app's modules, then those of its components (`defineApp().use(...)`), theirs included. */
function* modulesOf(modules: Modules, components: readonly Component[] = []): Iterable<unknown> {
  yield* Object.values(modules);
  for (const { component } of components) yield* modulesOf((component.functions ?? {}) as Modules, component.children);
}

/** What `notMigrated()` left on an export. None when it cannot be read: the codemod's `notConverted("name")` throws on any read. */
function refusalOf(x: unknown): { name: string; handler: unknown } | undefined {
  try {
    const { notMigrated: name, handler } = (x ?? {}) as { notMigrated?: unknown; handler?: unknown };
    return typeof name === "string" ? { name, handler } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The warning over the evaluated code: how many builders refuse, and the functions behind each. Undefined: none. A
 * builder no function is built with counts when a module exports it.
 */
export function notMigratedWarning(modules: Modules, app?: unknown): string | undefined {
  const functions = new Set<unknown>();
  // By the refusal itself, one per builder: two modules may have builders of one name.
  const by = new Map<unknown, { name: string; count: number }>();
  for (const mod of modulesOf(modules, (app as { components?: readonly Component[] } | undefined)?.components)) {
    for (const x of Object.values((mod ?? {}) as Modules)) {
      const refusal = refusalOf(x);
      if (!refusal) continue;
      const { name, handler } = refusal;
      const builder = by.get(handler) ?? { name, count: 0 };
      by.set(handler, builder);
      // A function exported twice is one; the builder itself is none.
      if (typeof x === "function" || functions.has(x)) continue;
      functions.add(x);
      builder.count++;
    }
  }
  if (!by.size) return undefined;
  const list = [...by.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).map((b) => `${b.name} (${b.count})`);
  const one = by.size === 1;
  return `${one ? "1 function builder is" : `${by.size} function builders are`} not migrated yet, so ${functions.size === 1 ? "the 1 function" : `the ${functions.size} functions`} built with ${one ? "it refuse" : "them refuse"}${functions.size === 1 ? "s" : ""} every call: ${list.join(", ")}. Port each one to a .use() middleware (see the migration report), then remove its notMigrated()`;
}
