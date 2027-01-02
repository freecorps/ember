// Explicit first creation only (#225). The caller authorizes the tenant, pins the
// deployment across retries and excludes old writers. No lookup invokes this.
import { advanceCreation, bucketOf, canEnableCatalog, validCatalogScope,
  type CatalogScope, type CreationAck, type CreationJournal, type LegacyProbe, type RangeMap } from "@freecorps/ember-server";
import { refuse, type DirAnswer, type DirRefusal } from "./directory.ts";
import { acknowledgeCreation, beginCreation, readPublishedRange } from "./range-journal.ts";
import { rangeOwnerName } from "./ranges.ts";
import type { DoSqlDriver } from "./sql-driver.ts";

export interface CreationTransport {
  probe(name: string, scope: CatalogScope, request: CreationJournal): Promise<LegacyProbe | null>;
  claim(bucket: number, request: CreationJournal, probe: LegacyProbe): Promise<CreationAck | DirRefusal>;
  owner(name: string, request: CreationJournal): Promise<CreationAck>;
}

/** Each outgoing call follows a committed directory turn. A lost reply stops
 * this attempt. An explicit retry starts at the durable phase, even if a
 * concurrent creator advanced it while we were waiting. */
export async function provisionRange(db: DoSqlDriver, name: string | undefined, shard: string,
  local: CatalogScope, io: CreationTransport, fresh?: () => string): Promise<DirAnswer<{ map: RangeMap; publication: CreationJournal }>> {
  const pin = { ...local };
  if (!validCatalogScope(pin) || !shard.startsWith(pin.kind + ":") || bucketOf(shard, pin.n) !== pin.bucket)
    throw new Error("Wrong range creation scope");
  let j = beginCreation(db, name, shard, pin.schema, fresh);
  while (j.phase !== "published") {
    let ack: CreationAck;
    if (j.phase === "claim") {
      const probe = await io.probe(shard, { ...pin }, { ...j });
      if (!probe || !canEnableCatalog(pin, pin, probe.scope))
        return refuse("DirectoryMismatch", "legacy-probe", "Cannot confirm a pristine legacy shard");
      const reply = await io.claim(pin.bucket, { ...j }, probe);
      if (!reply.ok) return { ...reply };
      ack = reply;
    } else {
      const home = rangeOwnerName({ shard, generation: 1, owner: 1 });
      ack = await io.owner(home, { ...j });
    }
    // The durable turn tolerates duplicates. The response must also advance
    // the exact request we sent, never a different step or another creation.
    const next = advanceCreation(j, ack);
    if (!next || next === j) throw new Error("Unexpected range creation reply");
    j = acknowledgeCreation(db, name, ack);
  }
  return { ok: true, map: readPublishedRange(db, name, j), publication: j };
}
