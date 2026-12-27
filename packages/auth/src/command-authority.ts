/**
 * The tenant checks of Auth commands and of `ctx.authAdmin`'s reads (#235, docs/design/auth-commands.md §7, §11), all on
 * the Auth shard that applies the command or answers the read, against its source's authority (`command-classes.ts`) and stored rows, never against what the command says:
 * - **`refusal`**, before anything is read: what the source may not do whatever exists (`CommandRefused`): the model and
 *   the operation, the fields, a create into another organization or a reparent;
 * - **`ownRows`** and **`owns`**, in the command's transaction, before its hooks: the command matches the source's rows
 *   only. Another tenant's row answers `NotFound` (a `deleteMany`: count 0), exactly as one that does not exist
 *   (decision 8), and never stands in the way of the source's own, so the source learns nothing of other tenants;
 * - **`checkActive`**: a session's new active organization or team passes the checks of Better Auth's `set-active`
 *   and `set-active-team`, for every source, system included;
 * - **`tenantFields`**, after the write: the app's hooks have not moved the row to another tenant;
 * - **`visible`**: the fields a source may name in `where` and gets in a result.
 *
 * At N > 1 a row of another Auth shard (the member row of a user homed elsewhere, on the organization's home) is read
 * through the router: outside the transaction, which then runs again with the answer (`shards/router.ts`). It is always
 * the owner's own row, never the membership mirror. A shard that does not answer is a `retry`.
 */
import type { getAuthTables } from "better-auth/db";
import type { Where } from "@better-auth/core/db/adapter";
import { ALL_ROWS } from "./adapter.ts";
import type { CommandAuthority } from "./command-classes.ts";
import { COPY_FIELDS } from "./shards/refs.ts";

/** A permanent result (§4.4 step 4): written to `seen`, the batch goes on. */
export class Permanent extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

type Tables = ReturnType<typeof getAuthTables>;
type Row = Record<string, unknown>;
type Command = { model: string; op: string; where: unknown[]; data: Row; /** A read's `sortBy` and `select`. */ names?: readonly string[] };
/** The transaction's adapter, as far as the checks read it. */
interface Reads {
  findOne<T>(q: { model: string; where: Where[] }): Promise<T | null>;
  findMany<T>(q: { model: string; where: Where[]; limit: number }): Promise<T[]>;
}

const ALL = ["create", "update", "delete", "deleteMany"];
/** §7.3's table: the operations of each class, by model (`user` for an organization: only with `orgMemberUsers`). */
const MAY: Readonly<Record<"org" | "user", Readonly<Record<string, readonly string[]>>>> = {
  org: {
    user: ["update"],
    session: ["update", "delete", "deleteMany"],
    organization: ["update", "delete"],
    member: ALL,
    invitation: ALL,
    team: ALL,
    teamMember: ALL,
    organizationRole: ALL,
    subscription: ["update"],
  },
  user: { user: ["update"], session: ["update", "delete", "deleteMany"] },
};
/** `ctx.authAdmin`'s reads (§11). A class reads the models it writes, but no session: those, like the models no command writes, a system source only. */
export const READ_OPS: ReadonlySet<string> = new Set(["findOne", "findMany", "count"]);
/** The field that names an organization-tier row's organization (`teamMember`: its team's). */
const ORG_FIELD: Readonly<Record<string, string>> = {
  organization: "id",
  member: "organizationId",
  invitation: "organizationId",
  team: "organizationId",
  organizationRole: "organizationId",
  subscription: "referenceId",
};
/**
 * §7.3: written by system sources only, whatever the schema's `input` says: what identifies or restricts a user
 * (the phone number and the username sign a user in, like the email), and what names a payment account.
 */
