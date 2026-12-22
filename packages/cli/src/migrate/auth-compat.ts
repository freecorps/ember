// The two modules `ember migrate convex` generates for an app that used `@convex-dev/better-auth` (better-auth.ts,
// docs/migrate-from-convex.md "Better Auth"). `authCompat.ts` has only the parts the converted code imports: functions
// that answer what the Convex component answered, from what Ember has (rows whose `_id` is the Better Auth id;
// `undefined`, or an "Unauthenticated" error, when nobody is signed in). `notConverted.ts` holds the place of a value
// that has no target, so that the module using it still loads.

export type CompatPart = "getAuthUser" | "safeGetAuthUser" | "getAnyUserById" | "authRow" | "authPage" | "authFindOne" | "authFindPage" | "authTrigger" | "AuthTriggers" | "AuthDoc" | "AuthUser";
type Part = CompatPart | "AuthRow" | "AuthWhere";

interface Block {
  needs?: Part[];
  /** Type imports: `_generated/server` (`S`) and `_generated/dataModel` (`D`). */
  S?: string[];
  D?: string[];
  errors?: true;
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
export function authRow<D extends { id: string | number }>(row: D): AuthRow<D>;
export function authRow<D extends { id: string | number }>(row: D | null): AuthRow<D> | null;
export function authRow<D extends { id: string | number }>(row: D | null): AuthRow<D> | null {
  if (!row) return null;
  const { _creationTime: _, ...rest } = row as D & { _creationTime?: number };
  return { ...rest, _id: row.id } as unknown as AuthRow<D>;
}`,
  },
  authPage: {
    needs: ["authRow"],
    text: `/** \`authRow\` over a page of rows. */
export function authPage<D extends { id: string | number }, P>(result: P & { page: D[] }): Omit<P, "page"> & { page: AuthRow<D>[] } {
  return { ...result, page: result.page.map((row) => authRow(row)) };
}`,
  },
  authFindOne: {
    needs: ["AuthDoc", "AuthWhere"],
    S: ["ActionCtx"],
    text: `/** One Better Auth row, read by an action (\`ctx.authAdmin\`): never a token, a password or another secret field. */
export async function authFindOne<M extends keyof ActionCtx["authAdmin"]>(ctx: ActionCtx, model: M, where: AuthWhere): Promise<AuthDoc<M> | null> {
  const row = await ctx.authAdmin[model].findOne(where);
  return row && ({ ...row, _id: row.id } as unknown as AuthDoc<M>);
}`,
  },
  authFindPage: {
    needs: ["AuthDoc", "AuthWhere"],
    S: ["ActionCtx"],
    text: `/** The first \`numItems\` (at most 999) Better Auth rows that match, read by an action, oldest first. */
export async function authFindPage<M extends keyof ActionCtx["authAdmin"]>(ctx: ActionCtx, model: M, where: AuthWhere, numItems: number): Promise<{ page: AuthDoc<M>[]; isDone: boolean }> {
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
    const user = identity && (await ctx.authAdmin.user.findOne([{ field: "id", value: identity.subject }]));
    return user ? ({ ...user, _id: user.id } as unknown as AuthUser) : undefined;
  })()`;
  return {
    AuthUser: copies
      ? { needs: ["AuthDoc"], text: `/** The signed-in user, as Better Auth has it. */\nexport type AuthUser = AuthDoc<"user">;` }
      : {
          text: `/**
 * The signed-in user, from the claims of the caller's token (this app copies no Better Auth table into its shards). For
 * another field: return it from \`ember.claims\` in ember/auth.config.ts, then add it here and in \`safeGetAuthUser\`.
 */
export type AuthUser = { _id: string; id: string; email: string; name: string; emailVerified: boolean };`,
        },
    safeGetAuthUser: {
      needs: ["AuthUser"],
      S,
      text: copies
        ? either("The signed-in user, or undefined. In queries and mutations: the shard's copy (`ctx.auth.user()`), so in an organization's shard only.", "safeGetAuthUser", "", "AuthUser | undefined", `  const user = ctx.auth.user();\n  return user ? { ...user, _id: user.id } : undefined;`, inAction)
        : either("The signed-in user, or undefined.", "safeGetAuthUser", "", "AuthUser | undefined", `  const identity = ctx.auth.getUserIdentity();\n  if (!identity) return undefined;\n  const { email, name, emailVerified } = identity.claims ?? {};\n  return { _id: identity.subject, id: identity.subject, email, name, emailVerified } as AuthUser;`, inAction),
    },
    getAnyUserById: copies
      ? {
          needs: ["AuthDoc", "authFindOne"],
          S,
          text: either(
            "A user by Better Auth id. In queries and mutations: of the shard's organization only.",
            "getAnyUserById",
            ", id: string",
            'AuthDoc<"user"> | null',
            `  const user = ctx.db.query("auth:user").withIndex("by_source_id", (q) => q.eq("id", id)).first();\n  return user && { ...user, _id: user.id };`,
            'authFindOne(ctx, "user", [{ field: "id", value: id }])',
          ),
        }
      : {
          needs: ["authFindOne"],
          text: `/** A user by Better Auth id, in an action (this app copies no Better Auth table into its shards). */\nexport const getAnyUserById = (ctx: ActionCtx, id: string) => authFindOne(ctx, "user", [{ field: "id", value: id }]);`,
        },
  };
}

const ORDER: Part[] = ["AuthRow", "AuthDoc", "AuthUser", "AuthWhere", "authRow", "authPage", "safeGetAuthUser", "getAuthUser", "authFindOne", "authFindPage", "getAnyUserById", "AuthTriggers", "authTrigger"];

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
  if (names("D").length) head.push(`import type { ${names("D").join(", ")} } from "./_generated/dataModel";`);
  if (names("S").length) head.push(`import type { ${names("S").join(", ")} } from "./_generated/server";`);
  if (blocks.some((b) => b.errors)) head.push(`import { errors } from "./${errorsModule}";`);
  return `${head.join("\n")}\n\n${text}\n`;
}

export const NOT_CONVERTED_FILE = `// Placeholders of \`ember migrate convex\` for values that have no automatic target in Ember: the module that uses one
// still loads, and using it throws. The migration report says what replaces each. Delete this file with the last of them.

/** Stands for \`name\`: \`never\`, so tsc points at every use; a call or a property read throws. */
export function notConverted(name: string): never {
  const fail = (): never => {
    throw new Error(\`\${name} was not converted by \\\`ember migrate convex\\\`: see the migration report\`);
  };
  // What a module loader looks at in an export (symbols, \`then\`) reads as undefined.
  const get = (_: unknown, key: string | symbol) => (typeof key === "symbol" || key === "then" ? undefined : fail());
  return new Proxy(() => {}, { get, apply: fail, construct: fail }) as never;
}
`;
