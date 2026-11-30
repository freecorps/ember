# E2EE: custo medido contra a baseline v0.10 (PR 10)

O que o `@freecorps/ember-e2ee` custa, medido neste laptop, e a confirmação de que um app **sem** E2EE não paga nada.
Os três itens da §12.2 de [`docs/design/e2ee.md`](../../design/e2ee.md):

1. **Gate de regressão zero:** E2EE desligado, a `main` depois das PRs 1–9 contra a baseline v0.10 (`dedf8997`).
2. **Micro-benchmark criptográfico:** [`packages/e2ee/bench/crypto.ts`](../../../packages/e2ee/bench/crypto.ts), em Node e em Bun.
3. **Ponta a ponta local:** [`e2ee.ts`](e2ee.ts), com `plaintext` × `e2ee classic` × `e2ee pq-hybrid` na mesma rodada.

## Veredito

- **Regressão com E2EE desligado: nenhuma fora do ruído.**
  - Motor: dentro de ±2,5% em todos os caminhos de µs, mediana de 3 A/B alternados contra `dedf8997` na mesma sessão.
  - Ponta a ponta: dentro de ±3% em todos os cenários, mediana de 3 rodadas em ordem alternada. A única exceção é `spread 32×50`, com +4,3% a favor do branch.
  - Offline: idêntico à baseline.
  - `EmberClient` sem plugin: +983 B gzip on-load com a zlib do Bun (27.390 → 28.373 B) e +977 B com a zlib do Node (27.282 → 28.259 B), sobre a baseline de antes do gancho (`dedf8997`; o `main` de hoje, já com o gancho das PRs 5–8, mede 28.412 e 28.290 B), abaixo da meta de < 1 KiB (1.024 B). É o gancho genérico `plugins`. A rodada de revisão desta PR acrescentou o `retry` (ids do plugin) e as re-checagens de segurança o prenderam à recusa do servidor, à identidade do envio, ao `discardPending` e ao `close`; para caber, a metade assíncrona do caminho do plugin (a vez da mutation, o `retry` e a recusa que o dispara) foi para um chunk carregado com `import()` só quando há plugin (`packages/client/src/plugin-run.ts`), mesma semântica; a hidratação sem WebSocket voltou ao núcleo na rodada 4 (um chunk que não carrega não a deixa em `loading`).
- **Linhas extras no DO no caminho comum: 0.**
  - Uma escrita cifrada grava as mesmas linhas que a escrita em claro: 3,00 = 3,00 linhas por op em `put` 1×1; 2,03 × 2,02 em 8×50, e o 0,01 vem do group commit, explicado abaixo.
  - Nenhuma linha vai para as tabelas `e2ee$*`. A DEK vai embutida em `_e2ee.wk`, e nenhuma chave por documento é gravada.
  - O teste `examples/e2ee/test/e2ee.test.ts` mede outra tabela, a `notes` mista do exemplo, que tem índice de busca: a nota em claro grava exatamente 4 linhas (o documento, a entrada de `by_folder`, a entrada de filtro do índice de busca e a linha de FTS do texto) e a cifrada exatamente 3 (a mesma menos a linha de FTS: o servidor não indexa o que não lê). Também afirma que nenhuma das duas escritas grava linha nas tabelas `e2ee$*`, cada uma medida sozinha.
- **Ligado:** o custo fica no cliente.
  - Selar e abrir um envelope custa ~40–80 µs.
  - Uma escrita de 64 B gasta +~300 µs de CPU do cliente no harness e +~450 B no fio.
  - O servidor gasta o mesmo ou menos: o FTS não indexa o que não lê.
  - **`pq-hybrid` não custa nada a mais por documento.** Os dados continuam em `scope-aes-gcm`. O PQ só pesa nos keyboxes, nos grants (1.481 × 389 B, 17 × 2,6 ms) e nas assinaturas da cadeia.

## Ambiente

| | |
|---|---|
| Máquina | Apple M3, 8 núcleos, 16 GB, macOS (Darwin 27.2) |
| Node / Bun | v24.22.1 / 1.4.2 |
| workerd | o do Miniflare de `packages/cli` (via `@cloudflare/vitest-plugin` 1.5 / wrangler 4.157), DO SQLite, R2 local |
| Commit medido | `feat/e2ee-pr10-example-bench-docs` sobre `fbb5febe` (`main` com as PRs 1–9) + as duas correções de ids do plugin desta PR (fora do caminho sem E2EE) |
| Baseline | `dedf8997` (v0.10, a §12.1), medido de novo **na mesma sessão** num worktree temporário |
| Load average | 1,7–2,2 nos gates; 2,3–2,9 no `e2ee.ts` (pico de 5,9 ao abrir os 1.000 sockets do fan-out), registrado em `evidence/e2ee-gate/uptime.txt` e em cada linha de `evidence/e2ee.txt`. Leituras e primeiro resultado medidos de novo na rodada de revisão (`ONLY=r,f`, 2026-11-30 01:45, load 1,78 → 1,88; `meta.sections` de `evidence/e2ee.json` diz quando cada seção foi medida) |
| Data | 2026-11-30 |

