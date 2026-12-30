// References to testing.ts, which `ember codegen` does not see.
import { unsafeRef, type FunctionReference } from "@freecorps/ember-server";

type Reset = { org: string; to: string; token: string };
export const testingRef = {
  queueReset: unsafeRef<"mutation">("testing:queueReset") as unknown as FunctionReference<"mutation", "internal", Reset, { queued: number }>,
  resets: unsafeRef<"query">("testing:resets") as unknown as FunctionReference<"query", "internal", { org: string }, Array<{ to: string; token: string }>>,
  refuse: unsafeRef<"mutation">("testing:refuse") as unknown as FunctionReference<"mutation", "public", { org: string; times: number }, number>,
};