const SYSTEM_ONLY: Readonly<Record<string, readonly string[]>> = {
  user: ["email", "emailVerified", "phoneNumber", "phoneNumberVerified", "username", "role", "banned", "banReason", "banExpires", "stripeCustomerId"],
  organization: ["slug", "stripeCustomerId"],
  subscription: ["stripeCustomerId", "stripeSubscriptionId", "stripeScheduleId"],
};
/** A session's fields a source other than system may write (`input: false` in the schema: `checkActive` guards them). */
const ACTIVE = ["activeOrganizationId", "activeTeamId"];
/** What an organization sees of a session that is active in it: neither the user's address nor their device. */
const ORG_SEES_SESSION = ["id", "userId", ...ACTIVE, "createdAt", "updatedAt", "expiresAt"];

const has = (o: object, k: string) => Object.hasOwn(o, k);
const eq = (field: string, value: string): Where => ({ field, value });
const refused = (message: string) => new Permanent("CommandRefused", message);
const isSet = (x: unknown) => x !== undefined && x !== null;

/** Whether a command gives a session an active organization or team (clearing them needs no check). */
const setsActive = (c: Pick<Command, "model" | "op" | "data">): boolean => c.model === "session" && c.op === "update" && ACTIVE.some((f) => isSet(c.data[f]));

/**
 * The fields of `model` the source may name in `where` and gets in a result, or null for every public one. An
 * organization sees of its members' own rows what Better Auth shows it of a member, not the rest of their account.
 */
export function visible(a: CommandAuthority, model: string): readonly string[] | null {
  if (a.as !== "org") return null;
  return model === "user" ? COPY_FIELDS : model === "session" ? ORG_SEES_SESSION : null;
}

/**
 * §7.1, §7.3: what the source may not do whatever exists, so the answer says nothing of any row. `hidden`: the model's
 * fields no result carries, which no `where` names either, from any source. A model whose plugin is not installed has no fields: its command ends as a `ValidationError`.
 */
export function refusal(a: CommandAuthority, source: string, c: Command, tables: Tables, hidden: ReadonlySet<string>): Permanent | null {
  const fields = tables[c.model]?.fields ?? {};
  const reads = READ_OPS.has(c.op);
  const system = "global:main, or on a shard of a kind listed in ember.commands.system";
  const elsewhere = `run the action on ${system}`;
  if (a.as === "none") {
    const what = `${JSON.stringify(source)} is neither a system shard, an organization's nor a user's (ember.commands)`;
    return refused(reads ? `${what}: ${elsewhere}` : `${what}: it sends no Auth commands`);
  }
  const who = a.as === "system" ? "ctx.authAdmin" : a.as === "org" ? "an organization's shard" : "a user's shard";
  if (a.as !== "system") {
    const may = has(MAY[a.as], c.model) && (reads ? c.model !== "session" : MAY[a.as][c.model]!.includes(c.op));
    if (!may) return refused(reads ? `${who} does not read ${c.model} rows: ${elsewhere}` : `${who} does not ${c.op} ${c.model} rows by command`);
    if (a.as === "org" && !has(tables, "member")) return refused("there are no organizations: the organization plugin is not installed");
    // The one column of the organization tier that holds ids of two models: as integers, a user's and an organization's are the same.
    if (a.as === "org" && a.numericIds && c.model === "subscription") {
      return refused(`${who} ${reads ? "reads" : "writes"} no subscription rows with integer ids: their referenceId is a user's id or an organization's, and ${JSON.stringify(a.org)} may be either's: do it on ${system}`);
    }
    if (a.as === "org" && c.model === "user" && !a.memberUsers) return refused(`an organization's shard ${reads ? "reads" : "writes"} its members' user rows only with ember.commands.orgMemberUsers`);
  }
  const seen = visible(a, c.model);
  for (const f of [...(c.where as Array<{ field?: unknown }>).map((w) => String(w.field)), ...(c.names ?? [])]) {
    // A `where` on a field no result shows would tell its value, one call at a time; so would an order by it.
    // (An update answers the row or `NotFound`.) So for every source, system included.
    if (hidden.has(f) || (seen && has(fields, f) && !seen.includes(f))) {
      return refused(reads ? `${who} never answers ${c.model}.${f}: it is not in where, select or sortBy either` : `${a.as === "system" ? "a command" : who} does not look ${c.model} rows up by ${f}: no result shows it`);
    }
  }
  if (a.as === "system") return null;
  for (const f of Object.keys(c.data)) {
    if (f === "id") continue;
    if (c.model === "session") {
      if (!ACTIVE.includes(f) && has(fields, f)) return refused(`${who} writes only ${ACTIVE.join(" and ")} of a session`);
      if (a.as === "org" && isSet(c.data[f])) return refused(`an organization's shard only clears a session's ${f}`);
    } else if (SYSTEM_ONLY[c.model]?.includes(f) || (has(fields, f) && fields[f]!.input === false)) {
      return refused(`${c.model}.${f} is written by a system source only`);
    }
  }
  if (c.model === "member" && c.op === "update" && c.data.userId !== undefined) return refused("a member row keeps its user: delete it and create the other's");
  const own = ORG_FIELD[c.model];
  if (a.as === "org" && own !== undefined && own !== "id" && (c.op === "create" || c.data[own] !== undefined) && c.data[own] !== a.org) {
    return refused(`an organization's shard writes ${c.model} rows of its own organization only (${own})`);
  }
  return null;
}

