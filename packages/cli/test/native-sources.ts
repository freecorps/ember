// Set up of the test files whose sources Node loads itself (vitest.config.ts, NATIVE). Vitest puts another module in the place of one only
// where its own runner loads it: here `vi.mock` would leave the real one there and say nothing. So it is refused, in a helper too.
import { findSourceMap } from "node:module";
import { vi } from "vitest";

export const MODULE_MOCKS = ["mock", "doMock", "unmock", "doUnmock", "importActual", "importMock"] as const;
for (const name of MODULE_MOCKS)
  (vi as unknown as Record<string, () => never>)[name] = () => {
    throw new Error(`vi.${name}() does nothing for a module that Node loads itself: a test file that calls it (not a helper of one) is one that Vite loads, in the project "cli" (vitest.config.ts)`);
  };

// And Vitest's way of writing a stack knows only the source maps of its own runner: a line of a source would be one of what Node made of it.
const MAPPED = Symbol.for("ember.cli.test.mapped");
type Prepare = NonNullable<typeof Error.prepareStackTrace> & { [MAPPED]?: true };
const theirs = Error.prepareStackTrace as Prepare | undefined;
if (theirs && !theirs[MAPPED]) {
  const inSource = (site: NodeJS.CallSite): NodeJS.CallSite => {
    const file = site.getFileName();
    const [line, column] = [site.getLineNumber(), site.getColumnNumber()];
    const at = file && line && column ? findSourceMap(file)?.findOrigin(line, column) : undefined;
    if (!at || !("lineNumber" in at)) return site;
    const { lineNumber, columnNumber } = at as { lineNumber: number; columnNumber: number };
    const said: Partial<NodeJS.CallSite> = { getLineNumber: () => lineNumber, getColumnNumber: () => columnNumber };
    return new Proxy(site, {
      get(of, name) {
        const own = said[name as keyof NodeJS.CallSite] ?? (of[name as keyof NodeJS.CallSite] as unknown);
        return typeof own === "function" ? own.bind(of) : own;
      },
    });
  };
  const mapped: Prepare = (e, sites) => theirs(e, sites.map(inSource)) as unknown;
  mapped[MAPPED] = true;
  Error.prepareStackTrace = mapped;
}
