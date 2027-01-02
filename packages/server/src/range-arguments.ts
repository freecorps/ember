// #225. The first hop is a function of the original decoded wire arguments and the
// placement schema frozen at activation. No directory hints, current map or row reads.
import { validate, type ObjectShape, type Shape, type ValidateOptions } from "@freecorps/ember-values";
import { scopesOf } from "./components.ts";
import { parseId } from "./ids.ts";
import { isForeignId } from "./foreignIds.ts";
import { initialLocator, mutationHome } from "./range-ids.ts";

type DeclaredId = { table: string; id: string };

/** Only after the whole input validates. Object fields follow the declaration, arrays
 * follow their elements and dynamic record keys use UTF-16 order on every caller. */
function firstId(shape: Shape, value: unknown, options: ValidateOptions): DeclaredId | undefined {
  if (value === undefined || value === null) return;
  switch (shape.kind) {
    case "id":
      return { table: shape.table, id: value as string };
    case "object": {
      const fields = value as Record<string, unknown>;
      for (const key of Object.keys(shape.fields)) {
        if (!Object.hasOwn(fields, key)) continue;
        const found = firstId(shape.fields[key]!.shape, fields[key], options);
        if (found) return found;
      }
      break;
    }
    case "array":
      for (const item of value as unknown[]) {
        const found = firstId(shape.item, item, options);
        if (found) return found;
      }
      break;
    case "record": {
      const record = value as Record<string, unknown>;
      for (const key of Object.keys(record).sort()) {
        const found = firstId(shape.value, record[key], options);
        if (found) return found;
      }
      break;
    }
    case "union":
      // A partial match can contain an id yet fail on a later field. Only descend
      // into the first complete match, including when that member has no id.
      for (const member of shape.members)
        if (validate(member, value, options).ok) return firstId(member, value, options);
  }
}

type Request = { shard: string; identity: string; clientId: string; mid: string };

/** Internal Worker lookup after logical admission. Supply the effective wire shape for
 * the function. The receiving shard must still validate the arguments and prove placement. */
export function rangeArguments(schema: Parameters<typeof scopesOf>[0], name: string, shape: ObjectShape, mode?: "native-roots") {
  const scopes = scopesOf(schema);
  const scope = scopes.scopeOfFunction(name);
  if (!scope) throw new Error("Unknown range function scope");
  // An import's table numbers can be learned later. Do not let them change the initial
  // route of a retry. Foreign ids hash identically for roots and children.
  const options: ValidateOptions = {
    tableOfId: (id) => scopes.tableOfIdIn(scope, id),
    ...(scope.path.length ? {} : { acceptId: isForeignId }),
  };
  return (args: unknown, mutation?: Request) => {
    // Omitted defaults were not part of the request. The engine applies them later.
    const checked = validate(shape, args, options);
    if (!checked.ok) return checked;
    const found = firstId(shape, args, options);
    if (!found) {
      const token = mutation ? mutationHome(mutation.shard, mutation.identity, mutation.clientId, mutation.mid) : null;
      return { ok: true, token, point: null } as const;
    }
    const table = scope.tables.get(found.table);
    if (!table) throw new Error("Unknown range argument table");
    if (mode && mutation && !nativeRoot(schema, table, found.id, mutation.shard))
      throw new Error("Expected a native root point");
    const token = initialLocator(found.id, schema.manifest.tables[table]!.within ? "child" : "root");
    return { ok: true, token, point: { table, id: found.id } } as const;
  };
}

function nativeRoot(schema: Parameters<typeof scopesOf>[0], table: string, id: string, shard: string) {
  const root = schema.manifest.tables[table];
  return !!root?.shard && !root.within && shard.startsWith(root.shard.name + ":") && parseId(id)?.prefix === root.idPrefix;
}

/** Internal static root queries. A child or foreign id needs its own placement
 * proof. Never skip the first point to route on a later, more convenient id. */
export function rangeRootArguments(...definition: Parameters<typeof rangeArguments>) {
  const locate = rangeArguments(...definition);
  return (args: unknown, shard: string): number | null => {
    const result = locate(args);
    if (!result.ok || !result.point) return null;
    const { table, id } = result.point;
    return nativeRoot(definition[0], table, id, shard) ? result.token : null;
  };
}
