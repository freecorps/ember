// The two modules `ember migrate convex` generates for an app that used `@convex-dev/better-auth` (better-auth.ts,
// docs/migrate-from-convex.md "Better Auth"). `authCompat.ts` has only the parts the converted code imports: functions
// that answer what the Convex component answered, from what Ember has (rows whose `_id` is the Better Auth id;
// `undefined`, or an "Unauthenticated" error, when nobody is signed in). `notConverted.ts` holds the place of a value
// that has no target, so that the module using it still loads.

export type CompatPart = "getAuthUser" | "safeGetAuthUser" | "getAnyUserById" | "authCopyFindOne" | "authCopyFindPage" | "authFindOne" | "authFindPage" | "authTrigger" | "AuthTriggers" | "AuthDoc" | "AuthUser";
type Part = CompatPart | "AuthRow" | "AuthWhere" | "authRow" | "authCopy" | "assertAdminAnswers";

interface Block {
  needs?: Part[];
  /** Type imports: `_generated/server` (`S`) and `_generated/dataModel` (`D`). */
  S?: string[];
  D?: string[];
  errors?: true;
  /** Imports `EmberError`. */
  ember?: true;
  text: string;
}

const SYNC = "ctx: QueryCtx | MutationCtx";
/** `f(ctx, ...)`: a value in queries and mutations, a Promise in actions; the body tells them by `runAction`. */
const either = (doc: string, name: string, extra: string, result: string, sync: string, action: string): string =>
  `/** ${doc} */
export function ${name}(${SYNC}${extra}): ${result};
export function ${name}(ctx: ActionCtx${extra}): Promise<${result}>;
export function ${name}(${SYNC} | ActionCtx${extra}): ${result} | Promise<${result}>;
export function ${name}(${SYNC} | ActionCtx${extra}): ${result} | Promise<${result}> {
  if ("runAction" in ctx) return ${action};
${sync}
}`;

