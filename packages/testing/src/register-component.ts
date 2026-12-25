// `t.registerComponent` of `convexTest`: which Ember component a suite means, and its install in the suite's app.
import { type AnyComponentDefinition, type AppDefinition, defineApp, type GenericShards, type GenericTables, isComponentDefinition, type SchemaDefinition } from "@freecorps/ember-server";
import { type OpenTestAuth, TEST_AUTH } from "./test-auth.ts";

export interface RegisteredComponent {
  name: string;
  schema: SchemaDefinition<GenericTables, GenericShards>;
  /** A glob of the component's folder: loaders or loaded modules by path. */
  modules: Record<string, unknown>;
}

const NOT_ITS_CODE = /(^|\/)_generated\/|\.(test|spec)\.[^/]*$|\.d\.[mc]?ts$/;
const HOW = `Ember's component is what defineComponent({ schema, functions }) returns: export it from one of the modules. Of a published one, its test entry registers it: import { register } from "@freecorps/ember-workpool/test"; register(t). Better Auth, also one in a folder of the app: "@freecorps/ember-auth/test"`;

/** What can be said at the call: the rest waits for the modules. */
export function checkRegistration(name: unknown, schema: unknown, modules: unknown): void {
  const what = `t.registerComponent(${JSON.stringify(name)})`;
  if (typeof name !== "string" || !name) throw new Error(`${what}: the first argument is the name that the app installs it by`);
  if (name.includes("/")) throw new Error(`${what}: a component inside another comes with it (defineComponent(...).use(child)). Remove this call`);
  if (typeof schema !== "object" || schema === null || !("manifest" in schema)) throw new Error(`${what}: the schema is not one of @freecorps/ember-server's defineSchema. ${HOW}`);
  if (typeof modules !== "object" || modules === null) throw new Error(`${what}: no modules. Pass a glob of the component's folder: import.meta.glob("../ember/myComponent/**/*.ts")`);
}

/** The component with that schema among what the modules export, or what opens an auth database. */
async function componentOf({ name, schema, modules }: RegisteredComponent): Promise<AnyComponentDefinition | { open: OpenTestAuth }> {
  const found = new Set<AnyComponentDefinition>();
  for (const [path, m] of Object.entries(modules)) {
    if (NOT_ITS_CODE.test(path)) continue;
    const mod: unknown = typeof m === "function" ? await (m as () => Promise<unknown>)() : m;
    for (const x of Object.values((mod ?? {}) as object)) {
      const open = (x as { [TEST_AUTH]?: OpenTestAuth } | null | undefined)?.[TEST_AUTH];
      if (open) return { open };
      if (isComponentDefinition(x) && x.schema === schema) found.add(x);
    }
  }
  const [component, another] = found;
  if (!component) throw new Error(`t.registerComponent(${JSON.stringify(name)}): none of its modules exports a component with that schema. ${HOW}`);
  if (another) throw new Error(`t.registerComponent(${JSON.stringify(name)}): its modules export more than one component with that schema. Pass only the module of the one that the app installs`);
  return component;
}

/** Better Auth's opener among them, whose modules are loaded. */
export const authOpener = (registered: readonly RegisteredComponent[]): OpenTestAuth | undefined =>
  registered.flatMap((r) => Object.values(r.modules)).flatMap((m) => (typeof m === "object" && m !== null ? Object.values(m) : [])).map((x) => (x as { [TEST_AUTH]?: OpenTestAuth } | null | undefined)?.[TEST_AUTH]).find((open) => open);

/** `.use(child)` gives another object, of the same component. */
const same = (a: AnyComponentDefinition, b: AnyComponentDefinition) => a.schema === b.schema && a.functions === b.functions;

export interface Registered {
  /** The suite's app with the registered components that it does not install itself: an install of its own keeps its config. */
  app: AppDefinition | undefined;
  /** Better Auth, which is no component of the app. */
  auth?: { name: string; open: OpenTestAuth };
}

export async function withRegistered(app: AppDefinition | undefined, registered: readonly RegisteredComponent[]): Promise<Registered> {
  let out = app;
  let auth: Registered["auth"];
  for (const r of registered) {
    const component = await componentOf(r);
    const what = `t.registerComponent(${JSON.stringify(r.name)})`;
    if ("open" in component) {
      if (auth && auth.name !== r.name) throw new Error(`${what}: an app has one Better Auth, which is registered as ${JSON.stringify(auth.name)}`);
      auth = { name: r.name, open: component.open };
      continue;
    }
    const installed = out?.components.find((c) => c.name === r.name)?.component;
    if (installed && same(installed, component)) continue;
    if (installed) {
      throw new Error(`${what}: ${JSON.stringify(r.name)} is already another component (${JSON.stringify(installed.name)}), installed by the app's ember.config.ts or registered before. Is one of them from the package's /convex entry, and the other not?`);
    }
    try {
      out = (out ?? defineApp()).use(component, { name: r.name }) as AppDefinition;
    } catch (e) {
      throw new Error(`${what}: ${(e as Error).message}. Its config is the install's in ember/ember.config.ts: have that file among the modules, or pass its default export as \`app\``, { cause: e });
    }
  }
  if (auth && out?.components.some((c) => c.name === auth.name)) throw new Error(`t.registerComponent(${JSON.stringify(auth.name)}): the app has a component of that name (ember/ember.config.ts), and Better Auth is none on Ember`);
  return { app: out, ...(auth ? { auth } : {}) };
}
