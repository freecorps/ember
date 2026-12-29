# What an archived document costs, and what it frees (#215)

Evidence for [docs/design/cold-tier.md](../../design/cold-tier.md) §5. `segments.ts` writes the 50,000 documents of `bench/megatenant`'s storage benchmark with the real engine, packs them as gzip NDJSON in files of three sizes, and deletes some in batches.

```sh
bun --conditions=@freecorps/ember-source docs/spikes/cold-tier/segments.ts
```

Output on 2026-12-28 (Apple silicon laptop, Bun 1.4.2, `node:sqlite`; the bytes are deterministic, the times are not):

```
shard: 3692.5 bytes per document
500 rows: 534 bytes NDJSON, 164 gzip per document; object 82 KB; write 2.4 ms, read 0.9 ms
2000 rows: 534 bytes NDJSON, 163 gzip per document; object 326 KB; write 9.4 ms, read 3.5 ms
10000 rows: 534 bytes NDJSON, 163 gzip per document; object 1628 KB; write 46.5 ms, read 17.6 ms
delete 100 in one mutation: 1.8 ms, max 3.0 ms
delete 250 in one mutation: 4.3 ms, max 5.1 ms
delete 500 in one mutation: 8.4 ms, max 9.5 ms
```

## NDJSON, Parquet and Iceberg (#222)

`formats.mjs` packs the same 2,000 documents each way and reads them back, and commits 20 such files to an Iceberg table on a store in memory that counts. The libraries are no dependency of the repository: it runs in a folder of its own.

```sh
mkdir formats && cd formats && npm init -y
npm install --ignore-scripts hyparquet@1.35.3 hyparquet-writer@0.18.12 icebird@0.10.9 esbuild
(cd <repository> && bun --conditions=@freecorps/ember-source docs/spikes/cold-tier/formats-data.ts <this folder>/rows.ndjson)
cp <repository>/docs/spikes/cold-tier/formats.mjs . && node formats.mjs
```

Output on 2026-12-29 (AMD Ryzen 7 9800X3D, Windows 11, Node 26.14.0):

```
NDJSON, gzip (one file for any tables)         330036 B   165 a row   write 9.2 ms   read 3.2 ms
Parquet, snappy (a file for each table)        404061 B   202 a row   write 9.6 ms   read 3.3 ms
Parquet, gzip (a file for each table)          253738 B   127 a row   write 13.3 ms   read 3.5 ms
Iceberg, commit 1: 5 objects written, 2 reads, 28 ms with this read; all: 6 objects, data 405109 B, metadata 11915 B; to read 50 rows: 5 reads, 414456 B
Iceberg, commit 10: 5 objects written, 3 reads, 16 ms with this read; all: 42 objects, data 4016002 B, metadata 140975 B; to read 50 rows: 14 reads, 461663 B
Iceberg, commit 20: 5 objects written, 3 reads, 13 ms with this read; all: 82 objects, data 8034116 B, metadata 379485 B; to read 50 rows: 24 reads, 514143 B
hyparquet and hyparquet-writer: 121841 B minified, 36997 B gzip
icebird: create, append and read: 349487 B minified, 145605 B gzip
```

The documents are synthetic: their text repeats more than real text, so real files are larger.