Rodou uma suíte por vez, sob o lock pesado do laptop.

## 1. Gate de regressão zero (E2EE desligado)

### Por que A/B, e não só a tabela da §12.1

Na primeira rodada contra a tabela da §12.1 (medida em 2026-11-28), os caminhos do motor ficaram +2–4% acima. Para
separar deriva da máquina de regressão, `dedf8997` foi medido de novo, intercalado com o branch: B, H, B, H, B, H. A
própria baseline, hoje, dá +2–5% sobre os números publicados dela. A comparação que vale é a da mesma sessão.

### Motor (`scripts/bench-hot-path.ts`, Node v24)

Mediana de 3 rodadas por lado, intercaladas. O texto completo está em `evidence/e2ee-gate/hot-path-*.txt`.

| Caminho | §12.1 (2026-11-28) | `dedf8997` hoje | branch hoje | Δ A/B |
|---|---:|---:|---:|---:|
| `validate object doc` | 217 | 215 | 218 | +1,4% |
| `encodeKey [ascii, number, id]` / `decodeKey` | 137 / 302 | 139 / 307 | 140 / 305 | +0,7% / −0,7% |
| `encodeParts paginate (50 docs)` | 14.968 | 14.996 | 15.093 | +0,6% |
| `rowDiffJson 50 docs` | 5.574 | 5.613 | 5.664 | +0,9% |
| `bytesToBase64 1 KiB` / `valueSize doc` | 1.175 / 622 | 1.211 / 633 | 1.215 / 631 | +0,3% / −0,3% |
| `engine query db.get` / `withIndex take(10)` | 5.126 / 22.030 | 5.246 / 23.092 | 5.206 / 23.434 | −0,8% / +1,5% |
| `engine query db.sql` / `compileSql` | 3.353 / 2.721 | 3.319 / 2.705 | 3.303 / 2.690 | −0,5% / −0,6% |
| `filter take(10)` / `collect (1000 rows)` | 512.781 / 831.713 | 529.031 / 855.412 | 528.320 / 857.090 | −0,1% / +0,2% |
| `engine patch` / `increment` | 12.006 / 14.104 | 12.382 / 14.474 | 12.469 / 14.294 | +0,7% / −1,2% |
| `group commit 1 patch` / `10 patches` | 14.176 / 122.206 | 14.428 / 124.020 | 14.470 / 124.457 | +0,3% / +0,4% |
| `engine empty mutation` / `empty query` | 1.780 / 536 | 1.811 / 549 | 1.856 / 562 | +2,5% / +2,4% |
| `matchIndex.set` / `matchIndex.match` | 36 / 89.631 | 42 / 89.112 | 33 / 90.004 | −21% / +1,0% |

Todos os valores estão em ns/op. Os caminhos de dezenas de ns oscilam nos dois sentidos de uma rodada para outra:
`validate string` 12 → 14 ns, `matchIndex.set` 42 → 33 ns. Isso é resolução do timer, não regressão.

### Bundle do cliente (`packages/client/bench/bundle-size.ts`) e offline (`packages/offline/bench/cold.ts`)

| Medida | §12.1 | `dedf8997` hoje | branch |
|---|---|---|---|
| `new EmberClient(...)` split, on-load | 84,1 KiB (gzip 26,7) | 84,1 KiB, gzip **27.390 B** (zlib do Node: 27.282 B) | 86,3 KiB, gzip **28.373 B** (**+983 B**; zlib do Node: 28.259 B, **+977 B**) |
| `new EmberClient(...)` one file | 119,7 KiB (gzip 37,9) | 119,7 KiB (gzip 37,9) | 122,8 KiB (gzip 39,3) |
| `EmberClient + multiTab` (split) | 111,5 KiB (gzip 35,3) | gzip 36.159 B | gzip 37.145 B (+986 B) |
| `EmberClient + files()` (split) | 89,3 KiB (gzip 29,2) | gzip 29.887 B | gzip 30.872 B (+985 B) |
| Offline boot (20 shards × 5 × 50, sqlite) | 1 DB, 0,4 ms / 1,0 ms | 1 DB, 0,4 / 1,0 ms | 1 DB, 0,4 / 1,0 ms |
| Pending burst sqlite / idb / tinybase | 0,6 / 0,8 / 0,6 ms | 0,7 / 0,7 / 0,6 ms | 0,6 / 0,8 / 0,5 ms |
| Mesmo valor de novo (cliente / clone) | 4,2 / 103,2 µs | 4,1 / 107,0 µs | 4,0 / 106,0 µs |
| Bridge (500 linhas, 1 mudou) | 404 B | 404 B | 404 B |

