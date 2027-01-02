// One installed single-v1 registry per peer. Hash at installation or owner
// creation, never per delivery. A rule change requires a new format tag.
import { deepFreeze, flattenFunctions, manifestHash, sha256Hex, type CreateEngineOptions } from "@freecorps/ember-server";

type Config = Pick<CreateEngineOptions, "schema" | "functions" | "limits" | "triggers" | "maxIdAgeMs">;

export function rangeMutationPlan(config: Config) {
  // The schema freezes the top-level manifest only. Do not keep a live
  // reference to an edge or prefix under a previously computed version.
  const manifest = structuredClone(config.schema.manifest);
  if (manifestHash(manifest) !== manifest.version) throw new Error("Changed range placement schema");
  const schema = Object.create(Object.getPrototypeOf(config.schema) as object) as Config["schema"];
  Object.freeze(Object.assign(schema, config.schema, { manifest }));
  const registry = flattenFunctions(config.functions);
  const shapes = [];
  function mutation(name: string) {
    const fn = registry.get(name);
    if (fn?.type === "mutation" && fn.visibility === "public" && !name.startsWith("@") && !fn.e2ee) return fn;
    return undefined;
  }
  // Module enumeration is incidental. Field and union order affect the first
  // match, including nested ids. Keep checks that can reject a whole member.
  for (const name of [...registry.keys()].sort()) {
    const fn = mutation(name);
    if (!fn) continue;
    const args = structuredClone(fn.args);
    registry.set(name, Object.freeze({ ...fn, args }));
    shapes.push([name, args]);
  }
  deepFreeze({ manifest, shapes });
  const encoded = JSON.stringify(["single-v1/placement-1", manifest.version, shapes], (_, value) => {
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Invalid range placement number");
    return value;
  });
  const installed = Object.freeze({ ...config, schema, functions: Object.freeze(Object.fromEntries(registry)) });
  return Object.freeze({ config: installed, mutation, placement: sha256Hex(encoded) });
}
