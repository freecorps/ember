// The builders `ember migrate convex` could not convert (#240): each is a `.use(notMigrated("…"))`, whose functions refuse
// every call. Codegen warns while one is left, and so do `ember dev` and `ember deploy`, which run it. A deploy goes on:
// unlike a missing auth option (auth-todo.ts), a builder that refuses lets nobody in.

/** The warning over the evaluated modules: how many builders refuse, and the functions behind each. Undefined: none. */
export function notMigratedWarning(modules: Record<string, unknown>): string | undefined {
  const functions = new Set<object>();
  // By the refusal itself, one per builder: two modules may have builders of one name.
  const by = new Map<unknown, { name: string; count: number }>();
  for (const mod of Object.values(modules)) {
    for (const x of Object.values((mod ?? {}) as Record<string, unknown>)) {
      const { notMigrated: name, handler } = (typeof x === "object" && x !== null ? x : {}) as { notMigrated?: unknown; handler?: unknown };
      // A function exported twice is one.
      if (typeof name !== "string" || functions.has(x as object)) continue;
      functions.add(x as object);
      const builder = by.get(handler) ?? { name, count: 0 };
      builder.count++;
      by.set(handler, builder);
    }
  }
  if (!by.size) return undefined;
  const list = [...by.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).map((b) => `${b.name} (${b.count})`);
  const one = by.size === 1;
  return `${one ? "1 function builder is" : `${by.size} function builders are`} not migrated yet, so ${functions.size === 1 ? "the 1 function" : `the ${functions.size} functions`} built with ${one ? "it refuse" : "them refuse"}${functions.size === 1 ? "s" : ""} every call: ${list.join(", ")}. Port each one to a .use() middleware (see the migration report), then remove its notMigrated()`;
}