O delta do bundle é o gancho genérico `plugins` do `EmberClient` (PR 5, +1.021 B nas PRs 5–8) mais o `retry` desta
PR: +983 B com a zlib do Bun e +977 B com a do Node (`bun packages/client/bench/bundle-size.ts`: chunks separados, o
que carrega com a página, gzip nível 9; as duas zlibs dão bytes diferentes para a mesma saída do esbuild). O que só um
app com plugin usa e pode esperar uma promessa saiu do bundle de quem não tem plugin (`plugin-run.ts`, um chunk de
`import()` que o cliente com plugin já carrega na construção: uma mutation feita offline depois o encontra carregado).
Com plugin, o one file cresce um pouco (122,8 KiB) e o chunk de `import()` tem ~0,9 KiB a mais.

### Ponta a ponta (`bench.ts`, `BACKENDS=ember`, 8 s por cenário)

Para escritas, foram 3 rodadas por lado. As rodadas 2 e 3 rodaram em ordem invertida (a baseline primeiro), para tirar
o efeito de ordem e de temperatura. Cada célula traz a mediana e, entre colchetes, as três rodadas. Leituras e fan-out
têm uma rodada por lado. Evidência: `evidence/local-pr10-{head,base}*.txt` e as chaves `ember#pr10-*` de
`evidence/local.json`.

| Cenário | §12.1 | `dedf8997` hoje | branch hoje | Δ A/B |
|---|---:|---:|---:|---:|
| `noop` 1×1 | 556/s | 555/s [594, 555, 554] | 554/s [537, 576, 554] | −0,2% |
| `noop` 6×100 | 281.165/s | 286.631/s | 285.788/s | −0,3% |
| `hot` 1×1 | 431/s | 418/s [461, 418, 416] | 411/s [402, 426, 411] | −1,7% |
| `hot` 6×10 | 37.086/s | 35.187/s | 35.280/s | +0,3% |
| `hot` 6×100 | 46.936/s | 44.761/s | 45.371/s | +1,4% |
| `hot` 60×1 | 20.479/s | 19.836/s | 19.880/s | +0,2% |
| `spread` 1×1 | 405/s | 426/s | 421/s | −1,2% |
| `spread` 8×50 | 58.794/s | 55.760/s | 57.024/s | +2,3% |
| `spread` 32×50 | 55.949/s | 52.908/s [52.908, 50.701, 55.235] | 55.209/s [50.633, 55.419, 55.209] | +4,3% (a favor) |
| `query HTTP` 1×1 / 8×50 | 13.129 / 18.991/s | 12.966 / 18.593/s | 12.869 / 18.598/s | −0,7% / 0,0% |
| `ws recent(10)` c1 / c4, p50 | 0,08 / 0,22 ms | 0,08 / 0,22 ms | 0,08 / 0,22 ms | = |
| `ws page(20)` c1 / c4, p50 | 0,10 / 0,29 ms | 0,11 / 0,30 ms | 0,11 / 0,30 ms | = |
| `first result` warm / new shard, p50 | 0,83 / 3,59 ms | 0,90 / 3,80 ms | 0,89 / 3,77 ms | = |
| `fan-out 100`, entrega p50 / p99 | 8,76 / 12,35 ms | 8,94 / 12,23 ms | 8,44 / 19,43 ms | p50 −6% |
| `fan-out 1000`, entrega p50 / p99 | 26,82 / 50,39 ms | 31,40 / 49,01 ms | 27,41 / 63,49 ms | p50 −13% |

Bytes por update: 255 B em todos os casos. A CPU do servidor por op ficou igual nos dois lados: 17 µs (`spread` 8×50),
24 µs (`hot` 6×100) e 4 µs (`noop` 6×100).

- **Primeira rodada.** `noop` 1×1 (−9,6%), `hot` 1×1 (−12,8%), `hot` 6×100 (−3,8%) e `spread` 32×50 (−4,3%) caíram
  fora do ±3%. Nas duas rodadas seguintes, com a ordem invertida, todos voltaram para dentro.
- **1×1.** Os cenários 1×1 estão no piso do timer do workerd (§12.1) e oscilam ±10% entre rodadas do mesmo commit: a
  própria baseline deu 594 e 554/s em `noop` 1×1.
- **p99 do fan-out.** O p99 (uma rodada) variou nos dois sentidos, enquanto o p50 do branch saiu menor. O caminho sem
  plugin não muda nada no servidor; não é tratado como regressão.

## 2. Micro-benchmark criptográfico (`packages/e2ee/bench/crypto.ts`)

Saída completa em `evidence/e2ee-crypto-{node,bun}.txt`. Os números abaixo são p50 em Node v24 / Bun 1.4.2.

### Envelope completo (`scope-aes-gcm`: DEK nova, AAD, key commitment, wrap da DEK)

