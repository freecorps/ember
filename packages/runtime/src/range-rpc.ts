// Private, signed-in single-v1 transport. Each peer gets its own installed
// publication and admission hook. Never accept either from an RPC argument.
import type { CreationJournal, Identity, RangeMap, RangeRoute } from "@freecorps/ember-server";
import type { RangeInvocation } from "./range-dispatch.ts";
import { readPublishedRange } from "./range-journal.ts";
import { rangeRootMutation, type PublishedMutation } from "./range-mutation.ts";
import { bindPublication } from "./range-owner.ts";
import { rangeRootQuery, type RangeQueryRequest } from "./range-query.ts";
import { RangeRouter, type RangeAnswer } from "./ranges.ts";
import type { DoSqlDriver } from "./sql-driver.ts";

type Read = Omit<RangeQueryRequest, "identity" | "publication">;
type Write = Omit<RangeInvocation, "identity">;
type Access = Readonly<{ kind: "query" | "mutation"; fn: string; args: string; shard: string }>;
type Admit = (credential: string, access: Access) => Promise<Identity | null>;
type Version = { codeVersion: string; publication: string };
export type RangeDelivery = { codeVersion: string; credential: string; route: RangeRoute } & (
  | { kind: "query"; request: RangeQueryRequest }
  | { kind: "mutation"; request: PublishedMutation }
);
export interface RangePeer {
  publishedMap(expected: Version): Promise<RangeMap>;
  publishedCall(delivery: RangeDelivery): Promise<RangeAnswer<string | null>>;
}

export function rangeRpc(app: Parameters<typeof rangeRootMutation>[0], publication: CreationJournal,
  codeVersion: string | null, allowed: { queries: readonly string[]; mutations: readonly string[] }, admit: Admit, now = Date.now) {
  if (typeof codeVersion !== "string" || !codeVersion) throw new Error("Missing range code version");
  const binding = bindPublication(publication, app.schema.manifest.version);
  const expected = Object.freeze({ codeVersion, publication: binding.stamp });
  const queries = new Map(allowed.queries.map(fn => [fn, rangeRootQuery(app, fn, binding.pin)]));
  const mutations = new Map(allowed.mutations.map(fn => [fn, rangeRootMutation(app, fn, binding.pin)]));

  // This hook must verify the credential and authorize the logical call,
  // including any sensitive lookup, before accessing either physical object.
  async function authorize(credential: string, kind: Access["kind"], input: Read) {
    binding.scope(input);
    const { fn, args, shard } = input;
    if (typeof credential !== "string" || !credential || typeof args !== "string" ||
        !(kind === "query" ? queries : mutations).has(fn)) throw new Error("Unsupported range call");
    const identity = structuredClone(await admit(credential, Object.freeze({ kind, fn, args, shard })));
    if (!identity || typeof identity.subject !== "string" || identity.operator ||
        (identity.exp !== undefined && (!Number.isFinite(identity.exp) || identity.exp * 1000 <= now())))
      throw new Error("Range call denied");
    return identity;
  }

  return {
    // A new deployment or publication gets a new cache. Credentials and
    // results live only for the duration of a call.
    worker(peer: (name: string) => RangePeer) {
      const router = new RangeRouter(name => peer(name).publishedMap(expected), now);
      return {
        async query(input: Read, credential: string) {
          const call = { ...input };
          const who = await authorize(credential, "query", call);
          return queries.get(call.fn)!.dispatch(router, call, who, async (name, route, request) => {
            const reply = await peer(name).publishedCall({ codeVersion: expected.codeVersion, credential, route, kind: "query", request });
            if (!reply.ok) return reply;
            if (typeof reply.value !== "string") throw new Error("Missing range query result");
            return { ok: true, value: reply.value };
          });
        },
        async mutation(input: Write, credential: string) {
          const call = { ...input };
          const who = await authorize(credential, "mutation", call);
          return mutations.get(call.fn)!.dispatch(router, call, who, (name, route, request) =>
            peer(name).publishedCall({ codeVersion: expected.codeVersion, credential, route, kind: "mutation", request }));
        },
      };
    },

    // The receiving object supplies its actual name and boot-checked driver.
    object(db: DoSqlDriver, name: string | undefined): RangePeer {
      return {
        async publishedMap(version) {
          if (version.codeVersion !== codeVersion || version.publication !== expected.publication)
            throw new Error("Wrong range directory deployment");
          return readPublishedRange(db, name, binding.pin);
        },
        async publishedCall(delivery) {
          const call = structuredClone(delivery);
          if (call.codeVersion !== codeVersion) throw new Error("Wrong range owner deployment");
          if (call.kind === "query") {
            const who = await authorize(call.credential, call.kind, call.request);
            return queries.get(call.request.fn)!.receive(db, name, call.route, call.request, who);
          }
          if (call.kind !== "mutation") throw new Error("Unsupported range call");
          const who = await authorize(call.credential, call.kind, call.request.op);
          return mutations.get(call.request.op.fn)!.receive(db, name, call.route, call.request, who);
        },
      };
    },
  };
}
