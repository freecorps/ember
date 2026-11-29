export declare const ALLOW_SCHEMA_ROLLBACK_FLAG = "--allow-schema-rollback";
/** One row of the registry's `deployments` table for this environment, oldest first. */
export interface DeployHistoryRow {
    id: number;
    at: number;
    schemaVersion: string | null;
    versionId: string | null;
    message: string | null;
}
/** A deploy as the finding names it. */
export interface DeployRef {
    at: number;
    versionId: string | null;
    message: string | null;
}
export interface SchemaRollback {
    /** The schema being deployed (one this environment ran before `current`). */
    target: string;
    /** The environment's current schema (its latest deploy). */
    current: string;
    /** The deploy that moved the environment onto `current` (the first of the latest run of deploys with it). */
    introducedBy: DeployRef;
    /** The last deploy that ran `target`. */
    lastRanTarget: DeployRef;
    /** The live deployment splits traffic between versions (a gradual deploy): only some shards may have migrated. */
    split?: boolean;
}
export type SchemaHistoryCheck = 
/** `same`: redeploy of the current schema; `new`: never deployed here; `forward`: deployed here, but after the
 *  current one was introduced; `no-history`: no deploy recorded; `first-deploy`: the Worker does not exist (no shards). */
{
    status: "ok";
    reason: "same" | "new" | "forward" | "no-history" | "first-deploy";
} | {
    status: "rollback";
    allowed: boolean;
    rollback: SchemaRollback;
}
/** The history could not be read: the deploy goes ahead (see `schemaHistoryWarning`). */
 | {
    status: "unchecked";
    reason: string;
};
/** Classifies `target` against this environment's deploy history (pure). */
export declare function classifySchema(rows: readonly DeployHistoryRow[], target: string, allowed?: boolean): SchemaHistoryCheck;
/**
 * The explanation printed (and thrown) for a schema rollback. `env` names the environment in the commands it suggests.
 */
export declare function schemaRollbackLines(r: SchemaRollback, o: {
    env: string;
    allowed: boolean;
    dryRun?: boolean;
}): string[];
/** Why an unchecked history does not stop the deploy (printed as a warning). */
export declare function schemaHistoryWarning(reason: string): string;
/** Thrown by `ember deploy` for a schema rollback without --allow-schema-rollback, before anything is uploaded. */
export declare class SchemaRollbackError extends Error {
    name: string;
    readonly check: Extract<SchemaHistoryCheck, {
        status: "rollback";
    }>;
    constructor(check: Extract<SchemaHistoryCheck, {
        status: "rollback";
    }>, env: string);
}
/** Reads the history and classifies `target`; a failed read is `unchecked`, never an exception. */
export declare function checkSchemaHistory(history: () => Promise<DeployHistoryRow[]>, target: string, o?: {
    allowed?: boolean;
    split?: boolean;
}): Promise<SchemaHistoryCheck>;
