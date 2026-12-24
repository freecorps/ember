/**
 * One `member` row per person and organization (#611), held by the write itself. Better Auth (1.7.28) looks for a member
 * and then writes one, in two steps: two writers at once (an accept and an `addMember`, two `addMember` calls whose hook
 * waits, an SSO sign-in's provisioning) each find none. Every `member` row of an organization is on its own Auth shard
 * (all of them on the one Auth DO at N = 1), so a trigger there sees every writer, whichever shard the write came from.
 *
 * Not a unique index: a database that holds two rows for somebody already could not build it. The triggers look only at
 * a write that makes such a row, so the rows there are keep their other updates and their deletes.
 */
import { tryGetCurrentAuthEndpointContext } from "@better-auth/core/context";
import type { DBAdapter } from "@better-auth/core/db/adapter";
import type { BetterAuthOptions } from "better-auth";
import { APIError } from "better-auth/api";
import { tableSpecs } from "./ddl.ts";

/** Better Auth's refusal of somebody who is a member, from its own endpoints (`ORGANIZATION_ERROR_CODES`). */
export const ALREADY_A_MEMBER = { code: "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION", message: "User is already a member of this organization" };

const GUARD = "_ember_one_member";
const TRIGGERS = ["ins", "upd"] as const;
const q = (ident: string) => `"${ident.replaceAll('"', '""')}"`;

/** The triggers, for the boot (drop and create in one transaction, like `ssoGuardDDL`); only the drops with no organization plugin. */
export function oneMemberDDL(options: BetterAuthOptions): string[] {
  const member = tableSpecs(options).find((t) => t.key === "member");
  const column = (field: string) => member?.columns.find((c) => c.field === field)?.name;
  const [org, user] = [column("organizationId"), column("userId")];
  const drops = TRIGGERS.map((w) => `DROP TRIGGER IF EXISTS "${GUARD}_${w}"`);
  if (!member || !org || !user) return drops;
  const [t, o, u] = [q(member.name), q(org), q(user)];
  // `+`: never by the organization's index, which holds all of its members; a person is in few organizations.
  const refuse = `SELECT RAISE(ABORT, '${ALREADY_A_MEMBER.code}') WHERE EXISTS (SELECT 1 FROM ${t} WHERE ${u} = NEW.${u} AND +${o} = NEW.${o});`;
  const body: Record<(typeof TRIGGERS)[number], string> = {
    ins: `BEFORE INSERT ON ${t} BEGIN ${refuse} END`,
    // The row itself still holds its old pair here, so whatever has the new one is another row.
    upd: `BEFORE UPDATE OF ${o}, ${u} ON ${t} WHEN NEW.${o} IS NOT OLD.${o} OR NEW.${u} IS NOT OLD.${u} BEGIN ${refuse} END`,
  };
  return TRIGGERS.flatMap((w, i) => [drops[i]!, `CREATE TRIGGER "${GUARD}_${w}" ${body[w]}`]);
}

/** The triggers' error as Better Auth's own 400; any other error is not touched. */
export function memberRefusal(e: unknown): void {
  if (e instanceof Error && !(e instanceof APIError) && e.message.includes(ALREADY_A_MEMBER.code)) throw APIError.from("BAD_REQUEST", ALREADY_A_MEMBER);
}

/** Whether `e` is that 400, from this Auth shard or another one. */
export const isAlreadyAMember = (e: unknown): boolean => e instanceof APIError && (e.body as { code?: unknown } | undefined)?.code === ALREADY_A_MEMBER.code;

/**
 * The endpoints that sign somebody in and then make them a member (`@better-auth/sso` 1.7.28, `assignOrganization`): the
 * SSO callbacks and, for a verified domain, the social ones. The session exists by then, and a throw would fail the
 * sign-in.
 */
const SIGNS_IN = /^\/(?:sso\/callback|sso\/saml2\/sp\/acs|callback)(?:\/|$)/;

type Create = DBAdapter<BetterAuthOptions>["create"];

/**
 * `create` of the adapter Better Auth gets. In a sign-in, a member created meanwhile by somebody else is the answer: the
 * plugin looked for one just before, and would have gone on had it been there.
 */
export function signInAsMember(adapter: DBAdapter<BetterAuthOptions>, create: Create): Create {
  return async function (this: unknown, args: Parameters<Create>[0]) {
    try {
      return await create.call(adapter, args);
    } catch (e) {
      if (args.model !== "member" || !isAlreadyAMember(e) || !SIGNS_IN.test(tryGetCurrentAuthEndpointContext()?.path ?? "")) throw e;
      const { organizationId, userId } = args.data as Record<string, string>;
      const there = await adapter.findOne({ model: "member", where: [{ field: "organizationId", value: organizationId! }, { field: "userId", value: userId! }] });
      if (!there) throw e;
      return there;
    }
  } as Create;
}