const PARTS: Record<Exclude<Part, "AuthUser" | "safeGetAuthUser" | "getAnyUserById">, Block> = {
  AuthRow: {
    text: `/** A Better Auth row as the Convex component returned it: \`_id\` is its Better Auth id. */
export type AuthRow<D extends { id: string | number }> = Omit<D, "_id" | "_creationTime"> & { _id: D["id"] };`,
  },
  AuthDoc: {
    needs: ["AuthRow"],
    D: ["AuthDocuments", "AuthTableNames"],
    text: `/** A row of a Better Auth model (\`AuthDoc<"member">\`): its public fields, dates in ms. */
export type AuthDoc<M extends string> = AuthRow<AuthDocuments[Extract<AuthTableNames, \`auth:\${M}\`>]>;`,
  },
  AuthWhere: {
    S: ["ActionCtx"],
    text: `type AuthWhere = Parameters<ActionCtx["authAdmin"]["user"]["findOne"]>[0];`,
  },
  authRow: {
    needs: ["AuthRow"],
    text: `/** Gives a row its Better Auth id as \`_id\` (a copied row's own \`_id\` is local to the shard). */
function authRow<D extends { id: string | number }>(row: D): AuthRow<D>;
function authRow<D extends { id: string | number }>(row: D | null): AuthRow<D> | null;
function authRow<D extends { id: string | number }>(row: D | null): AuthRow<D> | null {
  if (!row) return null;
  const { _creationTime: _, ...rest } = row as D & { _creationTime?: number };
  return { ...rest, _id: row.id } as unknown as AuthRow<D>;
}`,
  },
  authCopy: {
    S: ["DataModel", "MutationCtx", "QueryCtx"],
    D: ["AuthDocuments"],
    ember: true,
    text: `type AuthValue = string | number | boolean | null | undefined;
/** The models an organization's shard has a copy of, with the fields to read each by. */
type AuthCopies = { [T in keyof DataModel & keyof AuthDocuments as T extends \`auth:\${infer M}\` ? M : never]: { [F in keyof AuthDocuments[T] | "id"]?: AuthValue } };
type Copied = { id: string | number };
interface CopyRange {
  eq(field: string, value: unknown): CopyRange;
}
/** \`ctx.db\`, for a table named at run time. */
interface CopyQuery {
  withIndex(index: string, range: (q: CopyRange) => CopyRange): CopyQuery;
  filter(test: (q: { eq(a: unknown, b: unknown): unknown; field(name: string): unknown }) => unknown): CopyQuery;
  first(): Copied | null;
  paginate(options: { numItems: number; cursor: string | null }): { page: Copied[]; isDone: boolean; continueCursor: string };
}
interface CopyReader {
  query(table: string): CopyQuery;
  replicaStatus(table: string): { state: string };
}

/** The rows of this shard's copy that match: \`by\` is the fields of an index, \`rest\` is compared row by row. */
function authCopy(ctx: QueryCtx | MutationCtx, model: string, by: Record<string, AuthValue>, rest: Record<string, AuthValue>): CopyQuery {
  for (const [field, value] of Object.entries({ ...by, ...rest })) if (value === undefined) throw new TypeError(\`auth:\${model}: the value of "\${field}" is undefined\`);
  const db = ctx.db as unknown as CopyReader;
  const fields = Object.keys(by);
  // The component's \`null\` matched a missing field too, which is how the copy has an empty one.
  let rows = db.query(\`auth:\${model}\`).withIndex("id" in by ? "by_source_id" : \`by_\${fields.join("_")}\`, (q) => fields.reduce((range, field) => range.eq(field, by[field] ?? undefined), q));
  for (const [field, value] of Object.entries(rest)) rows = rows.filter((q) => q.eq(q.field(field), value ?? undefined));
  return rows;
}

/**
 * Convex's component answered for every organization; this copy, for the one of its shard. So "no such row" is an answer
 * only when this shard would have it: with a copy that is not complete (\`global:main\` has none), for another
 * organization, or for an id that is not here, this throws instead. A check like "not banned" must not pass by default.
 */
function assertCopyAnswers(ctx: QueryCtx | MutationCtx, model: string, where: Record<string, AuthValue>): void {
  const db = ctx.db as unknown as CopyReader;
  if (db.replicaStatus(\`auth:\${model}\`).state !== "ready") {
    ctx.auth.user(); // for a signed-in caller, its error names the shard
    throw new EmberError("Unavailable", \`auth:\${model}: this shard has no complete copy of Better Auth's tables (only an organization's shard gets one): run the function there\`);
  }
  const has = (table: string, id: AuthValue) => db.query(table).withIndex("by_source_id", (q) => q.eq("id", id ?? undefined)).first() !== null;
  const organization = model === "organization" ? where.id : where.organizationId;
  const here =
    organization !== undefined
      ? db.query("auth:organization").first()?.id === organization
      : model === "teamMember" && where.teamId !== undefined
        ? has("auth:team", where.teamId)
        : has(\`auth:\${model}\`, where.id);
  if (!here) throw new EmberError("WrongShard", \`auth:\${model}: this shard has only the rows of its own organization, and what was asked for is not one of them: run the function in that organization's shard, or read it in an action (ctx.authAdmin)\`);
}`,
  },
  authCopyFindOne: {
    needs: ["AuthDoc", "authCopy", "authRow"],
    text: `/** One row of the shard's copy of a Better Auth table; null only when this shard would have it. */
export function authCopyFindOne<M extends keyof AuthCopies & string>(ctx: QueryCtx | MutationCtx, model: M, by: AuthCopies[M], rest: AuthCopies[M] = {}): AuthDoc<M> | null {
  const row = authCopy(ctx, model, by, rest).first();
  if (!row) assertCopyAnswers(ctx, model, { ...by, ...rest });
  return authRow(row) as unknown as AuthDoc<M> | null;
}`,
  },
  authCopyFindPage: {
    needs: ["AuthDoc", "authCopy", "authRow"],
    text: `/** A page of the shard's copy of a Better Auth table. */
export function authCopyFindPage<M extends keyof AuthCopies & string>(
  ctx: QueryCtx | MutationCtx,
  model: M,
  by: AuthCopies[M],
  rest: AuthCopies[M],
  options: { numItems: number; cursor: string | null },
): { page: AuthDoc<M>[]; isDone: boolean; continueCursor: string } {
  assertCopyAnswers(ctx, model, { ...by, ...rest });
  const result = authCopy(ctx, model, by, rest).paginate(options);
  return { ...result, page: result.page.map((row) => authRow(row)) as unknown as AuthDoc<M>[] };
}`,
  },
  assertAdminAnswers: {
    needs: ["AuthWhere"],
    S: ["ActionCtx"],
    ember: true,
    text: `/**
 * Outside \`global:main\`, \`ctx.authAdmin\` looks among the rows of the shard's own organization (or user) only, and
 * shows part of a user's: a row of another one looks like no row. So there this throws unless \`where\` names the
 * shard's own.
 */
function assertAdminAnswers(ctx: ActionCtx, model: string, where: AuthWhere): void {
  if (ctx.shard === "global:main") return;
  const [kind, field] = model === "user" ? ["user", "id"] : ["org", model === "organization" ? "id" : "organizationId"];
  // Named by a plain equality that every row must meet: no other operator, and no OR in the list.
  const equal = (w: AuthWhere[number]) => w.field === field && (w.operator ?? "eq") === "eq" && ctx.shard === \`\${kind}:\${String(w.value)}\`;
  if (where.some(equal) && where.every((w) => w.connector !== "OR")) return;
  throw new EmberError("WrongShard", \`auth:\${model}: an action in \${ctx.shard} sees only that shard's own Better Auth rows, and what was asked for is not known to be one of them: run the action on global:main\`);
}`,
  },
  authFindOne: {
    needs: ["AuthDoc", "AuthWhere", "assertAdminAnswers"],
    S: ["ActionCtx"],
    text: `/** One Better Auth row, read by an action (\`ctx.authAdmin\`): never a token, a password or another secret field; null only when no organization has it. */
export async function authFindOne<M extends keyof ActionCtx["authAdmin"]>(ctx: ActionCtx, model: M, where: AuthWhere): Promise<AuthDoc<M> | null> {
  if (model === "user") assertAdminAnswers(ctx, model, where);
  const row = await ctx.authAdmin[model].findOne(where);
  if (!row) assertAdminAnswers(ctx, model, where);
  return row && ({ ...row, _id: row.id } as unknown as AuthDoc<M>);
}`,
  },
  authFindPage: {
    needs: ["AuthDoc", "AuthWhere", "assertAdminAnswers"],
    S: ["ActionCtx"],
    text: `/** The first \`numItems\` (at most 999) Better Auth rows that match, read by an action, oldest first. */
export async function authFindPage<M extends "user" | "session" | "organization" | "member" | "invitation" | "team">(ctx: ActionCtx, model: M, where: AuthWhere, numItems: number): Promise<{ page: AuthDoc<M>[]; isDone: boolean }> {
  if (!Number.isInteger(numItems) || numItems < 1 || numItems > 999) throw new RangeError(\`authFindPage: numItems is \${numItems}, and ctx.authAdmin reads 1 to 999 rows here: page with its own \\\`offset\\\`\`);
  assertAdminAnswers(ctx, model, where);
  const rows = await ctx.authAdmin[model].findMany(where, { limit: numItems + 1, sortBy: { field: "createdAt" } });
  return { page: rows.slice(0, numItems).map((row) => ({ ...row, _id: row.id }) as unknown as AuthDoc<M>), isDone: rows.length <= numItems };
}`,
  },
  getAuthUser: {
    needs: ["safeGetAuthUser"],
    S: ["ActionCtx", "MutationCtx", "QueryCtx"],
    errors: true,
    text: either(
      "The signed-in user; throws `Unauthenticated` when nobody is.",
      "getAuthUser",
      "",
      "AuthUser",
      "  return signedIn(safeGetAuthUser(ctx));",
      "safeGetAuthUser(ctx).then(signedIn)",
    ).concat(`
function signedIn(user: AuthUser | undefined): AuthUser {
  if (!user) throw errors.Unauthenticated("Unauthenticated");
  return user;
}`),
  },
  AuthTriggers: {
    needs: ["AuthRow"],
    S: ["TriggerCtx"],
    D: ["AuthDocuments"],
    text: `/** The handlers of one model, as \`createClient({ triggers })\` took them (synchronous in Ember). */
export type AuthTriggerHandlers<D> = {
  onCreate?: (ctx: TriggerCtx, doc: D) => void;
  onUpdate?: (ctx: TriggerCtx, newDoc: D, oldDoc: D) => void;
  onDelete?: (ctx: TriggerCtx, doc: D) => void;
};
export type AuthTriggers = { [T in keyof AuthDocuments as T extends \`auth:\${infer M}\` ? M : never]?: AuthTriggerHandlers<AuthRow<AuthDocuments[T]>> };`,
  },
  authTrigger: {
    needs: ["AuthTriggers", "authRow"],
    S: ["Change", "DataModel", "TriggerCtx"],
    D: ["AuthDocuments"],
    text: `/** The handlers of a copied model as a trigger of its table, for ember/triggers.ts: \`"auth:member": authTrigger<"auth:member">(authTriggers.member)\`. */
export function authTrigger<T extends keyof DataModel & keyof AuthDocuments>(handlers: AuthTriggerHandlers<AuthRow<AuthDocuments[T]>> | undefined): (ctx: TriggerCtx, change: Change<T>) => void {
  const row = (doc: unknown) => authRow(doc as { id: string }) as unknown as AuthRow<AuthDocuments[T]>;
  return (ctx, change) => {
    if (change.operation === "insert") handlers?.onCreate?.(ctx, row(change.newDoc));
    else if (change.operation === "update") handlers?.onUpdate?.(ctx, row(change.newDoc), row(change.oldDoc));
    else handlers?.onDelete?.(ctx, row(change.oldDoc));
  };
}`,
  },
};

