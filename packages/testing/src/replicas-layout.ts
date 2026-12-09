/**
 * @internal Not an entry point: `package.json` `exports` does not list this module, and `index.ts` does not re-export
 * it, so only this repository's tests can set it. It is how every `emberTest` created while it is set delivers
 * `global:main`'s `.replicated()` changes on `t.syncReplicas()` (docs/design/replicated-snapshots.md §11.1): `"push"`
 * (the default; today's runtime: a full copy, then the deltas in order) or `"pull"` (#220 slice 2: the applier's pull
 * variant, as a target of the pull layout applies them: a switch to a snapshot recorded in the pull row, then coalesced
 * catch-ups, one op per row, so a trigger on a replicated table fires once per row per sync). The harness has one
 * lineage and no R2: restores, losses and caches are the runtime's tests'.
 */
export const harnessReplicas: { layout: "push" | "pull" } = { layout: "push" };
