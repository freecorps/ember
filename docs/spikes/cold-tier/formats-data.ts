// The documents of `formats.mjs`: 20 files of 2,000 lines, as the mover writes them, of the table of `bench:storage`.
//
//   bun --conditions=@freecorps/ember-source docs/spikes/cold-tier/formats-data.ts <folder>/rows.ndjson
import { writeFileSync } from "node:fs";
import { storageData, TABLE } from "../../../bench/megatenant/storage-shape.ts";
import { encodeJson } from "../../../packages/values/src/index.ts";

const docs = [...storageData(50_000, 251).rows({ tables: [TABLE], check: true })].map((r) => r.doc as Record<string, unknown> & { _creationTime: number });
docs.sort((a, b) => a._creationTime - b._creationTime);
writeFileSync(process.argv[2]!, docs.slice(0, 40_000).map((d) => `${encodeJson([TABLE, d] as never)}\n`).join(""));
