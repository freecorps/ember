import path from "node:path";
import { fileURLToPath } from "node:url";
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
 * Test options of every config using @cloudflare/vitest-plugin. A Durable Object's timers and alarms go on after the last
 * test, and Vitest sends each console line over the channel that it closes at the end: a line written at that moment
 * fails a run whose tests all passed (`Closing rpc while "onUserConsoleLog" was pending`). Written directly, a line is
 * still in the output, without the heading that names its test. The setup file does the same for the module that each
 * alarm, fetch or RPC of an object asks Vitest for (`Closing rpc while "resolve" was pending`).
 */
export const workerdTest = {
  disableConsoleIntercept: true,
  setupFiles: [fileURLToPath(new URL("./vitest.workerd-setup.mjs", import.meta.url))],
};

/**
 * Longest-processing-time-first shard sequencer for Vitest `--shard=i/n`.
 * Balances heavy outlier test files across CI runners instead of splitting alphabetically;
 * every shard computes the exact same deterministic partition so each file runs once.
 * A shard starts with its heaviest file: with two workers, one that starts last runs alone at the end.
 */
export function weightedShardSequencer(weights, defaultSeconds = 1.5) {
  return class WeightedShardSequencer extends BaseSequencer {
    /** The files with their times, the heaviest first. */
    weighted(files) {
      return files
        .map((spec) => {
          const key = path.relative(this.ctx.config.root, spec.moduleId).replaceAll("\\", "/");
          return { spec, key, seconds: weights[key] ?? defaultSeconds };
        })
        .sort((a, b) => b.seconds - a.seconds || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    }

    /** Vitest's own order of the projects, and in each one the heaviest file first. */
    async sort(files) {
      const projects = [...new Set((await super.sort(files)).map((spec) => spec.project))];
      const heaviest = this.weighted(files).map((file) => file.spec);
      return projects.flatMap((project) => heaviest.filter((spec) => spec.project === project));
    }

    async shard(files) {
      const { index, count } = this.ctx.config.shard ?? { index: 1, count: 1 };
      const weighted = this.weighted(files);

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
