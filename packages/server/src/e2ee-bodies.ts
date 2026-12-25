// The sealed bodies of an `.e2ee()` table (a `v.blob()` among its encrypted fields, docs/design/blob-fields.md §10). The
// client seals each body with a key of its own, which is inside the document's envelope; the sealed bytes are stored as any
// other body and the row has the reference. The server never opens either.
//
// So an envelope belongs to certain bodies, and a write that puts it beside others would leave a body that nobody can open:
// two clients edit one document, one replaces the body, the other changes the title and sends the envelope with the key of
// the old one. The envelope therefore names its bodies in clear (`bodies`: by field, the random id in the body's header), and
// each write that changes the envelope or a reference is checked here, in its transaction.

import { type E2eeEnvelope } from "./e2ee-envelope.ts";
import { E2EE_FIELD, type E2eeRefusal, type E2eeWritePlan } from "./e2ee.ts";
import { EmberError } from "./errors.ts";
import { CLEAR_BODY, type KnownBodies } from "./blobs.ts";

type Fields = Record<string, unknown>;
type Ref = { id: string; size: number };

/** What `EMBERF2` objects start with (`@freecorps/ember-e2ee/files`): magic (8), id (16), u32 chunk size, u64 size, key commitment (32). */
const MAGIC = "EMBERF2\0";
const HEADER = 68;
const TAG = 16;
const MIN_CHUNK = 1024;
const MAX_CHUNK = 1 << 20;

