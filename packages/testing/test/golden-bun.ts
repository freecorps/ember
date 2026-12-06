// Prints the golden digest under Bun (JavaScriptCore): test/synthetic.test.ts runs
// `bun --conditions=@freecorps/ember-source run test/golden-bun.ts` and compares it with GOLDEN.
import { goldenDigest } from "./golden.ts";

console.log(JSON.stringify(goldenDigest()));
