import path from "node:path";
import { BaseSequencer } from "vitest/node";

// Tests resolve the @freecorps/ember-* workspace packages to their TypeScript sources through the
// "@freecorps/ember-source" export condition (see each package.json "exports"), so no build is needed to test.
// The workerd configs only add the condition: @cloudflare/vitest-plugin appends its own (workerd, worker, ...).
export const SOURCE_CONDITION = "@freecorps/ember-source";

/** Vite resolve options for Node / happy-dom test environments. */
export const sourceResolve = {
  resolve: { conditions: [SOURCE_CONDITION, "module", "browser", "development|production"] },
  ssr: { resolve: { conditions: [SOURCE_CONDITION, "module", "node", "development|production"] } },
};

/** For configs using @cloudflare/vitest-plugin. */
export const workerdSourceResolve = {
  resolve: { conditions: [SOURCE_CONDITION] },
  ssr: { resolve: { conditions: [SOURCE_CONDITION, "workerd", "worker", "module", "browser", "development|production"] } },
};

/**
 * Longest-processing-time-first shard sequencer for Vitest `--shard=i/n`.
 * Balances heavy outlier test files across CI runners instead of splitting alphabetically;
 * every shard computes the exact same deterministic partition so each file runs once.
 */
export function weightedShardSequencer(weights, defaultSeconds = 1.5) {
  return class WeightedShardSequencer extends BaseSequencer {
    async shard(files) {
      const { index, count } = this.ctx.config.shard ?? { index: 1, count: 1 };
      const weighted = files
        .map((spec) => {
          const key = path.relative(this.ctx.config.root, spec.moduleId).replaceAll("\\", "/");
          return { spec, key, seconds: weights[key] ?? defaultSeconds };
        })
        .sort((a, b) => b.seconds - a.seconds || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

      const loads = Array.from({ length: count }, () => 0);
      const picked = [];
      for (const file of weighted) {
        let lightest = 0;
        for (let i = 1; i < loads.length; i++) if (loads[i] < loads[lightest]) lightest = i;
        loads[lightest] += file.seconds;
        if (lightest === index - 1) picked.push(file.spec);
      }
      return picked;
    }
  };
}