/** The id (base64url) in the header of a sealed body; undefined when `x` is no sealed body, or not of the length its header gives. */
export function sealedBodyId(x: unknown): string | undefined {
  if (!(x instanceof Uint8Array) || x.byteLength < HEADER) return undefined;
  for (let i = 0; i < MAGIC.length; i++) if (x[i] !== MAGIC.charCodeAt(i)) return undefined;
  const view = new DataView(x.buffer, x.byteOffset, HEADER);
  const chunk = view.getUint32(24);
  const size = view.getUint32(28) * 2 ** 32 + view.getUint32(32);
  if (chunk < MIN_CHUNK || chunk > MAX_CHUNK || x.byteLength !== HEADER + size + TAG * Math.max(1, Math.ceil(size / chunk))) return undefined;
  return btoa(String.fromCharCode(...x.subarray(8, 24))).replace(/\+/g, "-").replace(/\//g, "_").slice(0, 22);
}

const bodiesOf = (fields: Fields): Record<string, string> => (fields[E2EE_FIELD] as E2eeEnvelope | undefined)?.bodies ?? {};
const own = (o: Record<string, string>, k: string): string | undefined => (Object.hasOwn(o, k) ? o[k] : undefined);

/** The first of §10's three checks, on a document alone: the envelope names exactly the bodies the row refers to. What an import runs. */
export function namedBodies(plan: E2eeWritePlan, fields: Fields): E2eeRefusal | undefined {
  if (fields[E2EE_FIELD] === undefined) return undefined;
  const named = bodiesOf(fields);
  const odd = [...new Set([...plan.bodies.keys(), ...Object.keys(named)])].find((f) => (own(named, f) !== undefined) !== (plan.bodies.has(f) && fields[f] !== undefined));
  return odd === undefined ? undefined : { message: `e2ee: _e2ee.bodies and the v.blob() fields of the document differ (${odd})`, path: `${E2EE_FIELD}.bodies` };
}

/**
 * What a write says of the sealed bodies, when it brings an envelope: a covered field that is absent (or `undefined`) keeps the
 * document's reference, also in a `replace`, and `null` removes it (beside an envelope there is no `null`: it is inside).
 * `given`: the fields of the write, changed in place. Returns the references to keep.
 */
export function keptBodies(plan: E2eeWritePlan, given: Fields, before: Fields | undefined): Fields {
  const kept: Fields = {};
  if (given[E2EE_FIELD] === undefined) return kept;
  for (const [f, optional] of plan.bodies) {
    const was = before?.[f];
    if (given[f] === null) {
      if (!optional) throw new EmberError("ValidationError", `e2ee: ${f} of ${plan.table} is not optional, so its body cannot be removed`, { path: f });
      given[f] = undefined;
    } else if (given[f] === undefined) {
      delete given[f];
      if (was) kept[f] = was;
      // (A clear document that is encrypted: its `null` goes.)
      else if (was === null) given[f] = undefined;
    }
  }
  return kept;
}

/**
 * The three checks, on a document about to be written: `_e2ee.bodies` names exactly the bodies it refers to; new content is a
 * sealed body with the id named; a body that was there already (this document's, or one copied from another) has the id named,
 * as the documents this transaction read or wrote have it. Only for a write that changes the envelope or a reference: a row
 * whose names are wrong (an import) can still get another status. Every `.e2ee()` table comes here, also one without such a
 * field: a name there would be of no body, and an import refuses the document (`namedBodies`).
 *
 * `given`: what the write brought for each field, before its content became a reference.
 */
export function checkBodies(plan: E2eeWritePlan, id: string | undefined, before: Fields | undefined, given: Fields, after: Fields, known: KnownBodies): void {
  const env = after[E2EE_FIELD] as E2eeEnvelope | undefined;
  if (env === undefined || (!plan.bodies.size && env.bodies === undefined) || (before !== undefined && !changes(plan, before, after))) return;
  const named = bodiesOf(after);
  const invalid = (f: string, message: string) => new EmberError("ValidationError", `e2ee: ${f} of ${plan.table} ${message}`, { path: f });
  const unknown = Object.keys(named).find((f) => !plan.bodies.has(f));
  if (unknown !== undefined) throw invalid(unknown, "is named in _e2ee.bodies and is not an encrypted v.blob() field");
  const conflicts: string[] = [];
  for (const f of plan.bodies.keys()) {
    const fid = own(named, f);
    const x = given[f];
    if (typeof x === "string" || x instanceof Uint8Array || x instanceof ArrayBuffer) {
      const sealed = sealedBodyId(x instanceof ArrayBuffer ? new Uint8Array(x) : x);
      if (sealed === undefined) throw invalid(f, "takes a sealed body beside _e2ee (EMBERF2), not content in clear");
      if (sealed !== fid) throw invalid(f, "is not the body that _e2ee.bodies names");
    } else if (after[f] === undefined) {
      if (fid === undefined) continue;
      if (Object.hasOwn(given, f)) throw invalid(f, "is removed by the write and named in _e2ee.bodies");
      conflicts.push(f);
    } else if (fid === undefined || known.get((after[f] as Ref).id) !== fid) conflicts.push(f);
  }
  if (!conflicts.length) return;
  throw new EmberError(
    "E2eeBodyConflict",
    `e2ee: _e2ee does not hold the key of the body in ${conflicts.join(", ")} of ${plan.table}${id === undefined ? "" : ` ${id}`}: the body was replaced or removed since the client read it, or the call left the field out. ` +
      "Read again the document that the body comes from (for a copy, that other one) and send the call with its body as it is now; null removes it. Nothing was written",
    { table: plan.table, ...(id === undefined ? {} : { id }), fields: conflicts },
  );
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.byteLength === b.byteLength && a.every((x, i) => x === b[i]);
/** Whether the envelope or a reference is another one. (An envelope's `kc` and `iv` are new at each seal.) */
function changes(plan: E2eeWritePlan, before: Fields, after: Fields): boolean {
  const [was, is] = [before[E2EE_FIELD], after[E2EE_FIELD]] as [E2eeEnvelope | undefined, E2eeEnvelope];
  if (was !== is) {
    if (was === undefined || !sameBytes(was.kc, is.kc) || !sameBytes(was.iv, is.iv)) return true;
    const [a, b] = [was.bodies ?? {}, is.bodies ?? {}];
    if (Object.keys(a).length !== Object.keys(b).length || Object.keys(b).some((f) => own(a, f) !== b[f])) return true;
  }
  return [...plan.bodies.keys()].some((f) => (before[f] as Ref | undefined)?.id !== (after[f] as Ref | undefined)?.id);
}

/** What the reference at `path` of `doc` is to: a clear body, or of a `covered` field a sealed one, by its id ("": the envelope does not name it). */
export function bodyAt(doc: Fields, path: string, covered: ReadonlyMap<string, boolean> | undefined): string {
  if (doc[E2EE_FIELD] === undefined || !covered?.has(path)) return CLEAR_BODY;
  return own(bodiesOf(doc), path) ?? "";
}
