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

The documents are synthetic: their text repeats more than real text, so real files are larger.
