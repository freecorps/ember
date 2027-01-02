// Bugs planted in the code under test, one at a time. Each one has to be found, or the simulation proves nothing by finding none:
// `bun run sim --faults` looks for the first seed that finds each. A new protocol brings its own.
import type { ReconnectFault } from "./range-reconnect.ts";
import type { Planted } from "./build.ts";

export interface Fault {
  /** What is broken. */
  what: string;
  symptom: RegExp;
  planted?: Planted[];
  /** In the platform instead. */
  noOutputGate?: boolean;
  reconnectFault?: ReconnectFault;
}

const client = "client/src/client.ts";
const shard = "runtime/src/shard.ts";
const sparseCut = { file: "server/src/range-signals.ts", was: "const cut = Math.max(lastLeft + 1, Math.min(firstRight, middle));" };

export const FAULTS: Record<string, Fault> = {
  "range-rewrite-sealed": {
    symptom: /reconnect: source SQL changed after seal/,
    what: "flush a metadata rewrite on the stopped shard before replay",
    reconnectFault: "write",
  },
  "range-premature-answer": {
    symptom: /reconnect: settled during uncertainty/,
    what: "give the restored client a terminal error when frozen history is unavailable",
    reconnectFault: "terminal",
  },
  "range-wrong-answer": {
    symptom: /reconnect: wrong restored result/,
    what: "return another value for the correct mid after reconnect",
    reconnectFault: "substitute",
  },
  "range-forward-foreign": {
    symptom: /routing: forwarded foreign miss/,
    what: "send an earlier activation's miss to the owner",
    planted: [{ file: "runtime/src/range-dispatch.ts", was: "const verified = verifyRangeHistory(source, { shard: request.shard, generation: request.generation, token }, request, reply, mode);", is: "const verified = reply;" }],
  },
  "range-accept-foreign": {
    symptom: /routing: unexpected upgrade effect/,
    what: "trust a delayed miss instead of checking the owner's own activation",
    planted: [{ file: "runtime/src/range-dispatch.ts", was: "const prior = verifyRangeHistory(source, { ...route, token }, request, history, mode);", is: "const prior = history;" }],
  },
  "range-route-invalid": {
    symptom: /routing: forwarded invalid invocation without a hit/,
    what: "route an invalid invocation on a verified miss",
    planted: [{ file: "runtime/src/range-dispatch.ts", was: "request, reply, mode);", is: "request, reply);" }],
  },
  "range-run-invalid": {
    symptom: /routing: invalid arguments reached placement or execution/,
    what: "let a frozen miss reach placement despite invalid arguments at the owner",
    planted: [{ file: "runtime/src/range-dispatch.ts", was: "request, history, mode);", is: "request, history);" }],
  },
  "range-rejection-home": {
    symptom: /routing: wrong rejection home/,
    what: "drop the encoded mid when locating an old rejection",
    planted: [{ file: "runtime/src/range-dispatch.ts", was: 'request.clientId, request.mid);', is: 'request.clientId, "");' }],
  },
  "range-drop-resident": {
    symptom: /routing: lost resident result/,
    what: "leave out the first resident answer at seal time",
    planted: [{ file: "runtime/src/range-history.ts", was: "of pending.values()", is: "of [...pending.values()].slice(1)" }],
  },
  "range-skip-previous": {
    symptom: /routing: accepted previous generation conflict/,
    what: "allow the same result to be present in both generations after sealing",
    planted: [{ file: "runtime/src/range-history.ts", was: "of source.tables)", is: "of source.tables.slice(0, 1))" }],
  },
  "range-replace-sealer": {
    symptom: /routing: accepted replacement sealer/,
    what: "seal on a replacement instance with the previous boot's inventory",
    planted: [{ file: "runtime/src/range-history.ts", was: "instance !== pin.sealer", is: "false" }],
  },
  "range-self-confirm": {
    symptom: /routing: accepted frozen same instance/,
    what: "accept the sealing instance after a schema refusal",
    planted: [{ file: "server/src/range-history.ts", was: "observer !== pin.sealer", is: "true" }],
  },
  "range-trust-restart": {
    symptom: /routing: accepted foreign restart/,
    what: "accept another activation's restart receipt",
    planted: [{ file: "server/src/range-history.ts", was: "marker === frozenRangeMarker(pin)", is: "true" }],
  },
  "range-warm-source": {
    symptom: /routing: accepted frozen warm source/,
    what: "allow a warm object to answer before the boot refusal",
    planted: [{ file: "runtime/src/range-history.ts", was: 'db.readOnly?.code !== "RuntimeSchemaTooNew"', is: "false" }],
  },
  "range-no-freeze": {
    symptom: /routing: accepted frozen lost marker/,
    what: "accept a missing freeze confirmation as authority for a miss",
    planted: [{ file: "server/src/range-history.ts", was: "marker !== frozenRangeMarker(pin)", is: "false" }],
  },
  "range-foreign-source": {
    symptom: /routing: accepted frozen wrong name/,
    what: "accept an answer from the wrong physical object",
    planted: [{ file: "runtime/src/range-history.ts", was: 'db.readOnly?.code !== "RuntimeSchemaTooNew" || name !== rangeLogicalName(pin.shard)', is: 'db.readOnly?.code !== "RuntimeSchemaTooNew"' }],
  },
  "range-skip-ring": {
    symptom: /routing: wrong frozen answer 2/,
    what: "omit a socket result still in the ring",
    planted: [{ file: "runtime/src/range-history.ts", was: "i < pin.ringRows", is: "i < 0" }],
  },
  "range-skip-flagged": {
    symptom: /routing: lost flagged failure/,
    what: "forget an effect-free socket failure still stored in the ring",
    planted: [{ file: "runtime/src/range-history.ts", was: "if (entry[0] === identity", is: "if (entry.length === 4 && entry[0] === identity" }],
  },
  "range-fixed-header": {
    symptom: /routing: read under wrong directory stamp/,
    what: "ignore the stored directory installation stamp",
    planted: [{ file: "runtime/src/ranges.ts", was: "stamp !== undefined && staticStamp !== stamp", is: "false" }],
  },
  "range-fixed-directory": {
    symptom: /routing: cached other fixed owner/,
    what: "admit a map that changes another interval's owner",
    planted: [{ file: "runtime/src/range-fixed.ts", was: " || entry.owner !== original.owner", is: "" }],
  },
  "range-fixed-read": {
    symptom: /routing: queried under wrong fixed owner stamp/,
    what: "read a fixed root under an unrelated owner installation",
    planted: [{ file: "runtime/src/range-query.ts", was: "if (binding instanceof FixedRanges) checkFixedOwner(db, binding);", is: "" }],
  },
  "range-fixed-disk": {
    symptom: /routing: replayed under changed fixed installation/,
    what: "skip the durable fixed map check on a retained patch",
    planted: [{ file: "runtime/src/range-fixed.ts", was: " || JSON.parse(raw)?.staticStamp !== binding.stamp", is: "" }],
  },
  "range-fixed-owner": {
    symptom: /routing: sent to changed fixed owner/,
    what: "route a registered patch to an owner outside the fixed installation",
    planted: [{ file: "runtime/src/range-fixed.ts", was: "route.owner !== expected.owner ||", is: "" }],
  },
  "range-fixed-omission": {
    symptom: /routing: incomplete fixed tenant inventory/,
    what: "leave the last tenant out of the boot and inspection inventory",
    planted: [{ file: "runtime/src/range-rpc.ts", was: "[...publications.bindings()].map(binding => installation(() => binding))",
      is: "[...publications.bindings()].map(binding => installation(() => binding)).slice(0, 1)" }],
  },
  "range-fixed-duplicate-read": {
    symptom: /routing: wrong fixed tenant deliveries/,
    what: "send a second owner query outside the Worker counter for a later generation",
    planted: [{ file: "runtime/src/range-rpc.ts",
      was: 'const reply = await deliver(owner, { codeVersion, credential, route, kind: "query", request });',
      is: 'if (route.generation > 1) await deliver(owner, { codeVersion, credential, route, kind: "query", request }); ' +
        'const reply = await deliver(owner, { codeVersion, credential, route, kind: "query", request });' }],
  },
  "range-fixed-generation": {
    symptom: /routing: wrong fixed tenant read/,
    what: "use generation one for fresh HTTP calls to every tenant",
    planted: [{ file: "runtime/src/range-rpc.ts", was: "generation === fresh ? generationOf(shard) : generation",
      is: "generation === fresh ? 1 : generation" }],
  },
  "range-fixed-cuts": {
    symptom: /routing: replayed under changed fixed installation/,
    what: "bind the retry history to the cuts but omit the physical owners",
    planted: [{ file: "runtime/src/range-fixed.ts", was: "=> [lo, hi, owner]", is: "=> [lo, hi]" }],
  },
  "range-inspection-owner": {
    symptom: /routing: inspection accepted another owner/,
    what: "accept a different owner's check of the same snapshot",
    planted: [{ file: "runtime/src/range-rpc.ts", was: "JSON.stringify([id, candidate])", is: "JSON.stringify([candidate])" }],
  },
  "range-inspection-epoch": {
    symptom: /routing: inspection accepted another epoch/,
    what: "reuse a deployment check across fixed epoch changes",
    planted: [{ file: "runtime/src/range-fixed.ts", was: "return [version, entries.map(e => e.epoch)];", is: "return [version];" }],
  },
  "range-fixed-preflight-directory": {
    symptom: /routing: fixed preflight missed stale directory epoch/,
    what: "check the candidate map version but ignore its interval epochs",
    planted: [{ file: "runtime/src/range-fixed.ts",
      was: "map.entries.some((entry, i) => entry.epoch !== expected.entries[i]!.epoch)", is: "false" }],
  },
  "range-fixed-preflight-owner": {
    symptom: /routing: fixed preflight missed stale owner epoch/,
    what: "report a successful preflight after the fixed owner refused the candidate route",
    planted: [{ file: "runtime/src/range-fixed.ts",
      was: 'if (!result.ok) throw new Error("Wrong fixed range owner");', is: "" }],
  },
  "range-boot-name": {
    symptom: /routing: accepted conflicting range name/,
    what: "boot an owner under a conflicting physical name",
    planted: [{ file: "runtime/src/stubs.ts", was: " || (actual.name !== undefined && actual.name !== name)", is: "" }],
  },
  "range-boot-guard": {
    symptom: /routing: ignored range boot guard/,
    what: "reopen a range object with an interrupted turn",
    planted: [{ file: "runtime/src/range-rpc.ts", was: "if (guard.stop) throw guard.stop;", is: "" }],
  },
  "range-refresh-join": {
    symptom: /routing: joined an already dispatched refresh/,
    what: "join a map read that started before the second refusal",
    planted: [{ file: "server/src/range-cache.ts", was: "prior.fresh && !prior.dispatched", is: "prior.fresh" }],
  },
  "range-refresh-late": {
    symptom: /routing: retried on a superseded map/,
    what: "return a superseded directory answer to its original caller",
    planted: [{ file: "server/src/range-cache.ts",
      was: "return this.replacement(shard);\n    this.pending.delete(shard);",
      is: "return new RangeTable(shard, input);\n    this.pending.delete(shard);" }],
  },
  "range-refresh-revive": {
    symptom: /routing: retried after the newer map failed/,
    what: "revive the invalidated resident map when the newer fill fails",
    planted: [{ file: "server/src/range-cache.ts", was: "if (hit && this.now() < hit.until)", is: "if (hit)" }],
  },
  "range-metrics-join": {
    symptom: /routing: wrong shared cache counters/,
    what: "credit a pending directory join as a warm hit",
    planted: [{ file: "server/src/range-cache.ts", was: 'source: "join", result: prior.result', is: 'source: "resident", result: prior.result' }],
  },
  "range-metrics-refresh": {
    symptom: /routing: wrong four-range counters/,
    what: "count an obsolete cached route as a successful hit on refresh",
    planted: [{ file: "runtime/src/ranges.ts", was: "counts.refreshes++;", is: "counts.refreshes++; counts.hits++;" }],
  },
  "range-metrics-owner": {
    symptom: /routing: wrong private RPC counters/,
    what: "omit attempted mutation deliveries from the Worker snapshot",
    planted: [{ file: "runtime/src/range-rpc.ts", was: "mutationOwners++;", is: "" }],
  },
  "range-client-rollback": {
    symptom: /routing: wrong range client rollback for nonlocal id: unknown/,
    what: "use the earlier client's unknown outcome for a rolled back nonlocal mutation",
    planted: [{ file: "client/src/http-mutation.ts", was: 'code === "RangeCoordinatorRequired"', is: "false" }],
  },
  "range-client-loss": {
    symptom: /routing: wrong range client outcome after loss/,
    what: "tell the caller a committed HTTP mutation was rejected when its answer disappeared",
    planted: [{ file: client, was: '?? "network error", undefined, kind === "query" ? {} : { outcome: "unknown" });',
      is: '?? "network error", undefined, kind === "query" ? {} : { outcome: "rejected" });' }],
  },
  "range-client-origin": {
    symptom: /routing: unreadable range client response/,
    what: "send the unsupported batch answer without the listed page's origin",
    planted: [{ file: "runtime/src/range-http.ts", was: "return origins ? withOrigins",
      is: 'return origins && url.pathname !== "/api/query/batch" ? withOrigins' }],
  },
  "range-client-batch": {
    symptom: /routing: wrong range client batch fallback/,
    what: "forget the batch refusal and probe again on the next pair of reads",
    planted: [{ file: client, was: "this.queryBatch = false;\n          alone(chunk);", is: "alone(chunk);" }],
  },
  "range-http-rekey": {
    symptom: /routing: HTTP changed the invocation during refresh/,
    what: "allocate a new mutation id on each delivery of the same HTTP request",
    planted: [{ file: "runtime/src/range-rpc.ts", was: 'kind: "mutation", request }, report',
      is: 'kind: "mutation", request: report ? { ...request, op: { ...request.op, mid: JSON.stringify(crypto.randomUUID()) } } : request }, report' }],
  },
  "range-http-reuse": {
    symptom: /routing: HTTP reused a previous POST/,
    what: "reuse a retained result across independent HTTP mutations",
    planted: [{ file: "runtime/src/range-rpc.ts", was: 'mid: JSON.stringify(crypto.randomUUID())', is: 'mid: JSON.stringify("fixed")' }],
  },
  "range-http-lost": {
    symptom: /routing: HTTP mishandled a lost mutation reply/,
    what: "redirect a mutation after the owner committed and the answer disappeared",
    planted: [{ file: "runtime/src/range-rpc.ts", was: 'rpc(report, () => peer.publishedCall(delivery))',
      is: 'rpc(report, () => peer.publishedCall(delivery)).catch(() => ({ ok: false, code: "WrongRange" }))' }],
  },
  "range-http-refusal": {
    symptom: /routing: HTTP lost range refusal/,
    what: "hide a typed range refusal behind a generic HTTP failure",
    planted: [{ file: "runtime/src/range-http.ts", was: " || e instanceof RangeOperationError", is: "" }],
  },
  "range-rpc-refusal": {
    symptom: /routing: missing nonlocal mutation refusal/,
    what: "discard the coordinator code when reconstructing a nonlocal mutation failure",
    planted: [{ file: "runtime/src/range-rpc.ts", was: "throw new RangeOperationError(reply.refusal);",
      is: 'throw delivery.kind === "mutation" ? new Error(new RangeOperationError(reply.refusal).message) : new RangeOperationError(reply.refusal);' }],
  },
  "range-http-retry": {
    symptom: /routing: HTTP lost application error/,
    what: "refresh on an application error named WrongRange",
    planted: [{ file: "runtime/src/range-rpc.ts", was: "throw new RangeAppError(reply.error);",
      is: 'if (reply.error.code === "WrongRange") return { ok: false, code: "WrongRange" }; throw new RangeAppError(reply.error);' }],
  },
  "range-http-payload": {
    symptom: /routing: HTTP lost application error/,
    what: "discard the payload of an application error on the Worker",
    planted: [{ file: "runtime/src/range-query.ts", was: "super(error.code, error.message, error.data, error.status);",
      is: "super(error.code, error.message, undefined, error.status);" }],
  },
  "range-http-owner": {
    symptom: /routing: HTTP lost owner refusal/,
    what: "report a policy refusal as an invalid credential across the owner RPC",
    planted: [{ file: "runtime/src/range-rpc.ts", was: "if (e instanceof RangeDenied) return { ok: false, code: e.code };",
      is: 'if (e instanceof RangeDenied) return { ok: false, code: "unauthenticated" };' }],
  },
  "range-http-scalar": {
    symptom: /routing: HTTP coerced a routing argument/,
    what: "skip the routing argument check on a named query",
    planted: [{ file: "runtime/src/range-rpc.ts", was: "if (routed === null)", is: "if (routed === null && shard === undefined)" }],
  },
  "range-http-tenant": {
    symptom: /routing: HTTP ignored conflicting tenant/,
    what: "discard the explicit tenant on an HTTP query",
    planted: [{ file: "runtime/src/range-http.ts", was: "...(shard !== undefined && { shard }),", is: "" }],
  },
  "range-http-envelope": {
    symptom: /routing: HTTP accepted caller generation/,
    what: "accept a caller generation on HTTP",
    planted: [{ file: "runtime/src/range-http.ts", was: 'k !== "args" && k !== "shard"', is: 'k !== "args" && k !== "shard" && k !== "generation"' }],
  },
  "range-query-claim": {
    symptom: /routing: derived query disagreed with verified binding/,
    what: "use the credential string instead of the verified tenant claim",
    planted: [{ file: "runtime/src/range-rpc.ts", was: "claimShardOf(access.shard, identity)", is: 'access.shard?.fromClaim === undefined ? undefined : access.shard.kind + ":" + credential' }],
  },
  "range-query-override": {
    symptom: /routing: overrode conflicting query shard/,
    what: "replace an explicitly named shard with the function's derived shard",
    planted: [{ file: "runtime/src/range-rpc.ts", was: "let shard = named;",
      is: 'let shard = side === "worker" && kind === "query" && access.shard ? undefined : named;' }],
  },
  "range-worker-fill": {
    symptom: /routing: wrong shared cache trace/,
    what: "dispatch another directory read instead of joining a cold fill",
    planted: [{ file: "server/src/range-cache.ts", was: "if (prior && (!fresh || ", is: "if (prior && (false || " }],
  },
  "range-worker-duplicate": {
    symptom: /routing: accepted duplicate publication/,
    what: "allow repeated logical names to overwrite a publication at installation",
    planted: [{ file: "runtime/src/range-owner.ts", was: "if (this.#bindings.has(shard))", is: "if (false)" }],
  },
  "range-worker-tenant": {
    symptom: /routing: crossed directory publications/,
    what: "use the first publication for every tenant in the Worker",
    planted: [{ file: "runtime/src/range-owner.ts", was: "this.#bindings.get(shard)", is: "this.#bindings.values().next().value" }],
  },
  "range-preflight-directory": {
    symptom: /routing: preflight missed different directory copy/,
    what: "skip publication validation in the local directory check",
    planted: [{ file: "runtime/src/range-rpc.ts", was: "readPublishedRange(db, name, pin);", is: "return;" }],
  },
  "range-preflight-placement": {
    symptom: /routing: preflight missed placement change/,
    what: "ignore the candidate mutation digest during the owner check",
    planted: [{ file: "runtime/src/range-owner.ts", was: "checkPublishedOwner(db, pin, plan.placement);", is: "checkPublishedOwner(db, pin, null);" }],
  },
  "range-preflight-history": {
    symptom: /routing: preflight missed lost outcome history/,
    what: "skip the retained outcome inspection before deployment",
    planted: [{ file: "runtime/src/range-owner.ts", was: "inspectRangeOutcomes(db, now);", is: "" }],
  },
  "range-placement-stage": {
    symptom: /routing: rebound staged placement/,
    what: "acknowledge an existing owner under changed placement rules",
    planted: [{ file: "runtime/src/range-owner.ts", was: "before && before.placement !== placement", is: "false" }],
  },
  "range-placement-peer": {
    symptom: /routing: ignored peer placement/,
    what: "let a Worker with different placement rules replay a retained answer",
    planted: [{ file: "runtime/src/range-mutation.ts", was: "request.placement !== placement || ", is: "" }],
  },
  "range-placement-disk": {
    symptom: /routing: ignored durable placement/,
    what: "let two matching peers ignore the placement frozen at stage",
    planted: [{ file: "runtime/src/range-owner.ts", was: "local.placement !== placement", is: "false" }],
  },
  "range-child-query": {
    symptom: /routing: ignored child proof on query/,
    what: "serve a child despite missing forwarding evidence",
    planted: [{ file: "runtime/src/range-query.ts", was: "checkInitialPoint(db, app.schema.manifest, point, token);", is: "" }],
  },
  "range-child-write": {
    symptom: /routing: ignored child proof on mutation/,
    what: "apply a new edit despite missing forwarding evidence",
    planted: [{ file: "runtime/src/range-mutation.ts", was: "checkInitialPoint(db, app.schema.manifest, point, route.token);", is: "" }],
  },
  "range-child-home": {
    symptom: /routing: changed child locator/,
    what: "hash a native child as a root on the initial owner",
    planted: [{ file: "server/src/range-arguments.ts", was: 'schema.manifest.tables[table]!.within ? "child"', is: 'mode !== "single-v1" && schema.manifest.tables[table]!.within ? "child"' }],
  },
  "range-rpc-sensitive": {
    symptom: /routing: replay after revocation at worker/,
    what: "skip the authoritative session check for a sensitive mutation",
    planted: [{ file: "runtime/src/range-rpc.ts", was: "opts.sensitive = true", is: "opts.sensitive = false" }],
  },
  "range-app-refusal": {
    symptom: /routing: replay despite app refusal/,
    what: "ignore app admission on a repeated mutation",
    planted: [{ file: "runtime/src/range-rpc.ts", was: 'if (!accepted)',
      is: 'if (!accepted && kind !== "mutation")' }],
  },
  "range-app-expiry": {
    symptom: /routing: replay after expiry in app admission/,
    what: "use a credential that expired while awaiting the app",
    planted: [{ file: "runtime/src/range-rpc.ts", was: 'if (expired(identity)) throw new EmberError("unauthenticated", "Range call denied");', is: "" }],
  },
  "range-rpc-admission": {
    symptom: /routing: replay despite refusal at worker/,
    what: "ignore the logical policy decision on replay",
    planted: [{ file: "runtime/src/range-rpc.ts", was: "admitted !== true || ", is: "" }],
  },
  "range-rpc-late-expiry": {
    symptom: /routing: replay after slow admission/,
    what: "check expiry only before awaiting logical admission",
    planted: [{ file: "runtime/src/range-rpc.ts", was: "admitted !== true || expired(identity)", is: "admitted !== true" }],
  },
  "range-rpc-version": {
    symptom: /routing: replay across code versions/,
    what: "let a worker on different code replay a retained answer",
    planted: [{ file: "runtime/src/range-rpc.ts", was: "call.codeVersion !== codeVersion", is: "false" }],
  },
  "range-rpc-expiry": {
    symptom: /routing: replay at credential expiry/,
    what: "allow replay at the exact expiry instant on the owner",
    planted: [{ file: "runtime/src/range-rpc.ts", was: "identity.exp * 1000 <= now()", is: "identity.exp * 1000 < now()" }],
  },
  "range-rpc-map": {
    symptom: /routing: accepted foreign directory deployment/,
    what: "allow a directory fill for a different publication",
    planted: [{ file: "runtime/src/range-rpc.ts", was: " || version.publication !== binding.stamp", is: "" }],
  },
  "range-empty-issuer": {
    symptom: /routing: merged empty issuer/,
    what: "give an explicitly empty issuer the result of an omitted issuer",
    planted: [{ file: "runtime/src/range-mutation.ts", was: 'issuer === "" || ', is: "" }],
  },
  "range-issuer-boundary": {
    symptom: /routing: merged issuer boundary/,
    what: "use an issuer separator in a bare subject as a principal boundary",
    planted: [{ file: "runtime/src/range-mutation.ts", was: 'subject.includes("|") || ', is: "" }],
  },
  "range-mutation-copy": {
    symptom: /routing: replayed replacement copy/,
    what: "consult retained outcomes without checking the local publication",
    planted: [{ file: "runtime/src/range-owner.ts", was: " || local.copy !== pin.copy", is: " || (placement === null && local.copy !== pin.copy)" }],
  },
  "range-mutation-claims": {
    symptom: /routing: accepted different mutation claims/,
    what: "compare only the stable subject when receiving a mutation",
    planted: [{ file: "runtime/src/range-mutation.ts", was: "request.actor !== rangeIdentityId(identity)", is: "false" }],
  },
  "range-mutation-publication": {
    symptom: /routing: accepted different mutation publication/,
    what: "return retained results to a caller pinned to a different creation",
    planted: [{ file: "runtime/src/range-mutation.ts", was: "request.publication !== binding.stamp || ", is: "" }],
  },
  "range-directory-copy": {
    symptom: /routing: directory accepted different copy/,
    what: "read the first map with another publication's copy",
    planted: [{ file: "runtime/src/range-journal.ts", was: " || actual.copy !== pin.copy", is: "" }],
  },
  "range-query-publication": {
    symptom: /routing: accepted different query publication/,
    what: "drop the publication comparison on the receiver",
    planted: [{ file: "runtime/src/range-query.ts", was: "request.publication !== stamp || ", is: "" }],
  },
  "range-owner-copy": {
    symptom: /routing: served replacement copy/,
    what: "serve the first query on a replacement with the same name and epoch",
    planted: [{ file: "runtime/src/range-owner.ts", was: " || local.copy !== pin.copy", is: "" }],
  },
  "range-query-late": {
    symptom: /routing: changed root query/,
    what: "read the caller's query time after loading the map",
    planted: [{ file: "runtime/src/range-query.ts", was: "Object.freeze({ ...input, identity:", is: "Object.assign(input, { identity:" }],
  },
  "range-query-token": {
    symptom: /routing: accepted wrong query token/,
    what: "accept a different token on the same query owner",
    planted: [{ file: "runtime/src/range-query.ts", was: "route.token !== token || ", is: "" }],
  },
  "range-query-identity": {
    symptom: /routing: accepted wrong query identity/,
    what: "admit a different verified identity on the query owner",
    planted: [{ file: "runtime/src/range-query.ts", was: "request.identity !== rangeIdentityId(identity)", is: "false" }],
  },
  "range-late-copy": {
    symptom: /routing: changed range invocation/,
    what: "use mutable request fields after awaiting the map",
    planted: [{ file: "runtime/src/range-dispatch.ts", was: "Object.freeze({ ...input })", is: "input" }],
  },
  "range-trust-token": {
    symptom: /routing: accepted wrong patch token/,
    what: "trust a token from the sender instead of the original arguments",
    planted: [{ file: "runtime/src/range-dispatch.ts", was: "{ ...request, token }, prior", is: "{ ...request, token: route.token }, prior" }],
  },
  "range-other-generation": {
    symptom: /routing: accepted wrong patch generation/,
    what: "accept a request from a different tenant generation",
    planted: [{ file: "runtime/src/range-dispatch.ts", was: "route.generation !== request.generation) return", is: "false) return" }],
  },
  "range-early-expiry": {
    symptom: /routing: premature range expiry/,
    what: "ignore a live result in the preceding week",
    planted: [{ file: "server/src/range-retry.ts", was: "read: pair.filter(n => live.includes(n))", is: "read: pair.filter(n => n === current)" }],
  },
  "range-stale-outcome": {
    symptom: /routing: stale range outcome/,
    what: "read an expired result before physical rotation",
    planted: [{ file: "server/src/range-retry.ts", was: "read: pair.filter(n => live.includes(n))", is: "read: pair" }],
  },
  "range-incomplete-pair": {
    symptom: /routing: incomplete range outcome pair/,
    what: "omit the empty predecessor when replacing both generations after idle",
    planted: [{ file: "server/src/range-retry.ts", was: "create: live.filter(n => !pair.includes(n))", is: "create: live.filter(n => n === current && !pair.includes(n))" }],
  },
  "range-change-answer": {
    symptom: /routing: wrong first range answer/,
    what: "return different bytes on the first delivery than on replay",
    planted: [{ file: "runtime/src/ranges.ts", was: "return result;", is: 'return result + " ";' }],
  },
  "range-drop-outcome": {
    symptom: /routing: missing durable range outcome/,
    what: "commit the effect without storing its result",
    planted: [{ file: "runtime/src/ranges.ts", was: "turn.insert({ ...key, result }) !== true", is: "false" }],
  },
  "range-ignore-outcome": {
    symptom: /routing: duplicate range effect/,
    what: "run the same mutation after losing its committed reply",
    planted: [{ file: "runtime/src/range-outcomes.ts", was: "return found;", is: "return null;" }],
  },
  "range-forward-first": {
    symptom: /routing: consulted placement before replay/,
    what: "resolve the new location before checking a committed decision",
    planted: [{ file: "server/src/range-retry.ts", was: "if (stored !== null) {", is: "if (stored !== null && local()) {" }],
  },
  "range-ignore-frozen": {
    symptom: /routing: missed frozen result/,
    what: "treat a frozen outcome as a miss after activation",
    planted: [{ file: "server/src/range-retry.ts", was: 'prior === "fresh" ? null : prior.result', is: "null" }],
  },
  "issuer-skip-pin": {
    symptom: /routing: delivery before committed pin/,
    what: "deliver directly from the preparation reply without a committed pin",
    planted: [{ file: "server/src/range-creation.ts", was: "decision = await decide(offer);",
      is: 'decision = { phase: "pinned", target: offer.scope };' }],
  },
  "issuer-repeat-preparation": {
    symptom: /routing: requested preparation after pin/,
    what: "ask the bucket for another preparation after the decision is durable",
    planted: [{ file: "server/src/range-creation.ts", was: 'if (decision?.phase === "open")',
      is: 'if (decision?.phase === "open" || decision?.phase === "pinned")' }],
  },
  "issuer-first-send": {
    symptom: /routing: sent before durable pin/,
    what: "send to a verified bucket before committing the external decision",
    planted: [{ file: "server/src/range-creation.ts", was: 'if (!slot || slot.phase !== "pinned"',
      is: 'if (slot?.phase === "open") return proof.inventory; if (!slot || slot.phase !== "pinned"' }],
  },
  "issuer-old-writers": {
    symptom: /routing: issuer pinned without authority/,
    what: "ignore old writers at the initial pin",
    planted: [{ file: "server/src/range-creation.ts", was: "proof.writersExcluded !== true || ", is: "" }],
  },
  "issuer-other-kind": {
    symptom: /routing: issuer accepted foreign receipt/,
    what: "mark a different kind's activation as complete",
    planted: [{ file: "server/src/range-creation.ts", was: " || !sameScope(slot.target, reply.scope)", is: "" }],
  },
  "wrong-first-owner": {
    symptom: /routing: wrong first owner/,
    what: "send the first stage to another physical owner",
    planted: [{ file: "runtime/src/range-provision.ts", was: "generation: 1, owner: 1", is: "generation: 1, owner: 2" }],
  },
  "late-stage-reply": {
    symptom: /routing: accepted stale stage reply/,
    what: "allow a duplicate stage response to stand in for activation",
    planted: [{ file: "runtime/src/range-provision.ts", was: "if (!next || next === j)", is: "if (!next)" }],
  },
  "reopen-root": {
    symptom: /routing: replacement root reopened bucket/,
    what: "a replacement root can reopen a closed bucket on the original pin",
    planted: [{ file: "runtime/src/directory.ts", was: ' || (!!this.rangeKinds && ans.dirDoId !== this.meta("root_do_id"))', is: "" }],
  },
  "ordinary-report": {
    symptom: /routing: unsafe ordinary report$/,
    what: "a newer ordinary report overwrites split metadata",
    planted: [{ file: "runtime/src/directory.ts", was: "if (this.rangeKinds && !this.ordinaryNames([a.shard], [], true)) return null;", is: "" }],
  },
  "ordinary-batch": {
    symptom: /routing: unsafe ordinary batch/,
    what: "an import checks only the first name",
    planted: [{ file: "runtime/src/directory.ts", was: "this.ordinaryNames(a.rows.map(r => r.shard), acks)", is: "this.ordinaryNames(a.rows.slice(0, 1).map(r => r.shard), acks)" }],
  },
  "ordinary-marker": {
    symptom: /routing: missing ordinary marker/,
    what: "an ordinary first writer omits both markers",
    planted: [{ file: "runtime/src/directory.ts", was: "for (const ordinary of insert) insertCatalogCopies(this.db, { ordinary });", is: "" }],
  },
  "other-claim-root": {
    symptom: /routing: claim under another root/,
    what: "a first claim accepts a different root with the same layout",
    planted: [{ file: "runtime/src/directory.ts", was: "if (!this.sameOpenRoot(acks)) return false;", is: "" }],
  },
  "early-claim-check": {
    symptom: /routing: ignored permit loss during occupancy/,
    what: "the bucket reuses the claim decision made before occupancy",
    planted: [{ file: "runtime/src/directory.ts", was: "const decision = decide();", is: "const decision = before;" }],
  },
  "skip-claim-group": {
    symptom: /routing: claim lost group/,
    what: "a cold claim leaves out its local occupancy record",
    planted: [{ file: "runtime/src/directory.ts", was: "this.holdKinds([kind], now);\n      if (!this.upsert", is: "if (!this.upsert" }],
  },
  "inventory-occupancy": {
    symptom: /routing: inventory accepted hidden hold/,
    what: "ignore a bucket hold lost from the root's listing",
    planted: [{ file: "runtime/src/range-inventory.ts", was: "page.held && !occupied.get(pin.kind)!.has(pin.bucket)", is: "false" }],
  },
  "inventory-root": {
    symptom: /routing: inventory accepted replacement root/,
    what: "read occupancy from another root lifetime",
    planted: [{ file: "runtime/src/range-inventory.ts", was: "snapshot.id !== id || ", is: "" }],
  },
  "inventory-bucket-root": {
    symptom: /routing: inventory accepted stale bucket root/,
    what: "skip the bucket's remembered root on an empty page",
    planted: [{ file: "runtime/src/range-inventory.ts", was: "page.root !== id || ", is: "" }],
  },
  "inventory-missing": {
    symptom: /routing: inventory accepted missing tenant/,
    what: "finish the catalog check without finding every published tenant",
    planted: [{ file: "runtime/src/range-inventory.ts", was: "if (pending.size)", is: "if (false)" }],
  },
  "inventory-rival": {
    symptom: /routing: inventory accepted rival claim/,
    what: "accept another creator of the same shard and schema",
    planted: [{ file: "runtime/src/range-inventory.ts", was: " || row.id !== expected.id", is: "" }],
  },
  "inventory-copy": {
    symptom: /routing: inventory accepted rival copy/,
    what: "check only the claim identity and ignore a different reservation",
    planted: [{ file: "runtime/src/range-catalog.ts", was: "a.id !== b.id || ", is: "" }],
  },
  "unheld-claim": {
    symptom: /routing: grant without occupancy/,
    what: "a registration proceeds without the held group",
    planted: [{ file: "runtime/src/directory.ts", was: 'if (decision === "replay") return held;', is: 'if (decision === "replay") return true;' }],
  },
  "skip-reservation-write": {
    symptom: /routing: wrong stored catalog copies/,
    what: "the claim commits just the first identity",
    planted: [{ file: "runtime/src/range-catalog.ts", was: "for (const table of tables)\n    db.sql.exec", is: "for (const table of tables.slice(0, 1))\n    db.sql.exec" }],
  },
  "skip-catalog-debt": {
    symptom: /routing: wrong catalog accounting/,
    what: "the bucket forgets the aggregate update on first creation",
    planted: [{ file: "runtime/src/directory.ts", was: "insertCatalogCopies(this.db, j);\n      this.markAggregates(now);", is: "insertCatalogCopies(this.db, j);" }],
  },
  "infer-registration": {
    symptom: /routing: inferred missing registration/,
    what: "a surviving claim substitutes for a missing registration",
    planted: [{ file: "server/src/range-creation.ts", was: 'if ((row === "absent") !== (claim === null)) return null;', is: "" }],
  },
  "malformed-registration": {
    symptom: /routing: accepted malformed registration/,
    what: "the projection treats an ambiguous registration as present",
    planted: [{ file: "server/src/range-creation.ts", was: 'if (row !== "present" && row !== "absent") return null;', is: "" }],
  },
  "ordinary-half": {
    symptom: /routing: wrong ordinary reservation/,
    what: "ordinary replay ignores the reservation",
    planted: [{ file: "server/src/range-creation.ts", was: ' && pair.reservation === "ordinary"', is: "" }],
  },
  "skip-bucket-history": {
    symptom: /routing: ignored bucket guard history/,
    what: "a claim trusts the bucket boot report without rereading durable guard history",
    planted: [{ file: "runtime/src/range-enrollment.ts", was: " || isSavedHalfway(db.sql)", is: "" }],
  },
  "partial-permit": {
    symptom: /routing: accepted incomplete enrollment/,
    what: "preparation replay accepts a missing activation record",
    planted: [{ file: "runtime/src/range-enrollment.ts", was: 'if (prepared !== meta.has(key)) throw new Error("Incomplete range enrollment");',
      is: 'if (prepared !== meta.has(key)) return { local, prepared, enabled: false, identity: null };' }],
  },
  "early-permit": {
    symptom: /routing: pending permit used/,
    what: "a prepared bucket admits a kind before activation",
    planted: [{ file: "runtime/src/range-enrollment.ts", was: "return enabled ? local : null;", is: "return local;" }],
  },
  "repin": {
    symptom: /routing: repinned replacement bucket/,
    what: "a delayed enable message adopts the local storage UUID",
    planted: [{ file: "server/src/range-creation.ts", was: "sameScope(local, target)", is: "true" }],
  },
  "ignore-legacy": {
    symptom: /routing: ignored legacy storage/,
    what: "a legacy object with uncatalogued data is treated as pristine",
    planted: [{ file: "runtime/src/range-journal.ts", was: 'if (db.exec("SELECT 1 FROM sqlite_master LIMIT 1").rows.length) return null;', is: "" }],
  },
  "stale-bucket": {
    symptom: /routing: grant after bucket reset/,
    what: "an enrollment survives replacement of the bucket storage",
    planted: [{ file: "server/src/range-creation.ts", was: "local.storage === other.storage &&", is: "" }],
  },
  "missing-reservation": {
    symptom: /routing: repaired a missing catalog half/,
    what: "a missing registration is treated as a free name",
    planted: [{ file: "server/src/range-creation.ts", was: "registration === null && reservation === null", is: "registration === null" }],
  },
  "serve-stage": {
    symptom: /routing: unexpected initial owner admission/,
    what: "an owner begins serving before activation",
    planted: [{ file: "server/src/range-creation.ts", was: 'copy: value, state: "staging"', is: 'copy: value, state: "serving"' }],
  },
  "reuse-owner": {
    symptom: /routing: reactivated replacement storage/,
    what: "a delayed activation admits a new copy after storage loss",
    planted: [{ file: "server/src/range-creation.ts", was: "if (before.copy !== copy) return null;", is: "" }],
  },
  "skip-claim": {
    symptom: /routing: staged before catalog admission/,
    what: "an owner reply bypasses catalog admission",
    planted: [{ file: "server/src/range-creation.ts", was: 'if (j.phase === "claim" || !uuid(ack.copy))', is: 'if (!uuid(ack.copy))' },
      { file: "server/src/range-creation.ts", was: '&& j.phase === "stage"', is: '&& j.phase !== "published"' }],
  },
  "wrong-copy": {
    symptom: /routing: activated another owner copy/,
    what: "a different storage copy publishes the initial map",
    planted: [{ file: "server/src/range-creation.ts", was: "if (j.copy !== ack.copy) return null;", is: "" }],
  },
  "early-split": {
    symptom: /routing: premature rate split/,
    what: "four hot minutes suffice for a rate split",
    planted: [{ file: "server/src/range-signals.ts", was: "const HOT = 5;", is: "const HOT = 4;" }],
  },
  "early-merge": {
    symptom: /routing: premature cold merge/,
    what: "a pair can merge one minute before a full cold day",
    planted: [{ file: "server/src/range-signals.ts", was: "const COLD = 24 * 60;", is: "const COLD = 1439;" }],
  },
  "range-sparse-sliver": {
    symptom: /routing: sparse cut missed a better boundary/,
    what: "cut at the first right token even when it leaves an avoidable sliver",
    planted: [{ ...sparseCut, is: "const cut = firstRight;" }],
  },
  "range-sparse-tie": {
    symptom: /routing: sparse cut chose the smaller tied boundary/,
    what: "round a half-integer midpoint down when both middle cuts are legal",
    planted: [{ file: "server/src/range-signals.ts", was: "Math.ceil((entry.lo + entry.hi) / 2)", is: "Math.floor((entry.lo + entry.hi) / 2)" }],
  },
  "range-sparse-side": {
    symptom: /routing: sparse cut changed weighted sides/,
    what: "use the midpoint whenever there is a gap, even across a weighted token",
    planted: [{ ...sparseCut, is: "const cut = firstRight === lastLeft + 1 ? firstRight : middle;" }],
  },
  "caught-sql": {
    symptom: /routing: caught SQL committed rows/,
    what: "a caught SQL refusal no longer aborts the range mutation",
    planted: [{ file: "server/src/range-sql.ts", was: "if (this.failed) this.refuse(this.failed, true);", is: "" }],
  },
  "deferred-sql": {
    symptom: /routing: caught SQL committed rows in getter/,
    what: "the mutation hands a getter to the encoder after checking for SQL",
    planted: [{ file: "server/src/engine.ts", was: "if (st.tx.rangeSql) value = st.tx.rangeSql.answer(fnName, value);", is: "" }],
  },
  "replay-sql": {
    symptom: /routing: caught SQL committed rows in batch/,
    what: "a batch retries a refused mutation with a fresh random stream",
    planted: [{ file: "server/src/engine.ts", was: "if (this.rangeEngine && items.length > 1)", is: "if (false)" }],
  },
  "nonlocal-point": {
    symptom: /routing: nonlocal point did not abort/,
    what: "the point guard lets an out-of-interval id through",
    planted: [{ file: "server/src/range-access.ts", was: "token < this.interval.lo || token >= this.interval.hi", is: "false" }],
  },
  "range-group-replay": {
    symptom: /routing: fixed child replay rejected: Inconsistent initial child placement/,
    what: "recheck fixed child placement in admission before looking up a retained result",
    planted: [{ file: "runtime/src/range-dispatch.ts", was: "admit: () => turn.admit?.(args),",
      is: 'admit: () => { turn.admit?.(args); if (definition[3] === "fixed-groups") turn.local(point); },' }],
  },
  "range-group-bounds": {
    symptom: /routing: accepted remote fixed child mutation/,
    what: "omit the fixed interval on a fresh mutation while still checking the forward",
    planted: [{ file: "runtime/src/range-mutation.ts", was: "point, route.token, route);", is: "point, route.token);" }],
  },
  "range-group-query": {
    symptom: /routing: ignored fixed child proof on query/,
    what: "admit a fixed child query without checking the first point",
    planted: [{ file: "runtime/src/range-query.ts", was: 'if (mode === "fixed-groups") checkInitialPoint(db, app.schema.manifest, point, token, route);', is: "" }],
  },
  "range-group-write": {
    symptom: /routing: ignored fixed child proof on mutation/,
    what: "admit a fresh fixed child mutation without checking the first point",
    planted: [{ file: "runtime/src/range-mutation.ts", was: 'else if (binding.mode === "groups") checkInitialPoint(db, app.schema.manifest, point, route.token, route);', is: "" }],
  },
  "range-group-forward": {
    symptom: /routing: accepted remote fixed child forward/,
    what: "admit a first point whose consistent forward leaves the fixed interval",
    planted: [{ file: "server/src/range-groups.ts", was: 'if (bounds && proof.kind === "forward" && (proof.token < bounds.lo || proof.token >= bounds.hi))', is: "if (false)" }],
  },
  "range-child-miss": {
    symptom: /routing: remote child locator answered locally/,
    what: "an out-of-interval locator can return a local miss",
    planted: [{ file: "server/src/range-access.ts", was: "this.token(locator);", is: "" }],
  },
  "range-child-caught": {
    symptom: /routing: wrong static group or partial effect/,
    what: "a caught group refusal allows an earlier reattachment to commit",
    planted: [{ file: "server/src/range-access.ts", was: "if (this.failure) this.refuse(this.failure, true);", is: "if (this.failure && !this.grouped) this.refuse(this.failure, true);" }],
  },
  "range-child-proof": {
    symptom: /routing: accepted contradictory child placement/,
    what: "a fixed interval accepts a child despite contradictory evidence",
    planted: [{ file: "server/src/range-access.ts", was: 'if (proof.kind === "unknown") this.refuse("child placement");', is: "" }],
  },
  "range-child-remote": {
    symptom: /routing: accepted remote child assignment/,
    what: "a local locator authorizes a remote assignment",
    planted: [{ file: "server/src/range-access.ts", was: 'if (proof.kind === "forward") this.token(proof.token);', is: "" }],
  },
  "leave-descendant": {
    symptom: /routing: wrong stored group or forward/,
    what: "a reattached parent leaves its descendants at the old token",
    planted: [{ file: "server/src/range-groups.ts", was: "if (row._token === token) continue;", is: "continue;" }],
  },
  "lost-delete": {
    symptom: /routing: wrong stored group or forward/,
    what: "a forwarded deletion leaves a live placement",
    planted: [{ file: "server/src/range-groups.ts", was: "SET deleted = 1 WHERE", is: "SET deleted = 0 WHERE" }],
  },
  "stored-token": {
    symptom: /routing: wrong stored root or token/,
    what: "the engine writes a different root token to the index",
    planted: [{ file: "server/src/engine.ts", was: '["_token", groupToken(doc._id)]', is: '["_token", groupToken(doc._id) ^ 1]' }],
  },
  "hint-miss": {
    symptom: /routing: point read returned false absence/,
    what: "a stale placement hint returns absence without checking the locator",
    planted: [{ file: "server/src/range-point.ts", was: 'if (source === "hint") {', is: 'if (source === "hint") { if (proof.kind === "missing") return { ok: true, value: null };' }],
  },
  "argument-order": {
    symptom: /routing: argument order changed the initial locator/,
    what: "a request routes by caller key order instead of the declaration",
    planted: [{ file: "server/src/range-arguments.ts", was: "Object.keys(shape.fields)", is: "Object.keys(fields)" }],
  },
  "child-token": {
    symptom: /routing: child locator differs from assigned parent token/,
    what: "a child encodes the wrong low bit of the assigned parent token",
    planted: [{ file: "server/src/range-ids.ts", was: "(token & 1) << 4", is: "((token ^ 1) & 1) << 4" }],
  },
  "root-outside": {
    symptom: /routing: wrong root candidate/,
    what: "a root accepts the first candidate even outside the request's owner",
    planted: [{ file: "server/src/range-ids.ts", was: "lo <= token && token < hi", is: "true" }],
  },
  "root-narrow-token": {
    symptom: /routing: wrong root candidate in range narrow root/,
    what: "after a miss the byte hash gives the next token on a 64-token interval",
    planted: [{ file: "server/src/range-ids.ts", was: "const token = murmur3x86_32(bytes) >>> 16;",
      is: "const token = ((murmur3x86_32(bytes) >>> 16) + Number(hi - lo === 64)) & 65535;" }],
  },
  "skip-owner": {
    symptom: /routing: stale range entered the handler/,
    what: "an object serves a stale route without checking its durable binding",
    planted: [{ file: "runtime/src/ranges.ts", was: "!admitsRange(JSON.parse(raw) as RangeBinding, route)", is: "false" }],
  },
  "skip-epoch": {
    symptom: /^routing: stale range (?:replayed a frozen hit|entered the handler)$/,
    what: "a range ignores a change of epoch with unchanged boundaries",
    planted: [{ file: "server/src/range-map.ts", was: "local.epoch === ask.epoch &&", is: "" }],
  },
  "detached-retry": {
    symptom: /unhandled rejection: detached range retry/,
    what: "a rejected background task during routing escapes its seed",
    // A stable reason, independent of the worker process's stack. Run in the CLI, which owns rejection handling.
    planted: [{ file: "runtime/src/ranges.ts", was: "const refresh = this.cache.lookup", is: 'void Promise.reject("detached range retry"); const refresh = this.cache.lookup' }],
  },
  "change-retry": {
    symptom: /routing: range dispatch changed the operation/,
    what: "the Worker dispatches a different request after WrongRange",
    planted: [{ file: "runtime/src/ranges.ts", was: "send(rangeOwnerName(retry), retry, input)", is: 'send(rangeOwnerName(retry), retry, input + "x")' }],
  },
  "drop-pending": {
    symptom: /mutations without an answer/,
    what: "a restart discards stored calls",
    planted: [{ file: client, was: "restored = await this.storage.load();", is: "for (const row of await this.storage.load()) await this.storage.remove(row.mid); restored = [];" }],
  },
  "drop-answer": {
    symptom: /mutations without an answer/,
    what: "the client removes a restored call but never reports its success",
    planted: [{ file: client, was: "resolve: (value) => this.options.onRestoredMutationResult?.(record, { ok: true, value }),", is: "resolve: () => {}," }],
  },
  "reject-valid": {
    symptom: /unexpected rejection/,
    what: "a valid transaction after the first in a batch is rejected",
    planted: [{ file: shard, was: "args: batch[i]!.args, ctx: batch[i]!.ctx", is: 'args: i && batch[i]!.fn === "app:txn" ? { ...batch[i]!.args, fail: true } : batch[i]!.args, ctx: batch[i]!.ctx' }],
  },
  "batch-dedup": {
    symptom: /ran twice/,
    what: "two requests with the same id both run in one group commit",
    planted: [{ file: shard, was: "firstByKey.set(k, i);", is: "" }],
  },
  "no-dedup": {
    symptom: /ran twice/,
    what: "a mutation that comes again runs again",
    planted: [{ file: shard, was: "private dedupLookup(identity: string, clientId: string, mid: string): string | null {", is: "private dedupLookup(identity: string, clientId: string, mid: string): string | null {\n    if (Date.now() > 0) return null;" }],
  },
  "missed-publish": {
    symptom: /never came to/,
    what: "subscriptions hear of a commit's first change only",
    planted: [{ file: shard, was: "this.publish(this.version, changes, mids);", is: "this.publish(this.version, changes.slice(0, 1), mids);" }],
  },
  "stale-resume": {
    symptom: /never came to/,
    what: "a client that comes back is told that nothing changed, whatever did",
    planted: [{ file: shard, was: "const unchanged = changes !== null && !this.engine.matches(readSet, changes);", is: "const unchanged = changes !== null;" }],
  },
  "late-job": {
    symptom: /ran twice/,
    what: "a completed job runs again five minutes later",
    planted: [{ file: shard, was: "SET state = 'success', dedup_key = NULL, run_at = ?, updated_at = ?, attempts = attempts + 1", is: "SET state = 'pending', dedup_key = NULL, run_at = ? + 300000, updated_at = ?, attempts = attempts + 1" }],
  },
  "lost-alarm": {
    symptom: /never ran/,
    what: "a commit that schedules a job sets no alarm for it",
    planted: [{ file: shard, was: "if (jobs.length + cancelled.length > 0 || files ||", is: "if (files ||" }],
  },
  "lost-outcome": {
    symptom: /ran twice/,
    what: "an outcome that nobody acknowledged goes with its slot of the change log",
    planted: [{ file: shard, was: "if (e && e[4] !== 1) this.spill(e, now);", is: "" }],
  },
  "log-gap": {
    symptom: /never came to/,
    what: "a resume from before the change log's start is answered from what the log still has",
    planted: [
      { file: shard, was: "if (this.version - version > ringSize(this.cfg)) return null;", is: "" },
      { file: shard, was: "if (rows.length !== this.version - version) return null;", is: "" },
    ],
  },
  "no-output-gate": {
    symptom: /never ran|receipt is lost|no serial order|is lost/,
    what: "an answer leaves before its writes are durable",
    noOutputGate: true,
  },
};
