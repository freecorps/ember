/**
 * The checker (`checker.ts`) and the simplest one there is (`reference.ts`) answer the same on the five models here, at
 * small bounds. The lineage model's is `../lineage-model/reference.test.ts`.
 */
import { commandsModel, type CommandsOptions, type CommandsSeed } from "./commands.ts";
import { conflictsModel, type ConflictsSeed } from "./conflicts.ts";
import { CONFLICTS, REFERENCES, SESSIONS, TENANT } from "./jobs.ts";
import { same, seeds } from "./reference.ts";
import { referencesModel, type ReferencesSeed } from "./references.ts";
import { sessionsModel, type SessionsSeed } from "./sessions.ts";
import { tenantModel, type TenantSeed } from "./tenant.ts";

const commands = (o: CommandsOptions) => (seed: CommandsSeed) => commandsModel(o, seed);
same("model C (commands)", {
  "one shard, a call sent again, every fault": commands({ script: ["A"], batch: 1, sends: 2, crashS: 1, crashAuth: 1, lose: 1, transient: 1 }),
  "two commands in one batch": commands({ script: ["A", "A"], batch: 2, sends: 1, crashAuth: 1, transient: 1 }),
  "a hook that throws, a restore": commands({ script: ["A"], batch: 1, sends: 2, restore: true, throws: 2 }),
  "a key that moves, a restore": commands({ script: ["D"], batch: 1, sends: 2, restore: true, moves: 1, inflight: 1 }),
  "a key that moves, time": commands({ script: ["D"], batch: 1, sends: 3, moves: 1, ticks: 2, inflight: 1 }),
}, seeds<CommandsSeed>({
  seenOutsideTx: true, noRecheck: true, resultApart: true, pruneOnAnswer: true, seqDedup: true, idAtSend: true, skipTransient: true, redirectNewId: true, redirectDeleteFirst: true,
  failNoRecheck: true, hookNoRecheck: true, transientCounts: true, noRedirectCache: true, notHeldReusesCache: true, redirectNoCas: true, holderNoBid: true, notHeldRedirectsSameBid: true,
  noTerminalAfterN: true, noAgeCheck: true,
}));

same("model U (conflicts)", {
  "one command alone": (seed: ConflictsSeed) => conflictsModel({ ...CONFLICTS.alone, tries: 2 }, seed),
  "two commands for one key": (seed: ConflictsSeed) => conflictsModel({ rival: true, tries: 1, crash: 1, checks: 1 }, seed),
}, seeds<ConflictsSeed>({ pendingIsConflict: true, noGrantCheck: true, freeWithoutFence: true, failNoRecheck: true }));

same("model R (references)", {
  "the home down once": (seed: ReferencesSeed) => referencesModel({ ...REFERENCES.outage, ticks: 2, outages: 1, timeouts: 1 }, seed),
  "the member first, a restore": (seed: ReferencesSeed) => referencesModel({ ...REFERENCES.behind, ticks: 1, timeouts: 0 }, seed),
}, seeds<ReferencesSeed>({ busyStarts: true, createIgnored: true, orderIgnored: true, neverStarts: true }));

same("model E (sessions)", {
  gap: (seed: SessionsSeed) => sessionsModel(SESSIONS.gap, seed),
  resync: (seed: SessionsSeed) => sessionsModel(SESSIONS.resync, seed),
  gone: (seed: SessionsSeed) => sessionsModel(SESSIONS.gone, seed),
  doubleRestore: (seed: SessionsSeed) => sessionsModel(SESSIONS.doubleRestore, seed),
}, seeds<SessionsSeed>({ noTimer: true, noAudit: true, parks: true, refuseAtHead: true, resyncAny: true, noWait: true, switchKeepsSev: true, noEpoch: true, auditIgnoresEpoch: true }));

same("model T (tenant)", {
  rows: (seed: TenantSeed) => tenantModel(TENANT.rows, seed),
  members: (seed: TenantSeed) => tenantModel(TENANT.members, seed),
  optIn: (seed: TenantSeed) => tenantModel(TENANT.optIn, seed),
  teams: (seed: TenantSeed) => tenantModel(TENANT.teams, seed),
  hooked: (seed: TenantSeed) => tenantModel(TENANT.hooked, seed),
}, seeds<TenantSeed>({
  shardNotOrg: true, noReparentCheck: true, mirrorAuthorizes: true, claimedOrg: true, sessionAnyOrg: true, sessionAnyTeam: true, orgUserWrites: true, noFieldList: true, teamMemberNoOrg: true,
  systemSkipsSetActive: true, staleTeamCheck: true, keepsTeam: true, hookUnchecked: true,
}));