/** What depends on whether the shards have a copy of Better Auth's users (an app with organizations). */
function userParts(copies: boolean): Record<"AuthUser" | "safeGetAuthUser" | "getAnyUserById", Block> {
  const S = ["ActionCtx", "MutationCtx", "QueryCtx"];
  const inAction = `(async () => {
    const identity = await ctx.auth.getUserIdentity();
    const user = identity && (await authFindOne(ctx, "user", [{ field: "id", value: identity.subject }]));
    return user ? (user as unknown as AuthUser) : undefined;
  })()`;
  return {
    AuthUser: copies
      ? { needs: ["AuthDoc"], text: `/** The signed-in user, as Better Auth has it. */\nexport type AuthUser = AuthDoc<"user">;` }
      : {
          text: `/**
 * The signed-in user, from the claims of the caller's token (this app copies no Better Auth table into its shards). For
 * another field: return it from \`ember.claims\` in ember/auth.config.ts, then add it here and in \`safeGetAuthUser\`.
 */
export type AuthUser = { _id: string; id: string; email: string; name: string; emailVerified: boolean };
/** A field the claims do not have throws when it is read: \`if (user.banned)\` must not pass because nothing says it. */
const claimsOnly = (user: AuthUser): AuthUser =>
  new Proxy(user, {
    get: (target, key) => {
      if (typeof key === "string" && !(key in target) && key !== "then" && key !== "toJSON") throw new Error(\`the signed-in user has no "\${key}" in the token's claims: return it from ember.claims in ember/auth.config.ts, then add it to authCompat.ts\`);
      return Reflect.get(target, key) as unknown;
    },
  });`,
        },
    safeGetAuthUser: {
      needs: ["AuthUser", "authFindOne"],
      S,
      text: copies
        ? either("The signed-in user, or undefined. In queries and mutations: the shard's copy (`ctx.auth.user()`), so in an organization's shard only.", "safeGetAuthUser", "", "AuthUser | undefined", `  const user = ctx.auth.user();\n  return user ? { ...user, _id: user.id } : undefined;`, inAction)
        : either("The signed-in user, or undefined.", "safeGetAuthUser", "", "AuthUser | undefined", `  const identity = ctx.auth.getUserIdentity();\n  if (!identity) return undefined;\n  const { email, name, emailVerified } = identity.claims ?? {};\n  return claimsOnly({ _id: identity.subject, id: identity.subject, email, name, emailVerified } as AuthUser);`, inAction),
    },
    getAnyUserById: copies
      ? {
          needs: ["AuthDoc", "authCopyFindOne", "authFindOne"],
          S,
          text: either(
            "A user by Better Auth id. In queries and mutations: of the shard's organization only (another id is an error, not null).",
            "getAnyUserById",
            ", id: string",
            'AuthDoc<"user"> | null',
            '  return authCopyFindOne(ctx, "user", { id });',
            'authFindOne(ctx, "user", [{ field: "id", value: id }])',
          ),
        }
      : {
          needs: ["AuthDoc", "authFindOne"],
          S,
          text: `/** A user by Better Auth id, in an action (this app copies no Better Auth table into its shards: a query or a mutation throws). */
export function getAnyUserById(ctx: QueryCtx | MutationCtx, id: string): never;
export function getAnyUserById(ctx: ActionCtx, id: string): Promise<AuthDoc<"user"> | null>;
export function getAnyUserById(ctx: QueryCtx | MutationCtx | ActionCtx, id: string): Promise<AuthDoc<"user"> | null> {
  if (!("runAction" in ctx)) throw new Error("getAnyUserById: a query or a mutation has no copy of Better Auth's users to read in this app (see the migration report)");
  return authFindOne(ctx, "user", [{ field: "id", value: id }]);
}`,
        },
  };
}

