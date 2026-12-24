// Who a socket runs as is who the shard said, never who the client asked for. Every way for the signed-in user to change
// crossed with every answer of the shard to the new token, and with a write before, during and after the change: at every
// step nothing is shown, cached or written as anyone but who is signed in then.
import { expect, it } from "vitest";
import { memorySnapshotCache, unsafeRef, watchAuth } from "../src/index.ts";
import { makeClient, messagesServer, SHARD, tick, until } from "./helpers.ts";

const mine = unsafeRef<"query">("users:mine");
const send = unsafeRef<"mutation">("messages:send");

type Claims = { sub: string; v?: "bad" | "revoked" | undefined; n?: number };
const body = (c: Claims) => Buffer.from(JSON.stringify(c)).toString("base64url");
const kinds = { jwt: (c: Claims) => `x.${body(c)}.y`, opaque: (c: Claims) => `sess-${body(c)}` };
const read = (t: string) => JSON.parse(Buffer.from(t.startsWith("sess-") ? t.slice(5) : t.split(".")[1]!, "base64url").toString()) as Claims;

const refusals = { none: [undefined, undefined], plain: ["bad", "bad"], revoked: ["revoked", undefined], "revoked, then plain": ["revoked", "bad"] } as const;
const hows = ["setAuth", "a slow setAuth", "the source"] as const;
const writes = ["before", "during", "after", "each"] as const;

interface Case {
  from: "ana" | null;
  refusal: keyof typeof refusals;
  how: (typeof hows)[number];
  kind: keyof typeof kinds;
  write: (typeof writes)[number];
  held: boolean;
  batch: boolean;
}

async function run(k: Case) {
  const wrong: string[] = [];
  const token = kinds[k.kind];
  const s = messagesServer({
    ident: true,
    batch: k.batch,
    verify: (t) => (read(t).v === "bad" ? null : { subject: read(t).sub }),
    revoked: (t) => read(t).v === "revoked",
    queries: { "users:mine": (db, _a, ctx) => `${ctx.identity?.subject ?? "nobody"} ${db.all("messages").length}` },
    mutations: { "messages:send": (db, { as }, ctx) => db.insert("messages", { as, by: ctx.identity?.subject ?? "nobody" }) },
  });
  const [first, fresh] = refusals[k.refusal];
  /** Who is signed in as far as the app knows (undefined: the new source has not said). */
  let now: string | undefined = k.from ?? "nobody";
  let asked = k.from && token({ sub: k.from });
  const source = (o?: { fresh?: boolean }) => (o?.fresh && asked && read(asked).sub === "bob" ? token({ sub: "bob", v: fresh, n: 1 }) : asked);
  const cache = memorySnapshotCache();
  const set = cache.set.bind(cache);
  cache.set = (id, key, e) => {
    const whose = String(e.value).split(" ")[0]!;
    if (whose === "nobody" ? id !== "anon" : !id.endsWith(`\u0000${whose}`)) wrong.push(`${whose}'s value cached for ${id}`);
    return set(id, key, e);
  };
  const c = makeClient(s, { auth: source, snapshotCache: cache, onError: () => {} });
  const w = watchAuth(c);
  w.subscribe(() => {});
  const value = () => c.localQueryResult(mine, {})?.value as string | undefined;
  const check = () => {
    const whose = value()?.split(" ")[0];
    if (whose === undefined || whose === now || now === undefined) return;
    // Signed out for good (told so), or not signed in yet: what anyone may see.
    if (whose === "nobody" && (w.getSnapshot().status === "refused" || k.from === null)) return;
    // The source gave another opaque token: nobody can tell that it is not the same user's until the shard says.
    if (k.kind === "opaque" && k.how === "the source" && whose === k.from && w.getSnapshot().status === "authenticated") return;
    wrong.push(`${whose}'s value shown to ${now} (${w.getSnapshot().status})`);
  };
  if (k.held) c.subscribe(mine, {}, {}, check);
  // (Without a subscription the socket is open all the same.)
  await c.mutation(send, { as: now });
  if (k.held) await until(() => value()?.startsWith(now!));
  const calls: Promise<unknown>[] = [];
  const write = (at: "before" | "during" | "after") => {
    if (k.write !== at && k.write !== "each") return;
    // (One called before the new source answered is the new user's.)
    calls.push(c.mutation(send, { as: now ?? "bob" }).then(() => "ran", (e: { code: string }) => e.code));
    check();
  };
  s.holdMutations(SHARD);
  write("before");
  await tick(2);
  asked = token({ sub: "bob", v: first });
  if (k.how === "setAuth") {
    c.setAuth(source);
    now = undefined;
    write("during");
    await tick();
  } else if (k.how === "a slow setAuth") {
    c.setAuth((o) => tick(8).then(() => source(o)));
    now = undefined;
    write("during");
    await until(() => w.getSnapshot().status !== "loading");
  } else {
    now = undefined;
    await (c as unknown as { reauthAll(): Promise<void> }).reauthAll();
    now = "bob";
    write("during");
  }
  now = "bob";
  check();
  // A commit of somebody else's: every subscription the shard has gets a patch.
  s.mutateDirect(SHARD, "messages:send", { as: "nobody" });
  s.releaseMutations(SHARD);
  for (let i = 0; i < 4; i++) {
    await tick(2);
    check();
  }
  write("after");
  const last = fresh && first ? "refused" : "authenticated";
  await until(() => w.getSnapshot().status === last && !w.getSnapshot().refreshing);
  if (k.held) await until(() => value()?.split(" ")[0] === (last === "refused" ? "nobody" : "bob"));
  await tick(5);
  check();
  const rows = () => s.rows(SHARD, "messages") as Array<{ as: string; by: string }>;
  const bobs = calls.length - (k.write === "before" || k.write === "each" ? 1 : 0);
  if (last === "authenticated") {
    const got = await Promise.all(calls);
    if (got.some((x) => x !== "ran")) wrong.push(`not all ran: ${got.join()}`);
  } else if (rows().some((r) => r.by === "bob")) wrong.push("written with a refused token");
  // Somebody else again: what waited for bob is not theirs.
  asked = token({ sub: "carol" });
  c.setAuth(source);
  now = undefined;
  await until(() => s.open(SHARD)[0]?.identity?.subject === "carol");
  now = "carol";
  const got = await Promise.all(calls);
  await tick(5);
  check();
  if (last === "refused" && got.filter((x) => x === "identity_changed").length !== bobs) wrong.push(`bob's writes: ${got.join()}`);
  for (const r of rows()) if (r.as !== r.by) wrong.push(`${r.as}'s write ran as ${r.by}`);
  if (s.history.length !== 1) wrong.push(`${s.history.length} sockets`);
  c.close();
  return wrong;
}

for (const from of ["ana", null] as const)
  for (const refusal of Object.keys(refusals) as Array<keyof typeof refusals>)
    for (const how of hows)
      it(`from ${from ?? "nobody"} to bob by ${how}; bob's token refused: ${refusal}`, async () => {
        const cases = (["jwt", "opaque"] as const).flatMap((kind) => writes.flatMap((write) => [true, false].flatMap((held) => [true, false].map((batch): Case => ({ from, refusal, how, kind, write, held, batch })))));
        const bad = await Promise.all(cases.map(async (k) => (await run(k).catch((e: Error) => [e.message])).map((x) => `${k.kind}, write ${k.write}, ${k.held ? "subscribed" : "no subscription"}${k.batch ? ", batch" : ""}: ${x}`)));
        expect(bad.flat()).toEqual([]);
      });