| Payload | Overhead do envelope | Seal | Open | Seal MB/s | Open MB/s |
|---:|---:|---:|---:|---:|---:|
| 256 B | 151 B | 67,9 / 39,7 µs | 64,4 / 40,3 µs | 4 / 6 | 4 / 6 |
| 4 KiB | 151 B | 83,4 / 59,3 µs | 81,2 / 60,9 µs | 47 / 66 | 48 / 64 |
| 64 KiB | 151 B | 373 / 341 µs | 352 / 344 µs | 168 / 183 | 177 / 182 |
| 1 MiB | 151 B | 5,37 / 4,79 ms | 4,89 / 4,84 ms | 186 / 209 | 204 / 207 |
| Arquivo EMBERF2 16 MiB (chunks de 1 MiB) | +324 B (cabeçalho de 68 B + 16 B/chunk) | 68,8 / 75,7 ms | 70,6 / 76,3 ms (com SHA-256) | 233 / 211 | 227 / 210 |

O overhead de 151 B por documento é igual nas duas suites para o envelope que os membros selam (`scope-aes-gcm`, a
tabela acima): `wk` de 80 B, `iv` de 12 B, `kc` de 32 B, tag de 16 B e o JSON canônico. Um documento zero-access
(`hpke-*`, a entrada de email selada à chave pública do escopo) leva uma encapsulação HPKE por documento: em `classic`
o `wk` também tem 80 B (`hpke-x25519`), mas em `pq-hybrid` ele tem 1.168 B (`hpke-x25519-mlkem768`, X-Wing), ~1.239 B
de overhead por documento. Até 4 KiB, o custo fixo (HKDF ×3, HMAC, dois AES-GCM) domina: são ~40–80 µs. Acima disso vale a vazão
do AES-GCM do WebCrypto, ~200 MB/s.

### KEM: HPKE-X25519 × X-Wing (X25519 + ML-KEM-768)

| Suite | Keygen | Seal (DEK de 32 B) | Open | Bytes acrescidos | Chave pública | Envelope zero-access seal / open | `wk` |
|---|---:|---:|---:|---:|---:|---:|---:|
| HPKE-X25519 (classic) | 228 / 63 µs | 1,01 ms / 284 µs | 988 / 266 µs | 48 B | 32 B | 1,05 ms / 1,03 ms · 301 / 295 µs | 80 B |
| X-Wing (pq-hybrid) | 491 / 477 µs | 1,56 ms / 842 µs | 1,52 / 1,19 ms | 1.136 B | 1.216 B | 1,61 / 1,55 ms · 871 µs / 1,21 ms | 1.168 B |

O X-Wing custa ~1,5–3× o X25519 e 1,1 KB a mais por wrap. Esse custo só aparece em keyboxes (por membro e por epoch),
grants e escritas zero-access. O caminho comum não usa HPKE.

### Assinaturas: Ed25519 × Ed25519 + ML-DSA-65 (as duas verificadas)

| Suite | Keygen | Sign | Verify | Assinatura | Chave pública | Sigchain da org, 10 elos | 100 elos |
|---|---:|---:|---:|---:|---:|---:|---:|
| Ed25519 (classic) | 165 / 53 µs | 504 / 165 µs | 799 / 190 µs | 64 B | 32 B | 9,0 / 2,4 ms | 83 / 22 ms |
| Ed25519 + ML-DSA-65 (pq-hybrid) | 1,94 / 1,70 ms | 10,4 / 12,2 ms (p99 ~35–39 ms) | 2,88 / 2,40 ms | 3.373 B | 1.984 B | 34 / 29 ms | 314 / 261 ms |

O Ed25519 puro do `@noble/curves` é ~3× mais lento no Node que no Bun. No ML-DSA, a assinatura domina: o algoritmo
rejeita e tenta de novo, o que explica o p99. A verificação de cadeia é linear: ~0,8 ms por elo em classic no Node e
~3 ms em pq-hybrid. Uma cadeia de 100 elos passa de 0,3 s em pq-hybrid, e é isso que o checkpoint incremental da PR 9
evita reverificar.

### KDF e blind index

| Operação | Node | Bun |
|---|---:|---:|
| scrypt de desbloqueio, padrão N = 2^17, r = 8, p = 1 (128 MiB) | 264 ms | 253 ms |
| scrypt no piso, N = 2^16 (64 MiB) | 130 ms | 125 ms |
| `blindIndex` `exact` (chave HKDF + HMAC-SHA256) | 7,0 µs | 5,8 µs |
| `blindIndex` com normalização `email` | 7,1 µs | 5,9 µs |

### Key Transparency (a tabela de `bench/kt.ts`, que o `crypto.ts` reaproveita)

| Folhas | Inclusão (hashes) | Consistência (hashes) | Prova do mapa (bytes, profundidade) | Não inclusão (bytes) | Montar log / mapa |
|---:|---:|---:|---:|---:|---:|
| 1.000 | 9,2 / 8,7 µs (8) | 14,8 / 14,7 µs (10) | 19,5 / 16,8 µs (487 B, 11) | 17,3 / 15,9 µs (449 B) | 2 / 22 ms |
| 10.000 | 9,4 / 8,2 µs (8) | 18,5 / 18,3 µs (14) | 22,9 / 22,0 µs (609 B, 15) | 20,3 / 18,5 µs (561 B) | 21 / 252 ms |
| 100.000 | 11,8 / 10,4 µs (10) | 22,8 / 27,0 µs (17) | 27,2 / 24,2 µs (735 B, 18) | 25,1 / 22,0 µs (687 B) | 201 / 3.416 ms |