const ORDER: Part[] = ["AuthRow", "AuthDoc", "AuthUser", "AuthWhere", "authRow", "authCopy", "authCopyFindOne", "authCopyFindPage", "safeGetAuthUser", "getAuthUser", "assertAdminAnswers", "authFindOne", "authFindPage", "getAnyUserById", "AuthTriggers", "authTrigger"];

/** `authCompat.ts` with `parts` and what they need. `copies`: the organization shards have `auth:*` tables. */
export function compatFile(parts: Iterable<CompatPart>, copies: boolean, errorsModule: string): string {
  const all: Record<Part, Block> = { ...PARTS, ...userParts(copies) };
  const use = new Set<Part>();
  const take = (p: Part): void => {
    if (use.has(p)) return;
    use.add(p);
    all[p].needs?.forEach(take);
  };
  for (const p of parts) take(p);
  const blocks = ORDER.filter((p) => use.has(p)).map((p) => all[p]);
  const text = blocks.map((b) => b.text).join("\n\n");
  const names = (k: "S" | "D") => [...new Set(blocks.flatMap((b) => b[k] ?? []))].sort();
  const head = [
    "// What the @convex-dev/better-auth component answered, over Ember's Better Auth. Generated by `ember migrate convex`",
    '// (docs/migrate-from-convex.md "Better Auth"); yours to edit from here on.',
  ];
  if (blocks.some((b) => b.ember)) head.push('import { EmberError } from "@freecorps/ember-server";');
  if (names("D").length) head.push(`import type { ${names("D").join(", ")} } from "./_generated/dataModel";`);
  if (names("S").length) head.push(`import type { ${names("S").join(", ")} } from "./_generated/server";`);
  if (blocks.some((b) => b.errors)) head.push(`import { errors } from "./${errorsModule}";`);
  return `${head.join("\n")}\n\n${text}\n`;
}

export const NOT_CONVERTED_FILE = `// Placeholders of \`ember migrate convex\` for values that have no automatic target in Ember: the module that uses one
// still loads, and using it throws. The migration report says what replaces each. Delete this file with the last of them.

/** Where a function used \`name\`: throws, so nothing after it runs on a value that is not there. */
export function throwNotConverted(name: string): never {
  throw new Error(\`\${name} was not converted by \\\`ember migrate convex\\\`: see the migration report\`);
}

/** Stands for \`name\` in a module: \`never\`, so tsc points at every use; a call or a read of a property throws. */
export function notConverted(name: string): never {
  const fail = (): never => throwNotConverted(name);
  // What a module loader looks at in an export (symbols, \`then\`) reads as undefined.
  const get = (_: unknown, key: string | symbol) => (typeof key === "symbol" || key === "then" ? undefined : fail());
  return new Proxy(function () {}, { get, apply: fail, construct: fail, has: fail, ownKeys: fail, set: fail, deleteProperty: fail, defineProperty: fail, getOwnPropertyDescriptor: fail }) as never;
}
`;