/** The organization of a team, from its stored row (null: no such team). */
const teamOrg = async (db: Reads, teamId: unknown): Promise<unknown> =>
  typeof teamId === "string" && teamId !== "" ? ((await db.findOne<Row>({ model: "team", where: [eq("id", teamId)] }))?.organizationId ?? null) : null;

/** The value of a clause every matched row must meet: `field` equal to it. */
const named = (c: Command, field: string): unknown => (c.where as Where[]).find((w) => w.field === field && (w.operator ?? "eq") === "eq" && w.connector !== "OR")?.value;

/** `where` without a clause that only says "active in the organization itself": `ownRows` finds those, and the ones cleared since. */
export const askedOf = (a: CommandAuthority, c: Command, where: Where[]): Where[] =>
  a.as === "org" && c.model === "session" ? where.filter((w) => !(w.field === "activeOrganizationId" && w.value === a.org && (w.operator ?? "eq") === "eq" && w.connector !== "OR")) : where;

/**
 * An organization's sessions: those active in it, and those that were when their person's membership ended, until somebody
 * writes their active organization again (`ended`, `active-org.ts`): so it signs out whom it has just removed. One clause
 * joined by AND: an OR would join the command's own.
 */
async function orgSessions(org: string, db: Reads, asked: Where[], ended: (org: string) => string[]): Promise<Where[]> {
  const active = [eq("activeOrganizationId", org)];
  const was = ended(org);
  if (!was.length) return active;
  const ids = async (own: Where[]) => (await db.findMany<Row>({ model: "session", where: [...asked, ...own], limit: ALL_ROWS })).map((r) => String(r.id));
  // The active ones first: at N > 1 a `where` that names no shard is refused there, as ever.
  const now = await ids(active);
  return [{ field: "id", operator: "in", value: [...now, ...(await ids([{ field: "activeOrganizationId", value: null }, { field: "id", operator: "in", value: was }]))] }];
}

/**
 * §7.2: the clause that keeps a command's `where` to the source's rows (Better Auth joins it by AND with the command's
 * own, whatever their connectors), or null when it matches none of them. It is part of the search, not a check of the
 * first row found: another tenant's row that matches too would then hide the source's own, and so show itself.
 * `asked`: the command's `where` as the adapter takes it. `ended`: `endedSessions`.
 */
export async function ownRows(a: CommandAuthority, db: Reads, c: Command, asked: Where[], ended: (org: string) => string[]): Promise<Where[] | null> {
  if (a.as === "system") return [];
  if (a.as === "none") return null;
  if (a.as === "user") return [eq(c.model === "user" ? "id" : "userId", a.user)];
  if (c.model === "session") return orgSessions(a.org, db, asked, ended);
  if (c.model !== "teamMember" && c.model !== "user") return [eq(ORG_FIELD[c.model]!, a.org)];
  // No column of these two names the organization: the command names one row, which `owns` then checks, or one team.
  const team = c.model === "teamMember" ? named(c, "teamId") : undefined;
  if (team !== undefined) return (await teamOrg(db, team)) === a.org ? [] : null;
  if (c.op !== "deleteMany" && (named(c, "id") ?? (c.model === "user" ? named(c, "email") : undefined)) !== undefined) return [];
  throw new Permanent("CommandNotRoutable", `an organization's shard names ${c.model === "user" ? "a user by id or email" : c.op === "deleteMany" ? "one team, by teamId" : "a teamMember row by id or teamId"}`);
}

