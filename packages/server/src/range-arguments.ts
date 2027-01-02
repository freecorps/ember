// #225. The first hop is a function of the original decoded wire arguments and the
// placement schema frozen at activation. No directory hints, current map or row reads.
import { validate, type ObjectShape, type Shape, type ValidateOptions } from "@freecorps/ember-values";
import { scopesOf } from "./components.ts";
import { EmberError } from "./errors.ts";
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

type PointMode = "native-roots" | "single-v1" | "fixed-groups";
type Request = { shard: string; identity: string; clientId: string; mid: string };

/** Internal Worker lookup after logical admission. Supply the effective wire shape for
 * the function. The receiving shard must still validate the arguments and prove placement. */
export function rangeArguments(schema: Parameters<typeof scopesOf>[0], name: string, shape: ObjectShape, mode?: PointMode) {
  if (mode !== undefined && mode !== "native-roots" && mode !== "single-v1" && mode !== "fixed-groups")
    throw new Error("Invalid range point mode");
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
    if (mode && mutation && !nativePoint(schema, table, found.id, mutation.shard, mode))
      throw new EmberError("bad_request", mode === "native-roots" ? "Expected a native root point" : "Expected a native group point");
    const token = initialLocator(found.id, schema.manifest.tables[table]!.within ? "child" : "root");
    return { ok: true, token, point: { table, id: found.id } } as const;
  };
}

function nativePoint(schema: Parameters<typeof scopesOf>[0], table: string, id: string, shard: string,
  mode: PointMode) {
  const t = schema.manifest.tables[table];
  return !!t?.shard && (!t.within || mode !== "native-roots") &&
    shard.startsWith(t.shard.name + ":") && parseId(id)?.prefix === t.idPrefix;
}

/** Group installations must prove both ends of a forward on the receiving owner.
 * Never skip a foreign or unsupported first point to route on a later id. */
export function rangeQueryPoint(...definition: Parameters<typeof rangeArguments>) {
  const locate = rangeArguments(...definition);
  return (args: unknown, shard: string) => {
    const result = locate(args);
    if (!result.ok || !result.point || result.token === null) return null;
    const { table, id } = result.point;
    if (!nativePoint(definition[0], table, id, shard, definition[3] ?? "native-roots")) return null;
    return { table, id, token: result.token };
  };
}

/** The root selector stays root-only, even at full width. */
export function rangeRootArguments(schema: Parameters<typeof scopesOf>[0], name: string, shape: ObjectShape, _mode?: "native-roots") {
  const locate = rangeQueryPoint(schema, name, shape, "native-roots");
  return (args: unknown, shard: string) => locate(args, shard)?.token ?? null;
}
