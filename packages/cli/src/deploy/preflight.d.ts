import { type DeployHistoryRow, type SchemaHistoryCheck } from "./schema-history.ts";
export type PreflightStep = {
    op: string;
    table: string;
    field?: string;
    index?: string;
    kind?: string;
    staged?: boolean;
    reason?: string;
    e2ee?: string;
};
export type PreflightResult = {
    status: "ok" | "refused";
    fromVersion: string | null;
    toVersion: string;
    changed: boolean;
    steps: PreflightStep[];
    staged: Array<{
        table: string;
        index: string;
        kind: string;
    }>;
    conversions: Array<{
        table: string;
        skipped?: string;
    }>;
} | {
    status: "unchecked";
    code: string;
    message: string;
};
/** One shard's answer (`ShardPreflight` of the runtime, plus what the Worker adds). */
export type ShardPreflight = {
    shard: string;
    schemaVersion: string | null;
    refused: {
        code: string;
        message: string;
    } | null;
    result: PreflightResult;
    runtime: string | null;
    deployedVersion: string;
};
export type PreflightOutcome = {
    shard: string;
    state: "ok" | "refused" | "unchecked";
    answer: ShardPreflight;
} | {
    shard: string;
    state: "error";
    error: string;
};
export type PreflightReport = {
    /** The deployed runtime has no preflight endpoint: nothing was checked. */
    tooOld?: {
        level: number;
    };
    outcomes: PreflightOutcome[];
    /** The schema rollback check against the registry's deploy history (absent without `history`). */
    schemaHistory?: SchemaHistoryCheck;
    /** 0 only when every shard was checked and none would refuse, and the schema is no unallowed rollback. */
    exitCode: 0 | 1;
};
export interface PreflightOptions {
    /** Deployment base URL. */
    url: string;
    adminToken: string;
    /** The schema manifest about to be deployed (`ember codegen`). */
    schema: {
        version: string;
    };
    /** Only these shards (`--shard`); default: every shard of `catalog`. `global:main` is always checked. */
    shards?: string[];
    /** The registry's shard catalog for this environment (undefined: none, e.g. a `--url` without `--env`). */
    catalog?: () => Promise<string[]>;
    /** The registry's deploy history for this environment (undefined: none, e.g. a `--url` without `--env`). */
    history?: () => Promise<DeployHistoryRow[]>;
    /** The environment's name, for the commands the schema rollback finding suggests. */
    env?: string;
    /** `--allow-schema-rollback`: a rollback is reported but does not fail the preflight. */
    allowSchemaRollback?: boolean;
    /**
     * `--allow-e2ee-migration` / `--allow-e2ee-downgrade` (docs/design/e2ee.md §7.1): the shards plan with the `.e2ee()`
     * refusals these relax, as the deploy with the same flags would migrate.
     */
    e2eeAllow?: E2eeAllowFlags;
    /** The Ember runtime version this deploy would ship (to warn when the deployed planner is another release). */
    localRuntime?: string | null;
    concurrency?: number;
    fetch?: typeof fetch;
    log?: (line: string) => void;
}
/** Admin feature the endpoint is listed under in `GET /api/_ember/capabilities`. */
export declare const PREFLIGHT_FEATURE = "preflight";
/** The deployed runtime's admin level and whether it serves the preflight endpoint (a 404 is level 1, before capabilities). */
export declare function preflightSupport(o: Pick<PreflightOptions, "url" | "adminToken" | "fetch">): Promise<{
    supported: boolean;
    level: number;
}>;
/** Lines for one shard (also used by tests). */
export declare function formatOutcome(x: PreflightOutcome): string[];
export declare function preflightDeploy(opts: PreflightOptions): Promise<PreflightReport>;
/** The deploy's `--allow-e2ee-migration` / `--allow-e2ee-downgrade` (the planner's `E2eeAllow`). */
export type E2eeAllowFlags = {
    migration?: boolean;
    downgrade?: boolean;
};
export declare const ALLOW_E2EE_MIGRATION_FLAG = "--allow-e2ee-migration";
export declare const ALLOW_E2EE_DOWNGRADE_FLAG = "--allow-e2ee-downgrade";
/** What relaxes (or resolves) a `.e2ee()` refusal of the planner (`E2EE_RELAXED_BY` of @freecorps/ember-server). */
export declare function e2eeHint(kind: string): string;
/** One `.e2ee()` refusal of one shard. */
export type E2eeRefusalLine = {
    shard: string;
    table: string;
    field?: string;
    e2ee: string;
    reason: string;
};
/** The `.e2ee()` refusals in a preflight's outcomes (every other refusal is the normal planner's). */
export declare function e2eeRefusals(outcomes: readonly PreflightOutcome[]): E2eeRefusalLine[];
/** `ember deploy` over a `.e2ee()` downgrade (required -> optional, a mode dropped from wkms) without --allow-e2ee-downgrade. */
export declare class E2eeDowngradeError extends Error {
    readonly refusals: readonly E2eeRefusalLine[];
    readonly name = "E2eeDowngradeError";
    constructor(refusals: readonly E2eeRefusalLine[], env: string);
}
/** `ember deploy` over another `.e2ee()` refusal (the payload, scope, files, blind indexes; documents in clear / encrypted). */
export declare class E2eeMigrationError extends Error {
    readonly refusals: readonly E2eeRefusalLine[];
    readonly name = "E2eeMigrationError";
    constructor(refusals: readonly E2eeRefusalLine[], env: string);
}
export type E2eeGuardReport = {
    /** Shards asked (and how many answered). */
    shards: number;
    refusals: E2eeRefusalLine[];
    /** Shards that could not be checked (the shards themselves still refuse at boot: MigrationRefused). */
    unchecked: Array<{
        shard: string;
        error: string;
    }>;
    /** The deployed runtime has no preflight endpoint. */
    tooOld?: boolean;
};
/**
 * The `.e2ee()` guard `ember deploy` runs before uploading (docs/design/e2ee.md §7.1): every shard of the catalog
 * plans the schema with the flags (`e2eeAllow`), and any `.e2ee()` refusal stops the deploy (`E2eeDowngradeError`
 * for a downgrade, `E2eeMigrationError` otherwise) with the per-shard counts. Nothing is written anywhere. A shard
 * that cannot be asked does not stop it (it would refuse the schema itself when it wakes, as before).
 */
export declare function e2eeDeployGuard(o: PreflightOptions): Promise<E2eeGuardReport>;
/** Throws the guard's error for `report` (nothing when no `.e2ee()` refusal). */
export declare function throwE2eeRefusals(report: Pick<E2eeGuardReport, "refusals">, env: string): void;