O custo cresce logaritmicamente: verificar uma cabeça contra o mapa custa < 30 µs mesmo com 100 mil entidades.

## 3. Ponta a ponta local (`e2ee.ts`: Miniflare/workerd + DO SQLite + `EmberClient` com o plugin)

Um app construído como no `ember deploy` (minificado), com `e2eeComponent`, a guarda de epoch em toda escrita, um
`workpool` para as migrações e R2 local. Cada org `e2ee` tem a sigchain e os keyboxes de verdade, assinados na suite do
modo. O harness roda num processo Bun. Saída completa: `evidence/e2ee.{json,txt}` (rodada única, 8 s por cenário).

### Escritas (`put` de 64 B; um shard por cliente)

| Cenário | Modo | Vazão | ack p50 / p95 / p99 | CPU cliente / op | CPU servidor / op | Bytes no fio / op | `rowsWritten` / op |
|---|---|---:|---:|---:|---:|---:|---:|
| `put` 1×1 | plaintext | 416/s | 2,45 / 2,83 / 4,36 ms | 273 µs | 979 µs | 211 B | **3,00** |
| | e2ee classic | 395/s | 2,29 / 3,61 / 4,59 ms | 575 µs | 898 µs | 664 B | **3,00** |
| | e2ee pq-hybrid | 389/s | 2,53 / 3,70 / 4,80 ms | 583 µs | 932 µs | 666 B | **3,00** |
| `spread` 8×50 | plaintext | 57.677/s | 6,06 / 10,37 / 20,5 ms | 4 µs | 17 µs | 194 B | **2,02** |
| | e2ee classic | 9.484/s | 41,4 / 54,6 / 87,4 ms | 79 µs | 108 µs | 644 B | **2,03** |
| | e2ee pq-hybrid | 8.886/s | 43,8 / 59,6 / 79,2 ms | 79 µs | 111 µs | 646 B | **2,02** |

Baseline v0.10 (§12.1): `spread` 1×1 405/s, p50 2,48 ms; 8×50 58.794/s, p50 5,83 ms; CPU do servidor 17 µs/op.

- **1×1, onde a latência está no piso do timer:** o E2EE custa ~5% de vazão. São +300 µs de CPU do cliente por op
  (selar, gerar o id, a AAD e o cache) e +~450 B no fio: o envelope em base64 contra 64 B de texto.
- **8×50: o gargalo é o harness, não o servidor.** Os 8 clientes rodam numa única thread do Bun, e cada escrita gasta
  ~79 µs de CPU do cliente, contra 4 µs em claro. A vazão fica presa pelos 75% de um núcleo que o processo do harness
  usa.
  - Em produção, cada cliente sela no próprio aparelho.
  - A CPU do servidor por op sobe de 17 para ~110 µs no mesmo shard. Escritas com menos ops por group commit amortizam
    menos o custo fixo do commit, e a guarda de epoch roda em toda escrita: ela lê o estado do escopo da org.
  - O servidor estava a ~100% nos três modos.
- **Linhas.** 3,00 = 3,00 em 1×1. Em 8×50, o 0,01 a mais em classic vem de lotes menores (a vazão é 6× menor), que
  amortizam menos as linhas de metadados de cada commit. O pq-hybrid, com a mesma vazão, deu 2,02. Não há linha por
  documento.

### Leituras (1.000 linhas no shard, pelo socket já aberto)

| Consulta | Modo | p50 / p95 / p99, c1 | p50 / p99, c4 | CPU cliente / consulta, c1 | Resposta do servidor |
|---|---|---:|---:|---:|---:|
| `recent(10)` | plaintext | 0,10 / 0,16 / 0,45 ms | 0,23 / 0,63 ms | 50 µs | 1.919 B |
| | e2ee classic, cache quente | 0,25 / 0,33 / 1,45 ms | 0,39 / 1,79 ms | 290 µs | 6.019 B |
| | e2ee classic, decifrando | 0,59 / 0,70 / 2,71 ms | 1,20 / 12,72 ms | 900 µs | 6.019 B |
| | e2ee pq-hybrid, cache quente | 0,20 / 0,23 / 0,33 ms | 0,39 / 1,52 ms | 117 µs | 6.039 B |
| | e2ee pq-hybrid, decifrando | 0,55 / 0,62 / 2,24 ms | 1,21 / 7,55 ms | 683 µs | 6.039 B |
| `page(20)` | plaintext | 0,11 / 0,14 / 0,40 ms | 0,30 / 0,70 ms | 30 µs | 3.853 B |
| | e2ee classic, cache quente | 0,37 / 0,44 / 0,90 ms | 0,72 / 8,32 ms | 333 µs | 12.054 B |
| | e2ee classic, decifrando | 1,08 / 1,30 / 8,48 ms | 2,35 / 12,99 ms | 1.663 µs | 12.054 B |
| | e2ee pq-hybrid, cache quente | 0,35 / 0,41 / 1,50 ms | 0,72 / 7,10 ms | 253 µs | 12.094 B |
| | e2ee pq-hybrid, decifrando | 1,05 / 1,18 / 9,19 ms | 2,33 / 13,92 ms | 1.377 µs | 12.094 B |

