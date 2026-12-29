# Where index keys live, and what they hold (#212, #213, #214)

Plain SQL without the engine: it compares layouts, not implementations. The design is [key-format-4.md](../../design/key-format-4.md). Take the heavy lock first (`AGENTS.md`).

## Bytes

The fixture of `bench:storage`: 50,000 documents, 14 indexes, 12 led by the shard key (32 characters). `node:sqlite`, 4 KiB pages. "Used" leaves out the empty space of pages. "Insert" is SQLite's time and the key's encoding.

```
node --conditions=@freecorps/ember-source --experimental-transform-types --no-warnings docs/spikes/index-storage/bytes.ts

today: column + index                        3692.5 B/doc  row   2056.1  keys   1636.4  used   3091.7  2.71 M in 10 GB  insert 28.1 µs
column + index, rowid tiebreak               2160.8 B/doc  row   1214.4  keys    946.4  used   1864.8  4.63 M in 10 GB  insert 19.0 µs
column + index, rowid, elided                1150.2 B/doc  row    679.7  keys    470.5  used   1039.2  8.69 M in 10 GB  insert 15.2 µs
same, and no index on the shard key alone    1133.7 B/doc  row    679.2  keys    454.5  used   1024.1  8.82 M in 10 GB  insert 14.8 µs
a table per index, rowid                     1337.7 B/doc  row    391.2  keys    946.4  used   1204.2  7.48 M in 10 GB  insert 23.5 µs
a table per index, rowid, elided              861.8 B/doc  row    391.2  keys    470.5  used    792.1  11.60 M in 10 GB  insert 19.3 µs
one key table per table, rowid               1356.2 B/doc  row    391.2  keys    964.9  used   1228.8  7.37 M in 10 GB  insert 25.2 µs
one key table per table, rowid, elided        889.9 B/doc  row    391.2  keys    498.6  used    816.8  11.24 M in 10 GB  insert 20.6 µs
native columns (order not right)             1272.4 B/doc  row    391.2  keys    881.1  used   1152.6  7.86 M in 10 GB  insert 14.7 µs
native columns, elided (order not right)      861.8 B/doc  row    391.2  keys    470.5  used    788.4  11.60 M in 10 GB  insert 11.6 µs
```

"Native columns" are indexes on the typed columns. Their order is not ours for int64, NaN, -0, infinities, unions and nested paths: their bytes are a floor, not an option as it stands.

## Billed rows and time

Durable Object SQLite in workerd (Miniflare): 20,000 rows of 300 bytes, 10 indexes with keys of 24 bytes. `rowsRead` and `rowsWritten` are the cursor's counters, per operation. `column` is a key column with an index, `tables` a `WITHOUT ROWID` table per index, `one` a single key table.

```
bun docs/spikes/index-storage/rows.ts

column (941 B/doc)
  insert: read 1.0, written 11.0, 39.7 µs
  page of 50: read 49.8, written 0.0, 56.4 µs
  page of 50: read 49.8, written 0.0, 55.4 µs
  patch, 4 keys: read 1.0, written 5.0, 23.2 µs
  delete: read 1.0, written 1.0, 47.0 µs
tables (671 B/doc)
  insert: read 1.0, written 11.0, 55.9 µs
  page of 50: read 99.5, written 0.0, 53.7 µs
  page of 50: read 99.5, written 0.0, 52.8 µs
  patch, 4 keys: read 5.0, written 5.0, 32.6 µs
  delete: read 11.0, written 11.0, 72.1 µs
one (690 B/doc)
  insert: read 1.0, written 11.0, 106.0 µs
  page of 50: read 99.5, written 0.0, 54.7 µs
  page of 50: read 99.5, written 0.0, 53.6 µs
  patch, 4 keys: read 5.0, written 5.0, 35.0 µs
  delete: read 11.0, written 11.0, 75.1 µs
page of 50 inside a group of equal keys, one: read 5175.0, 289.3 µs
page of 50 inside a group of equal keys, split: read 50.0, 30.0 µs
```

The last two lines: `one` is `(key, rowid) > (?, ?)` and `split` is the group's end and then the rest. SQLite seeks by the key only in the first, and reads the group from its start.

One run on a laptop. The bytes and the row counts come out the same each time; the times moved by up to 4% over three runs.
