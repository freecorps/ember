/**
 * `@freecorps/ember-auth/test`: the names of `@convex-dev/better-auth/test` (0.13.1), for `convexTest` of
 * `@freecorps/ember-testing/convex-test`:
 *
 *   import { register } from "@freecorps/ember-auth/test";
 *   const t = convexTest(schema, import.meta.glob("../ember/**\/*.ts"));
 *   const betterAuth = register(t);
 *   const user = await t.run((ctx) => ctx.runMutation(betterAuth.adapter.create, { input: { model: "user", data: { ... } } }));
 *
 * It seeds and reads the auth database of the test, whose tables are those of the `ember/auth.config.ts` among the
 * modules. The app's own functions do not call it (on Ember it is no component): they have `ctx.authCommands` and
 * `ctx.authAdmin`. It runs in Node, and needs `@freecorps/ember-runtime`. README, "Testing".
 */
import { defineSchema, type FunctionReference } from "@freecorps/ember-server";
import { openTestAuth } from "./test-auth.ts";

/** A row, as Convex's adapter answers it. (Here, since the types of this entry name none of Better Auth's, which need Node's and Bun's.) */
export type AuthDoc = { _id: string; _creationTime: number } & Record<string, unknown>;
type Handles = { onCreateHandle?: never; onUpdateHandle?: never; onDeleteHandle?: never };
type Input<T> = { input: { model: string } & T } & Handles;
type Fields = Record<string, unknown>;
export type AuthWhere = {
  /** A field of the model, or `_id`. */
  field: string;
  /** Default `eq`. */
  operator?: "eq" | "ne" | "in" | "not_in" | "lt" | "lte" | "gt" | "gte" | "contains" | "starts_with" | "ends_with";
  /** A date is a number (ms). */
  value: string | number | boolean | null | string[] | number[];
  connector?: "AND" | "OR";
  mode?: "sensitive" | "insensitive";
};
type Selector = { where?: AuthWhere[] };
type Paged = { paginationOpts: { numItems: number; cursor: string | null } };
type Many = { count: number; ids: string[]; isDone: boolean; continueCursor: string };
type Read<Args, Ret> = FunctionReference<"query", "public", Args, Ret>;
type Write<Args, Ret> = FunctionReference<"mutation", "public", Args, Ret>;

/** `components.betterAuth`, as far as a test has it. `Doc`: a row, whose fields are of the app's auth.config.ts. */
export interface BetterAuthTestApi<Doc = AuthDoc> {
  adapter: {
    create: Write<Input<{ data: Fields }> & { select?: string[]; unique?: string[] }, Doc>;
    findOne: Read<{ model: string; select?: string[] } & Selector, Doc | null>;
    findMany: Read<{ model: string; select?: string[]; limit?: number; sortBy?: { field: string; direction: "asc" | "desc" } } & Selector & Paged, { page: Doc[]; isDone: boolean; continueCursor: string }>;
    updateOne: Write<Input<{ update: Fields } & Selector>, Doc | null>;
    updateMany: Write<Input<{ update: Fields } & Selector> & Paged, Many>;
    deleteOne: Write<Input<Selector>, Doc | null>;
    deleteMany: Write<Input<Selector> & Paged, Many>;
    consumeOne: Write<Input<Selector>, Doc | null>;
    incrementOne: Write<Input<{ increment: Record<string, number>; set?: Fields } & Selector>, Doc | null>;
  };
}

/** The tables are the app's (`auth.config.ts`), so there are none here: Convex's name, for a suite that names it. */
const schema = defineSchema({ tables: {} });
/** What `t.registerComponent` finds the auth database of a test by. */
const modules: Record<string, object> = { "./auth.ts": { auth: { [Symbol.for("ember.testing.auth")]: openTestAuth } } };

/** `convexTest`'s `t`: what `register` needs of it. */
export interface ComponentTest {
  registerComponent(name: string, component: typeof schema, glob: Record<string, object>): unknown;
}

/**
 * Gives `t` an auth database, before its first call.
 *
 * @param name - The name that the suite calls it by: `components.<name>`.
 * @returns References to its functions.
 */
export function register(t: ComponentTest, name = "betterAuth"): BetterAuthTestApi {
  return t.registerComponent(name, schema, modules) as BetterAuthTestApi;
}
export default { register, schema, modules };
