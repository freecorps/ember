// Who a socket runs as is who the shard said, never who the client asked for. Every way for the signed-in user to change
// crossed with every answer of the shard to the new token, with a write before, during and after the change, a subscription
// and a query started during it, and a revocation of the user who leaves: at every step nothing is shown, answered,
// cached or written as anyone but who is signed in then.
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
const hows = ["setAuth", "a slow setAuth", "a setAuth replaced before it answered", "the source"] as const;
const writes = ["before", "during", "after", "each"] as const;

interface Case {
  from: "ana" | null;
  refusal: keyof typeof refusals;
  how: (typeof hows)[number];
  kind: keyof typeof kinds;
  write: (typeof writes)[number];
  held: boolean;
  batch: boolean;
  /** The user before is revoked first, and the source takes long to give their next token. */
  leaver: "revoked" | "as they were";
}

async function run(k: Case) {
  const wrong: string[] = [];
  const token = kinds[k.kind];
  const s = messagesServer({
    ident: true,
    batch: k.batch,
    verify: (t) => (read(t).v === "bad" ? null : { subject: read(t).sub }),
    revoked: (t) => read(t).v === "revoked",
    query: true,
    queries: { "users:mine": (db, _a, ctx) => `${ctx.identity?.subject ?? "nobody"} ${db.all("messages").length}` },
    mutations: { "messages:send": (db, { as }, ctx) => db.insert("messages", { as, by: ctx.identity?.subject ?? "nobody" }) },
  });
  const [first, fresh] = refusals[k.refusal];
  /** Who is signed in as far as the app knows (undefined: the new source has not said). */
  let now: string | undefined = k.from ?? "nobody";
  let asked = k.from && token({ sub: k.from });
  const source = (o?: { fresh?: boolean }) => (o?.fresh && asked && read(asked).sub === "bob" ? token({ sub: "bob", v: fresh, n: 1 }) : asked);
  /** The one before: asked for ana's next token, it answers once she is gone. */
  const before = (o?: { fresh?: boolean }) => (o?.fresh && k.leaver === "revoked" && asked && read(asked).sub === "ana" ? tick(12).then(() => (read(asked!).sub === "ana" || k.how !== "the source" ? token({ sub: "ana", n: 2 }) : source(o))) : source(o));
  const cache = memorySnapshotCache();
  const set = cache.set.bind(cache);
  cache.set = (id, key, e) => {
    const whose = String(e.value).split(" ")[0]!;
    if (whose === "nobody" ? id !== "anon" : !id.endsWith(`\u0000${whose}`)) wrong.push(`${whose}'s value cached for ${id}`);
    return set(id, key, e);
  };
  const c = makeClient(s, { auth: before, snapshotCache: cache, onError: () => {} });
  const w = watchAuth(c);
  /** The app was told that bob is refused: what anyone may see is on screen, also while a next token of theirs is not judged yet. */
  let told = false;
  w.subscribe(() => void (told ||= w.getSnapshot().status === "refused"));
  const value = () => c.localQueryResult(mine, {})?.value as string | undefined;
  /** The source gave another opaque token: nobody can tell that it is not the same user's until the shard says. */
  const sameSource = (whose: string) => k.kind === "opaque" && k.how === "the source" && whose === k.from && w.getSnapshot().status === "authenticated";
  const check = () => {
    const whose = value()?.split(" ")[0];
    if (whose === undefined || whose === now || now === undefined) return;
    // Refused, or not signed in yet: what anyone may see.
    if (whose === "nobody" && (told || k.from === null)) return;
    if (sameSource(whose)) return;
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
  if (k.leaver === "revoked") {
    s.revokeSockets(SHARD);
    await tick();
  }
  let next = "bob";
  /** What a component does that mounts during the change: its value and its answer are the next user's, or nobody's once bob is refused. */
  const started = (answered: string[] = ["bob"]) => {
    const look = () => {
      const whose = (c.localQueryResult(mine, { k: 1 })?.value as string | undefined)?.split(" ")[0];
      if (whose === undefined || whose === (now ?? next) || sameSource(whose) || (whose === "nobody" && told)) return;
      wrong.push(`${whose}'s value shown first to ${now ?? next} (${w.getSnapshot().status})`);
    };
    if (k.held) c.subscribe(mine, { k: 1 }, {}, look);
    c.query(mine, { k: 2 }).then(
      (v) => answered.includes(String(v).split(" ")[0]!) || wrong.push(`a query of ${answered.join()} answered: ${String(v)}`),
      () => {},
    );
  };
  asked = token({ sub: "bob", v: first });
  if (k.how === "setAuth") {
    c.setAuth(source);
    now = undefined;
    write("during");
    started();
    await tick();
  } else if (k.how !== "the source") {
    if (k.how !== "a slow setAuth") {
      // Eve's source never answers: what is called now is nobody's to run.
      c.setAuth(() => new Promise<string>(() => {}));
      now = undefined;
      const eves = c.mutation(send, { as: "eve" }).then(() => "ran", (e: { code: string }) => e.code);
      started([]);
      await tick(1);
      void eves.then((x) => x !== "identity_changed" && wrong.push(`eve's write: ${x}`));
    }
    c.setAuth((o) => tick(8).then(() => source(o)));
    now = undefined;
    write("during");
    started();
    await until(() => w.getSnapshot().status !== "loading");
  } else {
    now = undefined;
    await (c as unknown as { reauthAll(): Promise<void> }).reauthAll();
    now = "bob";
    write("during");
    started();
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
  next = "carol";
  told = false;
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
    for (const [how, leaver] of hows.flatMap((x) => (from ? [[x, "as they were"], [x, "revoked"]] as const : [[x, "as they were"]] as const)))
      it(`from ${from ?? "nobody"}${leaver === "revoked" ? " (revoked)" : ""} to bob by ${how}; bob's token refused: ${refusal}`, async () => {
        const cases = (["jwt", "opaque"] as const).flatMap((kind) => writes.flatMap((write) => [true, false].flatMap((held) => [true, false].map((batch): Case => ({ from, refusal, how, kind, write, held, batch, leaver })))));
        const bad = await Promise.all(cases.map(async (k) => (await run(k).catch((e: Error) => [e.message])).map((x) => `${k.kind}, write ${k.write}, ${k.held ? "subscribed" : "no subscription"}${k.batch ? ", batch" : ""}: ${x}`)));
        expect(bad.flat()).toEqual([]);
      });
