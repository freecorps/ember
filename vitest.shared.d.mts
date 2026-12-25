import type { TestSequencerConstructor } from "vitest/node";

export declare const SOURCE_CONDITION: "@freecorps/ember-source";
type Conditions = { resolve: { conditions: string[] }; ssr: { resolve: { conditions: string[] } } };
export declare const sourceResolve: Conditions;
export declare const workerdSourceResolve: Conditions;
export declare const workerdTest: { disableConsoleIntercept: true; setupFiles: string[] };
export declare function weightedShardSequencer(weights: Record<string, number>, defaultSeconds?: number): TestSequencerConstructor;
