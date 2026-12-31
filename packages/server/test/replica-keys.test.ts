// The keys of the replicas bucket: what the runtime writes is known, and nothing else is, since `ember destroy` deletes what
// `isReplicaKey` knows. That the runtime writes no other key is checked where it writes: `FakeR2` in the runtime's
// replicated-fixtures.ts, and replicated-pull-failures.test.ts.
import { expect, it } from "vitest";
import { fileKey, isReplicaKey, REPLICA_HEAD_KEY, replicaDeltaKey, replicaFailedKey, replicaSnapKey, sha256Hex, tmpKey } from "../src/index.ts";

const at = { g: "a".repeat(64), tl: [12, "0123456789abcdef".repeat(2)] as const, boot: "0123456789abcdef" };
const snap = replicaSnapKey({ ...at, seq: 0, n: 1, chunk: 10 });
const delta = replicaDeltaKey({ ...at, from: 7, to: 4_000_000_000 });
const failed = replicaFailedKey("org:a/b c", sha256Hex("org:a/b c"));

it("the forms that a released runtime wrote, to the letter: buckets hold them, so they stay known", () => {
  const p = `${"a".repeat(64)}/12-0123456789abcdef0123456789abcdef/0123456789abcdef`;
  expect([REPLICA_HEAD_KEY, snap, delta, failed]).toEqual(["rep/v1/head.json", `rep/v1/snap/${p}/0-1/10.ndjson.gz`, `rep/v1/delta/${p}/7-4000000000.ndjson.gz`, `rep/v1/failed/org/${sha256Hex("org:a/b c")}.json`]);
  expect([REPLICA_HEAD_KEY, snap, delta, failed].filter((k) => !isReplicaKey(k))).toEqual([]);
});

it("no other key, however near", () => {
  const near = [REPLICA_HEAD_KEY, snap, delta, failed].flatMap((k) => [` ${k}`, `${k}\n`, `${k}.bak`, `x/${k}`, `/${k}`, k.toUpperCase(), k.replace("v1", "v2"), k.slice(0, -1), k.replace("rep/v1/", "rep/v1//")]);
  const others = ["", "rep/v1/", "rep/v1/notes.txt", "head.json", snap.replace("/snap/", "/delta/"), delta.replace("/delta/", "/snap/"), snap.replace("/10.", "/010."), snap.replace(at.boot, "boot"), delta.replace("7-", "-7-"), failed.replace("/org/", "/a/b/"), failed.replace("/org/", "/../"), "rep/v1/failed/org/me.json", "f/b3Jn/photo.jpg", fileKey("org:rep/v1/", "a".repeat(64)), tmpKey("org:a", "s1")];
  expect([...near, ...others].filter(isReplicaKey)).toEqual([]);
});
