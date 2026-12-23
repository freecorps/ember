// Prints the token vectors under Bun (JavaScriptCore): tokens.test.ts runs it and compares.
import { runTokenVectors } from "./token-vectors.ts";

console.log(JSON.stringify(runTokenVectors()));