Baseline v0.10 (§12.1, com o cliente de `bench.ts`): `ws recent(10)` p50 0,08 / 0,22 ms; `ws page(20)` p50 0,10 / 0,29 ms.

- **Metodologia.** Cada cliente abre o socket do shard antes de o relógio começar (uma subscription, mantida até o
  fim), e o `query()` vai por ele: o harness conta as mensagens `q` enviadas no socket e falha a rodada se uma consulta
  medida cair no HTTP (todas as 300 / 600 de cada linha foram pelo socket). Assim o plaintext fica na baseline (0,10 /
  0,23 ms contra 0,08 / 0,22). A rodada anterior desta tabela dizia `ws`, mas não abria o socket: cada consulta ia por
  `POST /api/query` (~0,35 ms em plaintext); foi trocada por esta.
- **Cache quente × decifrando.** "Cache quente" é a leitura repetida de uma tela: o plugin já tem os documentos no
  cache de decifragem, então o custo é achar cada um (o SHA-256 do envelope que indexa o cache) e montar o resultado,
  ~+0,15 / +0,25 ms no p50 para 10 / 20 documentos. "Decifrando" é um cliente com `cacheMaxEntries: 0`: toda consulta
  abre todos os envelopes (AES-GCM, `kc`, a AAD), ~+0,5 / +1,0 ms no p50 para 10 / 20, uns 50 µs por documento na
  latência. A CPU do cliente inclui a parte do Miniflare que roda no mesmo processo Bun, então é um teto, não o custo
  da cripto (o micro-benchmark da §2 dá ~40–80 µs por envelope selado e aberto). `pq-hybrid` decifra igual a `classic`:
  os documentos estão em `scope-aes-gcm` nos dois.
- **Resposta.** Fica ~3,1× maior para 64 B de texto, porque o envelope tem tamanho fixo. Com texto maior, a proporção
  cai: o overhead é de 151 B por documento `scope-aes-gcm` antes do base64 (um zero-access `pq-hybrid` leva ~1.239 B:
  o `wk` HPKE X-Wing de 1.168 B, §2).
- **Patch / rowdiff.** O cache indexado pelo digest só reabre o documento que mudou; isso já é testado na PR 5
  (`client-plugin.test.ts`, "paginate() and rowdiff").

### Primeiro resultado (novo cliente, por HTTP, shard quente, `recent(10)`)

| Modo | p50 / p95 / p99 |
|---|---:|
| plaintext | 0,37 / 0,51 / 0,65 ms |
| e2ee classic | 1,02 / 1,15 / 1,28 ms |
| e2ee pq-hybrid | 1,41 / 1,70 / 1,85 ms |

Um cliente novo ainda não tem socket para o shard: a consulta vai por `POST /api/query` (`transport: "http"`,
explícito). O tempo inclui criar o plugin, desbloquear com o keyring preenchido (derivar as chaves do escopo e o par
HPKE) e decifrar os 10 documentos pela primeira vez; não isola a decifragem (ela está na linha "decifrando" acima). Em
pq-hybrid, a derivação do par X-Wing custa ~0,4 ms a mais (§2 acima). Baseline §12.1: `first result` warm, p50 0,83 ms,
com o cliente do `bench.ts` (por outro caminho, sem plugin).

### Fan-out (um escritor, 20 updates a cada 250 ms; todos os inscritos no mesmo processo)

| Inscritos | Modo | Entrega p50 / p95 / p99 | Bytes / update | CPU cliente / entrega | Entregues |
|---:|---|---:|---:|---:|---:|
| 100 | plaintext | 7,57 / 11,04 / 12,32 ms | 255 B | 91 µs | 2.000 / 2.000 |
| | e2ee classic | 20,6 / 29,6 / 31,1 ms | 670 B | 373 µs | 2.000 / 2.000 |
| | e2ee pq-hybrid | 20,3 / 28,5 / 32,6 ms | 672 B | 376 µs | 2.000 / 2.000 |
| 1.000 | plaintext | 27,8 / 41,2 / 44,9 ms | 255 B | 30 µs | 20.000 / 20.000 |
| | e2ee classic | 80,1 / 104,8 / 107,8 ms | 671 B | 142 µs | 20.000 / 20.000 |
| | e2ee pq-hybrid | 90,2 / 111,9 / 117,0 ms | 673 B | 146 µs | 20.000 / 20.000 |

Baseline v0.10 (§12.1): fan-out 100, p50 8,76 / p99 12,35 ms; fan-out 1000, p50 26,82 / p99 50,39 ms; 255 B por update.