/** §7.2: whether the row `ownRows`'s search found is the source's, where no column of it says so. */
export async function owns(a: CommandAuthority, db: Reads, model: string, row: Row): Promise<boolean> {
  if (a.as !== "org") return true;
  if (model === "teamMember") return (await teamOrg(db, row.teamId)) === a.org;
  if (model === "user") return (await db.findOne({ model: "member", where: [eq("organizationId", a.org), eq("userId", String(row.id))] })) !== null;
  return true;
}

/** The team of a new `teamMember` row is the source's. A missing team and another organization's get the same answer. */
export async function checkTeam(a: CommandAuthority, db: Reads, c: Command): Promise<void> {
  if (a.as !== "org" || c.model !== "teamMember") return;
  if ((await teamOrg(db, c.data.teamId)) !== a.org) throw refused("teamId names no team of the organization");
}

/**
 * §7.2, `set-active`'s checks: `data` (as the adapter takes it) on the stored session `row`. Answers `data`, with the team
 * cleared when the organization changes under it: a team is active only in its own organization. (A system source that
 * only clears the organization keeps the team, as before these checks.)
 */
export async function checkActive(a: CommandAuthority, db: Reads, row: Row, data: Row): Promise<Row> {
  const failed = () => refused("the session's user is not a member of that organization or team");
  const [org, team] = [data.activeOrganizationId, data.activeTeamId];
  const nextOrg = org === undefined ? row.activeOrganizationId : org;
  const id = (x: unknown): x is string => typeof x === "string" && x !== "";
  const userId = String(row.userId);
  // Each new value must be the very id of the row it finds: numeric ids are converted on their way to SQLite, and what is
  // stored here goes into the JWT's `org` claim as it is.
  if (isSet(org) && !(id(org) && (await db.findOne<Row>({ model: "member", where: [eq("organizationId", org), eq("userId", userId)] }))?.organizationId === org)) throw failed();
  if (isSet(team)) {
    if (!id(team) || !id(nextOrg)) throw failed();
    // By the organization too: it is read on the organization's home, and another's team is not found there.
    const found = await db.findOne<Row>({ model: "team", where: [eq("organizationId", nextOrg), eq("id", team)] });
    if (found?.id !== team || found.organizationId !== nextOrg || !(await db.findOne({ model: "teamMember", where: [eq("teamId", team), eq("userId", userId)] }))) throw failed();
  }
  const leaves = org !== undefined && team === undefined && isSet(row.activeTeamId) && org !== row.activeOrganizationId && (org !== null || a.as !== "system");
  return leaves ? { ...data, activeTeamId: null } : data;
}

/**
 * The fields that say whose a row is. After the write each must hold what the checks saw (the stored value, or the
 * command's): a `before` hook may change any other field, as for a request, but not take the row to another tenant.
 */
export function tenantFields(a: CommandAuthority, c: Command): readonly string[] {
  if (c.model === "teamMember") return a.as === "system" && c.op === "create" ? [] : ["teamId", "userId"];
  // A team's members would stay behind in the old organization's shard (#605).
  if (a.as === "system" && c.model === "team" && c.op === "update") return ["organizationId"];
  if (a.as === "system") return setsActive(c) ? ["userId", ...ACTIVE] : [];
  if (c.model === "session") return ["userId", ...ACTIVE];
  if (c.model === "member") return ["organizationId", "userId"];
  return ["id", ...(c.model === "user" ? [] : [ORG_FIELD[c.model]!])];
}
