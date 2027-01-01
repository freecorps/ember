// The code under test as one file for an isolate of each kind, from the sources, with a planted fault if one is asked for.
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "esbuild";

/** A change of one source file. `was` must be there exactly once: a fault that no longer fits the code fails the run. */
export interface Planted {
  file: string;
  was: string;
  is: string;
}

const PACKAGES = fileURLToPath(new URL("../../../packages/", import.meta.url));

function plant(faults: readonly Planted[]): Plugin {
  return {
    name: "plant",
    setup(b) {
      const met = new Set<Planted>();
      b.onLoad({ filter: /\/src\/.*\.ts$/ }, async ({ path }) => {
        const mine = faults.filter((f) => path === PACKAGES + f.file);
        if (!mine.length) return undefined;
        let contents = await readFile(path, "utf8");
        for (const f of mine) {
          const parts = contents.split(f.was);
          if (parts.length !== 2) throw new Error(`${f.file}: ${JSON.stringify(f.was)} is there ${parts.length - 1} times, not once`);
          contents = parts.join(f.is);
          met.add(f);
        }
        return { contents, loader: "ts" };
      });
      b.onEnd(() => {
        const lost = faults.filter((f) => !met.has(f));
        if (lost.length) throw new Error(`not in the build: ${lost.map((f) => f.file).join(", ")}`);
      });
    },
  };
}

export interface Code {
  runtime: string;
  client: string;
}

export async function buildCode(faults: readonly Planted[] = []): Promise<Code> {
  const one = async (entry: string, of: readonly Planted[]) => {
    const out = await build({
      entryPoints: [fileURLToPath(new URL(entry, import.meta.url))],
      bundle: true,
      write: false,
      format: "cjs",
      platform: "neutral",
      target: "node24",
      conditions: ["@freecorps/ember-source", "import"],
      mainFields: ["module", "main"],
      external: ["cloudflare:*", "node:*"],
      logLevel: "silent",
      plugins: [plant(of)],
    });
    return out.outputFiles[0]!.text;
  };
  const ofClient = faults.filter((f) => f.file.startsWith("client/"));
  const [runtime, client] = await Promise.all([one("entry-runtime.ts", faults.filter((f) => !ofClient.includes(f))), one("entry-client.ts", ofClient)]);
  return { runtime, client };
}