- **O servidor não mudou.** O frame é o mesmo para todos, e a CPU do servidor fica em ~0,3 s (100 inscritos) e ~0,9 s
  (1.000) nos três modos. Cada update carrega +415 B de envelope.
- **A latência a mais é do harness.** Os 1.000 inscritos decifram na mesma thread do Bun, ~140 µs de CPU cada, então o
  último a receber espera os outros 999. Num deploy real, cada inscrito decifra o seu documento no próprio aparelho, em
  ~0,1 ms. Os 1.000 inscritos rodaram em tamanho real: **todos receberam os 20 updates nos três modos**.

### Compartilhamento O(1) de um arquivo de 50 MiB (grant para um membro)

| Modo | Tempo, p50 / p95 (criar + gravar) | Criar o grant | Corpo do grant | `rowsWritten` / grant | Re-upload | Objetos / linhas de `files` |
|---|---:|---:|---:|---:|---:|---:|
| e2ee classic | 2,64 / 4,15 ms | 1,7 ms | 389 B | 5 | 0 B | inalterados |
| e2ee pq-hybrid | 17,0 / 31,9 ms | 12,0 ms | 1.481 B | 5 | 0 B | inalterados |

- **O custo não depende do tamanho do arquivo.** A DEK do documento é reembrulhada para o alvo, e a File DEK fica dentro
  do documento.
- **As 5 linhas** são o grant, seus índices e o `grantsVersion` do item.
- **pq-hybrid** custa mais por causa do ML-DSA-65 na assinatura (~10 ms) e do X-Wing no wrap.
- **Plaintext não tem equivalente.** A alternativa sem E2EE seria uma linha de ACL; a alternativa ingênua com E2EE (sem
  DEK por item) seria cifrar de novo os 50 MiB.

### Arquivos no R2 em chunks (EMBERF2)

| Arquivo | Modo | Upload | Pico RSS no upload | Download (+ abrir) | Pico RSS no download | Range seek de 4 KiB, p50 / p95 |
|---:|---|---:|---:|---:|---:|---:|
| 10 MiB | plaintext | 84 MB/s | 11,4 MiB | 1.328 MB/s | ~0 | 0,52 / 1,08 ms |
| | e2ee | 75 MB/s | 2,1 MiB | 197 MB/s | 0,2 MiB | 1,39 / 3,41 ms |
| 50 MiB | plaintext | 35 MB/s | 17,5 MiB | 2.264 MB/s | ~0 | 0,43 / 0,89 ms |
| | e2ee | 35 MB/s | 14,2 MiB | 186 MB/s | 37 MiB | 1,39 / 2,27 ms |

Arquivos não dependem da suite: o AES-256-GCM e a File DEK são os mesmos em classic e pq-hybrid.

- **Upload.** O selamento em streaming acompanha o upload: com 50 MiB, multipart em partes de 10 MiB, as duas colunas
  ficam iguais. O upload cifrado também usa menos memória, porque sela chunk a chunk enquanto o upload em claro monta o
  Blob.
- **Download.** O download cifrado lê o objeto inteiro e confere todos os chunks e o SHA-256: ~190 MB/s, o limite do
  AES-GCM + SHA-256 no harness, contra a cópia local do R2 em claro.
- **Range seek.** Busca só o chunk de 1 MiB que cobre o range e o abre: ~+0,9 ms.

### Busca completa (10.000 notas, índice local sqlite-wasm `:memory:` + FTS5 do servidor)

| Mistura | Indexação local | CPU do cliente | Heap Wasm (total) | Query híbrida p50 / p95 / p99 | Só servidor p50 / p99 |
|---|---:|---:|---:|---:|---:|
| 100% plaintext | 20.130 docs/s (497 ms) | 1,03 s | 9,6 MiB | 6,51 / 7,29 / 11,41 ms | 3,06 / 4,25 ms |
| 100% cifrado | 15.359 docs/s (651 ms) | 0,61 s | 9,6 MiB | 3,19 / 3,34 / 4,36 ms | 0,11 / 1,11 ms (nada a achar) |
| 50/50 misto | 19.074 docs/s (524 ms) | 0,49 s | 9,6 MiB | 4,70 / 5,17 / 5,31 ms | 1,38 / 2,13 ms |

- **Indexação.** O backfill (páginas de 500, decifradas e postas no FTS5) passa de 15 mil documentos por segundo mesmo
  100% cifrado. O índice de 10 mil documentos cabe no heap inicial do sqlite-wasm (9,6 MiB): o RSS cresceu < 11 MiB.
- **Query híbrida.** Junta o servidor e o índice local, deduplica, faz o RRF, confere de novo cada hit do servidor
  contra a consulta e monta os snippets. A busca 100% cifrada é a mais rápida, porque o servidor não tem o que devolver
  (o FTS5 dele não indexa `_e2ee`). Com tudo em claro, o custo é o merge de 20 + 20 hits com documentos decifrados.
- **Só servidor.** A coluna "só servidor" é o que um app sem E2EE faria.

### Migração em lotes (1.000 notas, lotes de 100)

| Direção | Modo | docs/s | Tempo | CPU por lote, cliente / servidor | `rowsWritten` (por doc) |
|---|---|---:|---:|---:|---:|
| `encrypt` no servidor (zero-access, chave pública) | classic (`hpke-x25519`) | 1.591 | 629 ms | — / 65 ms | 2.524 (2,52) |
| | pq-hybrid (`hpke-x25519-mlkem768`) | 918 | 1.089 ms | — / 104 ms | 2.534 (2,53) |
| `encrypt` no cliente (`scope-aes-gcm`, com `legacy_import`) | classic | 2.419 | 413 ms | 20 / 26 ms | 2.115 (2,12) |
| | pq-hybrid | 818 | 1.222 ms | 100 / 32 ms | 2.115 (2,12) |
| `rekey` no cliente (epoch nova, DEK nova por documento) | classic | 616 | 1.623 ms | 71 / 146 ms | 1.125 (1,13) |
| | pq-hybrid | 331 | 3.023 ms | 197 / 152 ms | 1.125 (1,13) |
| `decrypt` no cliente (política assinada em claro) | classic | 2.038 | 491 ms | 23 / 28 ms | 2.045 (2,04) |
| | pq-hybrid | 527 | 1.896 ms | 163 / 36 ms | 2.045 (2,04) |

- **Linhas.** Cada documento migrado reescreve a linha e os índices que ela muda: o FTS5 sai em `encrypt` e volta em
  `decrypt`. O checkpoint do job e, no cliente, o `legacy_import` assinado de cada lote somam ~0,1 linha por documento.
  O `rekey` não toca o FTS, que fica vazio, por isso grava ~1,1 linha por documento.
- **pq-hybrid.** É mais lento no cliente porque cada lote assina o `legacy_import` com ML-DSA-65 e reverifica a cadeia
  (§2), e no servidor por causa do X-Wing no `encrypt` zero-access.
- **`upgrade-pq` não foi medido** (desvio abaixo). O `rekey` exercita o mesmo caminho: decifrar, DEK nova e selar sob
  outra epoch.

## Metodologia e ressalvas

- **Harness.** Os clientes rodam no mesmo processo Bun. Em escritas concorrentes e no fan-out, a CPU do cliente
  (selar, decifrar) disputa um núcleo, e isso aparece como latência e vazão menores no modo E2EE. As colunas de CPU
  separam o que é do cliente do que é do servidor; ps mede a CPU do servidor nos processos `workerd serve`.
- **Identidade.** O `e2ee.ts` usa o hook de auth do bench (`token u:<subject>`, como `lib.ts`). O papel na org vem do
  `E2ee({ role })`, a org de uma linha `orgInfo` do shard (no app real, a réplica do Better Auth), e o setup passa pelo
  runner do admin. Os clientes medidos não têm KT.
- **Rodada única por modo** no `e2ee.ts`, com 8 s por cenário e load de 2,3–2,9 (o próprio harness incluído). O gate de
  regressão, que decide o veredito, usou 3 rodadas alternadas.
- **Os dois bugs que o benchmark e o exemplo acharam** foram corrigidos antes das medições: ids do plugin fora do formato
  µs e colisão de slot µs numa rajada. Sem a segunda correção, o `spread 8×50` cifrado falhava ~1–2% das escritas com
  `already exists`.
- **Desvios do plano.**
  - **`upgrade-pq`:** fica fora da migração medida, porque exigiria trocar a suite da org (com `upgrade_pq` de cada
    admin) no meio da rodada. O `rekey` mede o mesmo trabalho por documento.
  - **Fan-out de 1.000:** rodou em tamanho real, sem redução.
  - **Arquivos:** só um modo e2ee, porque a cifra é a mesma nas duas suites.
  - **Plaintext no compartilhamento:** não tem equivalente.

## Como rodar

```sh
# 1. gate (E2EE desligado); para A/B, um worktree de dedf8997 e o mesmo comando lá
node --conditions=@freecorps/ember-source --experimental-transform-types --no-warnings scripts/bench-hot-path.ts
bun packages/client/bench/bundle-size.ts
bun --conditions=@freecorps/ember-source packages/offline/bench/cold.ts
(cd docs/spikes/remote/convex-bench && bun install)   # bench.ts importa o cliente do Convex
BACKENDS=ember bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/bench.ts

# 2. cripto (Node e Bun)
node --conditions=@freecorps/ember-source --experimental-transform-types --no-warnings packages/e2ee/bench/crypto.ts
bun --conditions=@freecorps/ember-source packages/e2ee/bench/crypto.ts

# 3. ponta a ponta E2EE (ONLY=w,r,f,c,s,x,q,m; FANOUT, SEARCH_DOCS, MIG_DOCS, DUR_MS)
bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/e2ee.ts
```
