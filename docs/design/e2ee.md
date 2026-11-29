# `@freecorps/ember-e2ee` — Design, Contratos e Plano de Implementação

> **Status:** Proposta de arquitetura e plano executável (branch `feat/e2ee`, baseado na `main` pós-v0.10).
> **Público-alvo deste documento:** autores, revisores de segurança e o **Manager Agent** responsável por fatiar, delegar, revisar e dar merge nas PRs.
> **Princípio-guia:** alinhado às decisões D1–D15 de `docs/PLAN.md` e aos princípios de tipagem pública de `docs/design/dx.md` (sem `any` público, erros via `defineErrors`, zero custo de bundle/runtime para apps que não usam E2EE).

---

## 1. Visão Geral e Níveis de Garantia

`@freecorps/ember-e2ee` adiciona criptografia de ponta a ponta (E2EE) e zero-access de primeira classe ao Ember, com:
- **Opt-in ou opt-out aditivo no schema** (`.e2ee({ mode, scope, fields | exclude })`), sem duplicar schemas nem tabelas quando o app alterna E2EE ligado/desligado.
- **Compartilhamento granular O(1) estilo Proton** (hierarquia `User → Org → Scope/Mailbox/Folder → Item DEK` + grants granulares para usuários, times, outras orgs e links externos `#k=...` com senha opcional).
- **Criptografia Pós-Quântica Híbrida (PQ-Hybrid)** para confidencialidade de longa duração (*Harvest Now, Decrypt Later*) com `X25519 + ML-KEM-768` nos keyboxes/grants e `AES-256-GCM` nos dados (0 bytes extras de PQ por documento normal).
- **Zero-trust verificável** com sigchains assinadas (usuário + org), anti-downgrade assinado e Key Transparency (Merkle Log + witness externo).
- **Pesquisa completa** mesmo em tabelas mistas (documentos cifrados + documentos em claro coexistindo na mesma tabela).
- **Migrações seguras e controladas** via CLI (`ember deploy` com guards + `ember e2ee migrate`) com separação clara entre operações zero-access no servidor e operações com chave privada no cliente/operador.
- **Integração nativa com o ecossistema de componentes** (`files`, `email`, `agent`, `presence`, `push`/`expo-push`, `audit`, `webhooks`, `sentry`, `flags`, `dashboard`) e contrato aberto `@freecorps/ember-e2ee/envelope` para componentes de terceiros.

### 1.1 Níveis de garantia explícitos e honestos

Em vez de prometer "zero-trust absoluto" para fluxos que fisicamente passam em claro pelo servidor, o pacote modela **3 modos explícitos** no contrato, nos tipos e na UI:

| Modo | O que o servidor vê | Onde se aplica |
|---|---|---|
| **`e2ee`** | Apenas ciphertext, AAD e metadados não cifrados. Nunca tem acesso ao plaintext nem às chaves privadas. | Escritas de clientes (tabelas `.e2ee()`, `files`, `presence`, `push` cifrado pelo remetente, emails internos). |
| **`zero-access`** | Vê o plaintext **apenas na borda de entrada** (por milissegundos, em memória no Worker), cifra imediatamente com a **chave pública** do escopo/usuário (HPKE) e descarta o plaintext. Nunca mais consegue ler em repouso, banco, R2 ou Dashboard. | `email` inbound vindo da internet (SMTP/MX), histórico salvo do `agent` após resposta da LLM, backfill `plaintext → encrypted` no servidor. |
| **`plaintext`** | Dados em claro (E2EE desligado para o app/org/escopo). | Orgs/tabelas com E2EE desativado ou registros anteriores à ativação ainda não migrados. |

Recursos que relaxam zero-trust estrito exigem **opt-in explícito** na política assinada da org e são expostos na UI/API de inspeção:
- `adminRecovery` (escrow corporativo da chave de escopos/usuários não-privados na `Org Key`, estilo Proton for Business);
- `blindIndexes` (HMAC com chave do escopo para igualdade exata no servidor — vaza igualdade/frequência);
- `verificationMode: "tofu-alert" | "strict"` (padrão `"tofu-alert"`: confia automaticamente em novos dispositivos assinados pela `Master Identity Key` já fixada e alerta/bloqueia se a raiz mudar; `"strict"` exige verificação manual QR/SAS).

---

## 2. Modelo de Ameaça e Invariantes de Segurança

### 2.1 Modelo de ameaça

Assumimos um **servidor potencialmente comprometido ou ativamente malicioso** (Cloudflare Worker, DO SQLite, R2, Dashboard, backups), exceto nos fluxos explicitamente rotulados `zero-access` (onde o servidor é confiável apenas durante a ingestão transitória de dados externos, como SMTP/LLM).

Ataques que a arquitetura **derrota**:
1. **Leitura de banco, R2, backups, PITR ou Dashboard:** tudo está cifrado com `AES-256-GCM` e DEKs protegidas por chaves que só existem nos dispositivos autorizados.
2. **Ciphertext swapping / replay entre registros, campos ou shards:** toda cifragem (em `insert`, `patch` e `replace`) inclui **AAD obrigatória** vinculando `(v, shard, table, docId, scope, epoch, wkm, files)` com o `_id` real do documento (ULID pré-gerado no cliente para `insert` e verificado como único no servidor). Mover `_e2ee` de um documento para outro ou alterar `_e2ee.files` falha a tag GCM.
3. **Injeção de dispositivo fantasma ou membro falso na org:** dispositivos precisam ser assinados pela `Master Identity Key` do usuário na sigchain do usuário; membros, papéis de admin e chaves da org precisam ser assinados na **sigchain da org** por um admin já válido na cadeia.
4. **Downgrade silencioso ("o servidor finge que E2EE está desligado"):** a política de E2EE da org (`enabled`, `modules`, `suite`, `adminRecovery`, `verificationMode`) vive **assinada na sigchain da org**. Um cliente que já fixou a org como cifrada recusa cair para plaintext sem um evento válido assinado na sigchain e exibe confirmação/aviso explícito ao usuário.
5. **Harvest Now, Decrypt Later (computação quântica futura):** KEM híbrido `X25519 + ML-KEM-768` protege o encapsulamento de chaves; `AES-256-GCM` protege o bulk data.
6. **Split-view do servidor (mostrar chaves diferentes para usuários diferentes):** mitigado por pinning + verificação QR/SAS desde o PR 3/4 e fechado no PR 9 com **Key Transparency (Merkle Log + STHs + comparação obrigatória contra witness independente)** (§10).

### 2.2 Invariantes obrigatórios (testados automaticamente)

1. **Zero mistura plaintext + `_e2ee`:** o engine recusa qualquer escrita que contenha `_e2ee` **e** qualquer campo coberto por `.e2ee()` em claro no mesmo documento.
2. **Zero vazamento em erros e telemetria (`sentry` / logs):** nenhum erro lançado por `@freecorps/ember-e2ee` (nem `message`, nem `data`, nem `cause` serializado) pode conter plaintext, passphrases, recovery keys, DEKs, chaves privadas ou tokens de link `#k=...`.
3. **Zero plaintext em disco na Web por padrão:** `IndexedDB`, `localStorage`, `sessionStorage` e `OPFS` guardam apenas ciphertext (chaves em memória ou `CryptoKey` não-exportável; FTS5 padrão roda em `:memory:` dentro do Worker).
4. **Zero chave em URL enviada ao servidor:** chaves de links compartilhados vão exclusivamente no fragmento (`#k=...`), nunca em path, query string ou header HTTP.
5. **Integridade de GC do R2:** toda referência `FileId` usada dentro de um documento cifrado aparece em `_e2ee.files` (incluído na AAD) e é contabilizada pelo `FileStore` na mesma transação.

---

## 3. Suite Criptográfica (Clássica + Pós-Quântica Híbrida)

### 3.1 Primitivas escolhidas

| Função | Padrão (`classic`) | Pós-Quântico Híbrido (`pq-hybrid`) | Onde roda / Implementação |
|---|---|---|---|
| **Cifra simétrica (docs, chunks R2, exports)** | `AES-256-GCM` (256-bit DEK única por item/arquivo; IV 96-bit aleatório ou contador de chunk `0..N-1`) | **`AES-256-GCM`** (já oferece 128 bits de segurança pós-quântica contra Grover — **0 bytes extras por documento!**) | WebCrypto nativo (Web / Workers / Node — hardware AES-NI / ARMv8); fallback `@noble/ciphers` ou `react-native-quick-crypto` no RN |
| **KEM / Key Wrapping (keyboxes, grants, zero-access inbound)** | `HPKE` RFC 9180 Base Mode: `DHKEM(X25519, HKDF-SHA256)` + `HKDF-SHA256` + `AES-256-GCM` | **`X-Wing` / `HPKE-X25519-MLKEM768`**: `X25519` + `ML-KEM-768` (FIPS 203) combinados via HKDF-SHA256 + `AES-256-GCM` | `@noble/curves` + `@noble/post-quantum` (JS puro, zero WASM, roda em Workers, browsers e Expo Go) |
| **Push iOS NSE (compatibilidade)** | `HPKE-P256` (`DHKEM(P-256, HKDF-SHA256)` + `AES-128-GCM`, idêntico a `packages/push/src/hpke.ts` / CryptoKit) | `HPKE-P256` para alerta iOS NSE (ou wake-up cego + fetch via `pq-hybrid`) | Reutiliza `packages/push/src/hpke.ts` |
| **Assinaturas (Sigchains, Cross-signing, KT, Manifestos)** | `Ed25519` | **`Ed25519 + ML-DSA-65`** (FIPS 204, verificação exige **ambas** assinaturas válidas) | WebCrypto `Ed25519` / `@noble/curves` + `@noble/post-quantum` |
| **KDF de Passphrase / Senha de Link** | `scrypt` (`N=2^17, r=8, p=1`, parametrizado no envelope p/ upgrades futuros; parâmetros lidos do servidor têm piso fixo `128·N·r ≥ 64 MiB` e `dkLen ≥ 32`, e teto padrão de 256 MiB e `p ≤ 2`, que só um override explícito do chamador eleva, até 1 GiB e `p ≤ 4`) | Mesmo (`scrypt` + `HKDF-SHA256`) | `@noble/hashes/scrypt` (~3 KB, zero WASM, Web + RN) |
| **Hash / Blind Index** | `SHA-256` / `HMAC-SHA256` (com chave dedicada derivada por `HKDF(scopeKey, "blind-index:" + table + ":" + field)`) | Mesmo | WebCrypto / `@noble/hashes` |

> **Por que `AES-256-GCM` em vez de `XChaCha20-Poly1305` como padrão?**
> Em browsers e Cloudflare Workers, `AES-256-GCM` via WebCrypto tem aceleração de hardware (10×–30× mais rápido em arquivos de 100 MB e na abertura de 5.000 emails) e pesa 0 KB no bundle. Como toda escrita usa uma **DEK de 256 bits fresca por item** (ou subchave derivada por HKDF com salt aleatório de 256 bits) e contador determinístico de chunk nos arquivos, o risco de colisão de nonce de 96 bits é eliminado por construção. `XChaCha20-Poly1305` pode ser registrado como `alg` alternativo se desejado, sem mudar o formato do envelope.

### 3.2 Formato do Envelope (`E2eeEnvelope`, versão 1)

Contrato exportado por `@freecorps/ember-e2ee/envelope` (leve, zero dependências pesadas, importável por qualquer componente):

```ts
export type E2eeEnvelope = {
  /** Marcador estrutural versionado (permite detecção no cliente, Dashboard e audit). */
  __e2ee: 1;
  /** Algoritmo simétrico do payload ("aes-256-gcm"). */
  alg: "aes-256-gcm";
  /** Escopo dono da chave primária (ex.: "org:acme", "mailbox:mbx_01...", "user:u_01..."). */
  scope: string;
  /** Epoch da chave do escopo usada para encapsular `wrappedKey`. */
  epoch: number;
  /**
   * DEK de 256 bits encapsulada para a Scope Key (AES-256-GCM com IV próprio) — caso comum (0 linhas extras no DO).
   * Em `zero-access` (sem Scope Key simétrica), encapsulada com HPKE (`classic` ou `pq-hybrid`) para a chave pública do escopo.
   */
  wk: Uint8Array;
  /** Modo de encapsulamento de `wk`: simétrico pela Scope Key, ou HPKE assimétrico (zero-access). */
  wkm: "scope-aes-gcm" | "hpke-x25519" | "hpke-x25519-mlkem768";
  /** ID do item de grant (opcional: só preenchido quando o item possui grants extras em `e2ee_grants`). */
  gid?: string;
  /** IV (12 bytes) do payload principal. */
  iv: Uint8Array;
  /** Ciphertext + GCM tag (16 bytes) do JSON canônico (`toJSONValue`) dos campos cobertos por `.e2ee()`. */
  ct: Uint8Array;
  /** Key commitment (32 bytes): HMAC-SHA256 da AAD sob uma chave derivada da DEK (ver abaixo). */
  kc: Uint8Array;
  /**
   * IDs opacos de arquivos (`v.file()`) referenciados dentro do payload cifrado.
   * Mantidos fora do ciphertext para o refcount transacional / GC do R2 e vinculados obrigatoriamente na AAD.
   */
  files?: FileId[];
  /** Versão da lista de campos cifrados (hash curto dos nomes de campos, usado em migrações `reshape-fields`). */
  fv?: string;
};
```

**AAD canônica (Domain-Separated):**
```text
AAD = "ember-e2ee:v1" || 0x00 || shard || 0x00 || table || 0x00 || docId || 0x00 || scope || 0x00 || epoch || 0x00 || wkm || 0x00 || sorted(files).join(",")
```
> **Vínculo obrigatório com `docId` em `insert`, `patch` e `replace`:** como os IDs do Ember são ULIDs geráveis no cliente (`packages/server/src/ids.ts`, PLAN §2), o protocolo **sempre vincula o `docId` real de destino na AAD** — sem fallback de campo carregado dentro do envelope (que permitiria a um servidor malicioso copiar `_e2ee` inteiro para uma nova linha). Em `insert` de tabelas `.e2ee()`, o cliente (ou o Worker, nos fluxos `zero-access` como `email` inbound) pré-gera o ULID `<prefix>_<ULID>`, cifra o envelope com esse `docId` na AAD e envia para `ctx.db.insert(table, doc, { id })` (gancho incluído no PR 2, que valida o prefixo da tabela e recusa qualquer `_id` já existente). Assim, mover `_e2ee` entre quaisquer dois documentos (mesmo na mesma tabela, shard, escopo e epoch) ou alterar `_e2ee.files` sempre falha a verificação GCM.

**Regras de codificação inequívoca (fixadas na PR 1, `packages/e2ee/src/crypto/aad.ts`):**
- Todos os componentes são UTF-8 **bem formado** (string com surrogate isolado é recusada: o `TextEncoder` trocaria surrogates diferentes pelo mesmo U+FFFD) e **sem U+0000** (o separador). `shard`, `table`, `docId` e `scope` não podem ser vazios. Qualquer violação lança `E2eeInvalidAad` — nunca é "corrigida" silenciosamente.
- `epoch` é inteiro seguro ≥ 0 (`Number.isSafeInteger`, nunca `-0`) em decimal canônico (sem sinal, sem zeros à esquerda, sem expoente).
- `wkm` é um de `"scope-aes-gcm" | "hpke-x25519" | "hpke-x25519-mlkem768"`.
- `files`: cada `FileId` não vazio, sem `,` nem U+0000; a lista precisa estar em ordem **estritamente crescente pelos bytes UTF-8** (o que também proíbe duplicatas). `sealEnvelope` ordena e deduplica a lista recebida e grava a forma canônica em `_e2ee.files`; `openEnvelope` **recusa** (`E2eeInvalidAad`, `reason: "order" | "duplicate"`) uma lista fora da forma canônica em vez de reordená-la, então reordenar `files` também falha. `files` ausente e `files: []` produzem a mesma AAD (string vazia após o último `0x00`); `sealEnvelope` omite o campo quando não há arquivos.
- O seal recusa nomes de campo com prefixo `$` em **qualquer profundidade** (`E2eeInvalidInput fields reserved`): o JSON tagueado do Ember escreve `{"$bytes": …}`, `{"$int64": …}` e `{"$float": …}`, e um campo do usuário com esse nome voltaria como outro tipo no open. Os campos são lidos uma única vez e validados como valor Ember (`v.any()`) antes de codificar.
- O rótulo `"ember-e2ee:v1"` cobre `v` e `alg` (v1 só tem `aes-256-gcm`); um novo `alg` exige novo rótulo. `gid` e `fv` são dicas de roteamento/migração e **não** entram na AAD (trocar `gid` só aponta para grants de outra DEK, que não abre o payload).

**Encapsulamento da DEK em `wk` (separação de domínio e ligação ao payload):** `wk` é autenticado com a **mesma lista de componentes**, rótulo próprio **e o digest do payload**, `AAD_wk = "ember-e2ee:v1:wk" || 0x00 || shard || … || files || 0x00 || SHA-256(iv || ct || kc)` (o digest tem 32 bytes fixos no fim; `iv` e `kc` têm tamanho fixo, então `iv || ct || kc` é inequívoco). Payload e `wk` nunca autenticam os mesmos bytes, trocar só o `wk` entre documentos falha e trocar `iv`/`ct`/`kc` falha o `wk` (estágio `wk`). O `wk` é calculado por último, sobre o `iv`, o `ct` e o `kc` prontos. Como os três são públicos, `wrapDek(ctx, envelope, dek, key)` reembrulha a mesma DEK sem decifrar o payload, **mas só para o mesmo `(scope, epoch, wkm)`**: a AAD do payload e o `kc` incluem `scope`, `epoch` e `wkm`, então um `wk` feito para outro epoch ou modo desembrulha a DEK e depois falha no payload (`E2eeDecryptFailed`, estágio `payload`). Reembrulhar serve para trocar a chave que embrulha dentro do mesmo epoch (ex.: a Scope Key do mesmo epoch reemitida). Rotação de epoch, `upgrade-pq` e qualquer troca de `wkm` **selam de novo com DEK nova** (decifrar e `sealEnvelope`).
- *Por quê:* sem o digest, `AAD_wk` só cobria o contexto e o `kc` é recalculável por quem tem a DEK. Um grantee, quem tem um link `#k=` ou uma File DEK (em conluio com o servidor) manteria `wk` + `kc` e trocaria `iv`/`ct` por conteúdo escolhido, com a mesma AAD, e o membro abriria com `wkm: "scope-aes-gcm"`, como se um detentor da Scope Key o tivesse escrito. Com o digest, reescrever o payload exige a Scope Key.
- `scope-aes-gcm`: `salt` = 32 bytes aleatórios; `key ‖ iv = HKDF-SHA256(ikm = ScopeKey, salt, info = "ember-e2ee:v1:wk:scope-aes-gcm", 44)`; `wk = salt ‖ AES-256-GCM(key, iv, DEK, AAD_wk)` (80 bytes). Uma chave nova por wrap: sem orçamento de IVs aleatórios por Scope Key, e a Scope Key nunca cifra nada diretamente.
- `hpke-x25519` / `hpke-x25519-mlkem768`: HPKE base mode (`DHKEM(X25519)` 0x0020 ou X-Wing 0x647a, `HKDF-SHA256`, `AES-256-GCM`) com `info = "ember-e2ee:v1:wk:" ‖ wkm` e `aad = AAD_wk`; `wk = enc ‖ ct` (80 ou 1168 bytes).
- Payload: DEK de 256 bits nova a cada `sealEnvelope` + IV aleatório de 96 bits (a DEK cifra uma única mensagem, então reuso de nonce é impossível por construção). A DEK não cifra direto: `prk = HKDF-Extract(salt vazio, DEK)`, `encKey = HKDF-Expand(prk, "ember-e2ee:v1:payload-key", 32)` cifra o payload e `commitKey = HKDF-Expand(prk, "ember-e2ee:v1:commit-key", 32)` faz o commitment.
- Payload decifrado: objeto JSON sem chave com prefixo `_` (`_id`, `_creationTime`, `_e2ee`, `__proto__`…), `constructor` nem `prototype`, tanto no seal (`E2eeInvalidInput reserved`) quanto no open (`E2eeInvalidEnvelope payload`): ao mesclar `{ ...doc, ...fields }` (PR 5) o payload nunca sobrescreve campos de sistema.

**Key commitment (`kc`, fixado no formato v1):** `kc = HMAC-SHA256(commitKey, "ember-e2ee:v1:commit" || 0x00 || AAD)`, 32 bytes. O open recalcula `kc` e compara em tempo constante **antes** de decifrar (nenhum plaintext é produzido sob uma DEK com a qual o envelope não se compromete).
- *Por quê:* AES-GCM não é key-committing ("invisible salamanders": dá para montar um `ct` válido sob duas DEKs, com plaintexts diferentes). Isso importa sempre que a DEK pode vir de mais de um lugar: grants (PR 3), vaults e links `#k=` com senha (PR 4). Com `kc`, um envelope abre para um único plaintext, qualquer que seja a DEK oferecida: um grant ou wrap malicioso que leve a outra DEK falha no `kc`. Como `kc` também cobre a AAD, mover o envelope de documento falha mesmo com a DEK certa.
- Custo: +32 B por documento e um HMAC + HKDF por seal/open. `/envelope` continua sem criptografia (só valida o tamanho).

**Autenticação do remetente e `wkm` esperado (requisito para as PRs 2 e 5):** um envelope `scope-aes-gcm` aberto por `openEnvelope` prova que quem escreveu **o payload e tudo o que a AAD vincula** (shard, table, docId, scope, epoch, wkm, files) tinha a Scope Key: ter só a DEK não basta, porque o `wk` autentica o digest do payload. `gid` e `fv` ficam fora (dicas de roteamento não autenticadas): trocá-los não falha o open. Um envelope `hpke-*` (zero-access) **não autentica o remetente**: qualquer um com a chave **pública** do escopo (o servidor incluído, já que todo escopo tem par HPKE, §5.1) sela um envelope válido para o `docId` real (o digest liga o `wk` ao seu payload, mas qualquer um faz um `wk` novo). Por isso:
- `openEnvelope` só aceita `scope-aes-gcm` por padrão; `hpke-*` exige opt-in explícito com `expect: { wkm }` (um modo ou uma lista), checado antes de pedir a chave ao resolver; o retorno é `{ fields, source: "wk", wkm, scope, epoch, files }`, então quem abre sabe qual modo abriu. Uma chave (dada ou resolvida) de outro modo, ou cujos campos não podem ser lidos (getter que lança), vira `E2eeKeyMissing`; a chave é lida uma única vez.
- `openEnvelopeWithDek` (grants, PR 3) **não verifica o `wk`**: devolve `{ fields, source: "dek", scope, epoch, files }`, **sem `wkm`**, e recusa `expect.wkm` (`E2eeInvalidInput expect`), porque ali o modo não prova nada: qualquer detentor da DEK escreve um payload que abre assim. **PR 3:** a assinatura do grant e a sigchain (§5.3) autenticam **como o chamador obteve a DEK**, não quem escreveu o payload sob ela; nada no caminho da DEK identifica o autor do payload.
- **PR 2 / PR 5:** os modos de encapsulamento aceitos de cada tabela/fluxo precisam ser impostos no open. A fonte é `TableManifest.e2ee.wkms` (declarado em `.e2ee({ wkms })`, padrão `["scope-aes-gcm"]`; não confundir com `.e2ee({ mode })`, que é `optional`/`required`). O middleware passa `expect.wkm` a partir desse campo do schema, nunca do envelope. O **escopo esperado** segue a mesma regra: a PR 5 o deriva do contexto (`org:<org da sessão>`, `user:<usuário>`, ou `<kind>:<doc[field]>` lido do documento, conforme `.e2ee({ scope })`), nunca de `_e2ee.scope`. A checagem de `wkm` e de escopo que o engine faz na escrita (PR 2) é só sanidade: quem tem acesso ao SQLite grava o que quiser, e só o open autentica. Em fluxos zero-access, quando importar quem escreveu, a autenticidade vem de outro lugar (assinatura, sigchain §5.3).
- **Transição `plaintext → scope-aes-gcm` (requisito para as PRs 2, 5 e 7):** o manifesto da tabela declara o conjunto de modos aceitos no open (`TableManifest.e2ee.wkms`, padrão `["scope-aes-gcm"]`). O runner server-side `encrypt` (§7.2, Caminho A) só tem a chave **pública**, então só produz `hpke-*`, e documentos `hpke-*` **nunca** contam como conteúdo autenticado pela Scope Key. Uma tabela cuja política é `scope-aes-gcm` chega lá por um de dois caminhos explícitos:
  1. **`encrypt` client/operator-side** (§7.2, Caminho B): um membro com a Scope Key sela cada documento em claro direto como `scope-aes-gcm`;
  2. **`encrypt` server-side para `hpke-*` + `--direction reseal-scope` client-side:** durante a janela de migração, a política aceita `["scope-aes-gcm", "hpke-…"]`, e `e2eeMeta(doc)` marca os documentos `hpke-*` como `zero-access` (nunca como autor autenticado); depois, um runner com a Scope Key decifra cada `hpke-*` e sela de novo como `scope-aes-gcm` com DEK nova. `ember deploy` recusa tirar `hpke-*` do conjunto aceito enquanto houver documentos nesse modo (mesma contagem por shard de §7.1).
  - **Proveniência do conteúdo migrado (nos dois caminhos):** um documento que era plaintext ou `hpke-*` no servidor tem o conteúdo que o servidor quis, e selá-lo com a Scope Key **não** o torna autenticado: o runner não tem como provar quem escreveu aquele conteúdo. Por isso todo runner que sela conteúdo legado como `scope-aes-gcm` (`encrypt` client-side e `reseal-scope`, e também `rekey`/`upgrade-pq`/`reshape-fields` quando o conteúdo é `"legacy-import"`) publica, antes de gravar cada lote, um evento assinado `legacy_import { table, scope, epoch, root }` na `org_sigchain` (§5.3), onde `root` é a raiz Merkle dos pares `(docId, SHA-256(iv ‖ ct ‖ kc))` que ele selou. No open, o middleware (PR 5) classifica cada envelope `scope-aes-gcm` aberto via `wk`:
    - `"legacy-import"` quando o servidor entrega uma **prova de inclusão** do par num `legacy_import` verificado (conteúdo anterior à migração, autoria não verificada);
    - `"member"` **somente** com uma **prova de não-inclusão do par completo** `(docId, digest)` contra todas as raízes `legacy_import` daquela `(table, scope)`. As folhas são ordenadas pela chave `SHA-256(docId ‖ 0x00 ‖ digest)`, então dois vizinhos adjacentes provam a ausência daquele par exato, e versões diferentes do mesmo `docId` são chaves diferentes. Além disso, o leitor precisa estabelecer que conhece **todas** as raízes: a cabeça da `org_sigchain` que ele usa tem de estar verificada como atual conforme §10, confirmada pelo witness quando há um configurado; sem witness, vale a cabeça fixada e entregue na mesma resposta do envelope, com a idade máxima definida pela política. **Ponto de completude (fechado na revisão da PR 9):** um `legacy_import` ainda pendente (anexado à `org_sigchain`, ainda não admitido pelo witness) não pode faltar no conjunto de raízes que o leitor usa. Duas regras garantem isso juntas: (1) o runner espera `ktCovers(resultado, seu legacy_import)` (a cabeça confirmada pelo witness cobre o evento) **antes** de gravar o lote, então nenhum envelope selado sob um import existe antes de o import estar admitido; (2) o leitor busca o envelope **primeiro** e só depois verifica a cadeia, e usa esse `KtResult` (o witness admite só para a frente, então a cabeça confirmada depois da leitura cobre todo import que precedeu o envelope). Um `KtResult` obtido antes de buscar o envelope não serve como ponto de completude;
    - prova ausente, incompleta ou inválida, ou conjunto de raízes que não se pode provar completo: `"legacy-import"` (fail-closed: nunca `"member"` sem prova).
    O runner assina a raiz do lote e **anexa o evento `legacy_import` à `org_sigchain` antes** de gravar o lote. As escritas vêm depois, em qualquer shard, inclusive tabelas com `.shard(...)` fora do shard da org; não há commit atômico entre shards, e ele não é necessário. Como o evento precede as escritas, não existe janela em que um documento legado esteja gravado sem o evento correspondente. Se o lote falhar, o evento cobre pares que nunca aparecem, o que é inofensivo: a inclusão só rebaixa para `"legacy-import"`. Como o par inclui o digest do payload, uma edição posterior de um membro sai do conjunto. O servidor também não consegue colocar no conjunto um documento novo, porque o evento é assinado por um admin e só cobre o que o runner selou. Um `rekey`, `upgrade-pq` ou `reshape-fields` que sele de novo conteúdo `"legacy-import"` publica um `legacy_import` novo cobrindo os pares novos (a proveniência é herdada, nunca promovida a `"member"`). Conteúdo `"member"` selado de novo continua `"member"`, porque o par novo tem prova de não-inclusão. Nenhum marcador no envelope é usado para proveniência: ela vem só do conjunto assinado.

**Limites (`E2EE_LIMITS`, contra DoS, checados antes de qualquer trabalho):** `scope` ≤ 256, `gid` ≤ 128, `fv` ≤ 64 (unidades UTF-16), `ct` ≤ 2 MiB (o limite de documento do engine), `files` ≤ 256 ids de até 128 cada. `openEnvelope` trabalha sobre uma cópia congelada do envelope e do `doc` (bytes e `files` copiados uma vez, ao validar), então mutar o objeto do chamador durante o open não muda o que é verificado nem o que é decifrado. `sealEnvelope` lê cada opção (`key`, `gid`, `fv`, `files`, `fields`) uma única vez, antes do primeiro `await`, e aplica os limites de `files` durante a leitura (tamanho de cada id, duplicatas descartadas, no máximo 256 distintos), antes de codificar ou ordenar. `isE2eeEnvelope` exige `files` na forma canônica (o que a AAD aceita).

---

## 4. Schema Opt-in / Opt-out (`.e2ee()`) e Ganchos Mínimos no Core

### 4.1 API de Schema (`packages/server/src/schema.ts`)

Extensão aditiva em `TableDefinition`, sem duplicar tabelas ou campos:

```ts
export type E2eeTableConfig<F extends string = string> = {
  /** "optional": permite coexistência plaintext + cifrado (toggle por org/escopo). "required": só aceita cifrado. */
  mode: "optional" | "required";
  /** Como resolver o escopo da chave de cada documento (usado no cliente e em validações). */
  scope:
    | "org"
    | "user"
    | { kind: string; field: F };
  /** Opt-in: cifra apenas estes campos de primeiro nível. Mutuamente exclusivo com `exclude`. */
  fields?: readonly F[];
  /** Opt-out: cifra TODOS os campos da tabela EXCETO os listados (default seguro contra esquecer campos novos). */
  exclude?: readonly F[];
  /**
   * Blind indexes opt-in explícitos: campos derivados HMAC-SHA256 (armazenados em colunas `_bi_<name>`)
   * para igualdade exata no servidor. Aceita apenas campos cobertos pela lista cifrada.
   */
  blindIndexes?: Record<string, { field: F; normalize?: "lowercase" | "email" | "exact" }>;
};
```

**Regras validadas em `defineSchema()` (falha rápida em tempo de definição/build):**
1. Exatamente um de `fields` ou `exclude` deve ser fornecido (e resultar em ≥ 1 campo cifrável).
2. O campo de `.shard(...)` e o campo de `scope.field` **não podem** estar na lista de campos cifrados (são metadados de roteamento).
3. Se `mode: "required"`:
   - Qualquer `.index()`, `.searchIndex()`, `.vectorIndex()`, `.aiSearchIndex()` ou `.aggregate()` referenciando um campo cifrado **lança erro em `defineSchema()`**.
   - Se a tabela precisa de igualdade exata sobre um campo cifrado, o dev declara `blindIndexes` e indexa o campo `_bi_<name>` explicitamente.
4. Se `mode: "optional"`:
   - `.index()` sobre campo cifrável é permitido e tratado como **esparso** quando o doc tem `_e2ee` (o valor do campo é `undefined` → `NULL` → fora do índice parcial!).
   - `.searchIndex()` (FTS5) gera triggers com guard `WHEN new."_e2ee" IS NULL` (e `old."_e2ee" IS NULL` no delete/update), economizando linhas escritas no FTS5 para docs cifrados e mantendo busca server-side intacta para docs em claro.
   - `.vectorIndex()` / `.aiSearchIndex()` / `.aggregate()` pulam automaticamente documentos onde `_e2ee` está presente (outbox não enfileira docs cifrados).

### 4.2 Armazenamento no SQLite (`layout.ts`, `ddl.ts`, `engine.ts`, `files.ts`)

1. **`layoutOf()` (`packages/server/src/layout.ts`):**
   - Campos de primeiro nível cobertos por `.e2ee()` continuam tendo suas colunas tipadas normais no modo `optional` (mas sempre **nullable** no SQLite — já são nullable em `ddl.ts`, pois `createTableSql` só põe `NOT NULL` em `_id`, `_creationTime`, `_json`).
   - Em `mode: "required"`, campos cobertos por `.e2ee()` **não criam colunas SQLite** (economiza limite de 64 colunas e espaço); apenas os metadados em claro + `_e2ee` (em `_json` ou coluna `BLOB` dedicada `"_e2ee"`) existem.
   - **Decisão recomendada para storage de `_e2ee`:** coluna dedicada `"_e2ee" BLOB` (ou `TEXT` JSON canônico) nas tabelas com `.e2ee()` — facilita `WHERE "_e2ee" IS NULL` / `IS NOT NULL` em triggers FTS5, contagens de migração e índices parciais sem tocar `_json`!
2. **Validação em `engine.ts` (`insert`, `patch`, `replace`):**
   - `doc` sem `_e2ee`:
     - Se `mode === "required"` → `EmberError("ValidationError", "e2ee: table <t> requires encrypted writes")`.
     - Se `mode === "optional"` → validação normal contra o validador completo da tabela.
   - `doc` com `_e2ee`:
     - Valida `_e2ee` contra o shape `E2eeEnvelope`.
     - **Proíbe** presença de qualquer campo coberto por `.e2ee()` no documento em claro (se presente → `EmberError("ValidationError", "e2ee: plaintext fields not allowed alongside _e2ee")`).
     - Valida todos os campos **não cifrados** normalmente (obrigatórios/opcionais/refinamentos).
     - Em `patch(id, partial)`: se o documento armazenado tem `_e2ee`, permite atualizar metadados em claro (ex.: `folder`, `readAt`) **sem** precisar re-cifrar `_e2ee`; para alterar campos cifrados, o cliente envia o novo `_e2ee` completo. Recusa `patch` tentando setar campo cifrável em claro num doc que tem `_e2ee` (a menos que seja uma operação explícita de `replace` removendo `_e2ee` em modo `optional`).
3. **Refcount de arquivos (`packages/server/src/files.ts`):**
   - `shapeHasFiles()` retorna `true` se a tabela tem `.e2ee()` e algum campo cifrado contém `v.file()`.
   - `collectFiles()` extrai `doc._e2ee.files` automaticamente quando `_e2ee` está presente (e os campos normais quando está em claro).
   - Transação atômica garante que `refcount` de blobs cifrados no R2 nunca fique negativo nem deixe o GC apagar anexos vivos.

### 4.3 DX de Funções e Codegen (`packages/cli/src/codegen`)

1. **No Servidor (`_generated/dataModel.d.ts` e `server.d.ts`):**
   - Tabela com `.e2ee({ mode: "required", fields: ["subject", "body"] })`:
     ```ts
     type Doc<"messages"> = {
       _id: Id<"messages">;
       _creationTime: number;
       orgId: Id<"orgs">;
       mailboxId: Id<"mailboxes">;
       receivedAt: number;
       _e2ee: E2eeEnvelope;
     };
     ```
     (O TypeScript **impede** acessar `doc.subject` no servidor!)
   - Tabela com `.e2ee({ mode: "optional", fields: ["subject", "body"] })`:
     ```ts
     type Doc<"messages"> =
       | { _id: Id<"messages">; _creationTime: number; orgId: Id<"orgs">; mailboxId: Id<"mailboxes">; receivedAt: number; _e2ee?: undefined; subject: string; body: string; attachments: FileId[] }
       | { _id: Id<"messages">; _creationTime: number; orgId: Id<"orgs">; mailboxId: Id<"mailboxes">; receivedAt: number; _e2ee: E2eeEnvelope; subject?: undefined; body?: undefined; attachments?: undefined };
     ```
     Um simples `if (!doc._e2ee)` estreita o tipo perfeitamente no servidor.
   - **Helper de args em mutations (`e2eeTableArgs` / opção `e2ee` em `mutation()`):**
     ```ts
     export const send = mutation({
       e2ee: { table: "messages" }, // informa ao codegen e ao cliente o mapeamento dos campos cifráveis!
       args: { mailboxId: v.id("mailboxes"), subject: v.string(), body: v.string(), attachments: v.array(v.file()) },
       handler: (ctx, args) => {
         // `args` já vem tipado como união (plaintext | { mailboxId, _e2ee })!
         return ctx.db.insert("messages", { ...args, orgId: ctx.auth.orgId, receivedAt: ctx.now() });
       },
     });
     ```
2. **No Cliente (`_generated/api.d.ts` + plugin E2EE):**
   - `manifest.json` inclui metadado leve `e2ee` nas tabelas e funções marcadas (sem incluir nenhuma dependência de crypto no core).
   - No cliente com o plugin E2EE instalado, o `api.d.ts` expõe os **argumentos em claro** (`{ mailboxId, subject, body, attachments }`) na chamada de `useMutation(api.messages.send)` e os **documentos reconstruídos em claro** (`{ _id, orgId, mailboxId, subject, body, attachments }`) no retorno de `useQuery` / `usePaginatedQuery` / `emberQuery`.
   - O objeto retornado pode opcionalmente carregar um símbolo/metadado não-enumerável ou helper `e2eeMeta(doc)` (`{ encrypted: boolean, verified: boolean, scope, epoch, mode: "e2ee" | "zero-access" | "plaintext" }`) para a UI renderizar o cadeado/verificação sem poluir os dados.

---

## 5. Hierarquia de Chaves, Sigchains, Anti-Downgrade e Compartilhamento estilo Proton

### 5.1 Árvore de chaves

```text
User Root (no dispositivo, nunca sai em claro)
 ├── Master Identity Key (Ed25519 [+ ML-DSA-65 em pq-hybrid]) — assina Sigchain do usuário e dispositivos
 ├── User Key (X25519 [+ ML-KEM-768]) — recebe keyboxes (Org Keys, Direct Grants)
 └── Device Key(s) (Ed25519 + X25519 [+ ML-KEM-768]) — assinadas pela Master Identity Key
       │
       ▼ unwrap (HPKE classic ou pq-hybrid)
Org Key (por epoch N, simétrica AES-256 + par HPKE público da Org p/ zero-access e convites)
 ├── Org Identity Key / Admin Quorum (assinado na Sigchain da Org)
 ├── [Opcional] Org Admin Recovery Key (escrow de escopos corporativos quando `adminRecovery: true`)
 │     │
 │     ▼ unwrap
 ├── Scope / Mailbox / Folder / Team Key (por epoch M, simétrica AES-256 + par HPKE público p/ zero-access inbound)
 │     │
 │     ▼ unwrap (embutido no campo `_e2ee.wk` — 0 linhas extras no DO!)
 │   Item DEK (AES-256 aleatória por documento / email / arquivo)
 │
 └── Compartilhamentos extras (tabela `e2ee_grants` — só criada quando o item é compartilhado fora do seu escopo dono!)
       ├── Direct User Grant: Item DEK encapsulada via HPKE para User Key de outro membro ou convidado externo (inter-org)
       ├── Team / Scope Grant: Item DEK encapsulada para outra Scope Key (ex.: encaminhar/compartilhar com `team:financeiro`)
       └── External Link Grant: Item DEK encapsulada por `HKDF(urlFragmentKey, optionalPasswordScrypt)` — com `expiresAt`, `maxAccesses`, `revokedAt`
```

### 5.2 Grants híbridos (otimização de custo no DO SQLite)

Pelo `PLAN.md §19`, o custo de escrita no Ember é proporcional às linhas escritas no DO SQLite.
- **95% dos documentos (pertencem a 1 escopo):** a `Item DEK` vai embutida em `_e2ee.wk`, encapsulada pela `Scope Key` `(scope, epoch)` (ou HPKE para chave pública do escopo no modo `zero-access`). **Custo extra no SQLite: 0 linhas.**
- **5% dos documentos (compartilhados pontualmente):** ao chamar `e2ee.share(item, target)`, o cliente:
  1. Decifra a `Item DEK` localmente (sem baixar ou re-cifrar o arquivo no R2 nem o corpo do email!);
  2. Re-encapsula a `Item DEK` para o alvo (usuário, time, outra org, ou chave de link `#k=...` + senha opcional);
  3. Grava 1 linha em `e2ee_grants` (indexada por `gid` e por `target`). **Compartilhar um arquivo de 500 MB ou uma thread inteira é O(1).**
- **Revogação:**
  - *Forward revocation* (membro saiu da org/time/caixa): admin gera `epoch + 1` na sigchain da org/escopo e publica keyboxes só para membros ativos. Novos dados já usam `epoch + 1`.
  - *Revogação de grant pontual / link:* marca `revokedAt` em `e2ee_grants` (ou deleta a linha); o servidor deixa de servir o grant imediatamente. Para revogação retroativa contra quem possa ter salvo a DEK, o cliente pode acionar rotação da DEK (`rekey`) daquele item.
  - *Grants num `rekey` (requisito para as PRs 3 e 7):* o `rekey` troca a DEK, e a AAD do payload e o `kc` vinculam a DEK (§3.2), então **nenhum grant antigo do item abre o envelope novo**. Na **mesma mutation CAS** que grava o envelope novo, o runner:
    1. para cada linha de `e2ee_grants` do item cujo alvo **continua autorizado** (sem `revokedAt`, não expirada, alvo ativo na sigchain), re-encapsula a DEK nova para o mesmo alvo e substitui o wrap (mesmo `gid`; a linha guarda o `kc` do envelope que ela abre, que muda junto com a DEK);
    2. **apaga** as linhas dos alvos que devem perder acesso (a razão de ser do `rekey` retroativo) e as que já têm `revokedAt`;
    3. marca como revogados os links `#k=…`: a chave do fragmento nunca passa pelo servidor nem pelo runner, então não dá para re-encapsular, e o dono precisa reemitir o link (a UI avisa).
    Um grant cujo `kc` não é o do envelope atual falha no `kc`. Um descompasso desses sozinho não prova adulteração (pode ser um `rekey` em andamento), então o cliente rebusca **envelope e grant juntos**, numa só query e no mesmo snapshot do shard, e repete a checagem com esse par, até 3 tentativas com backoff. Se o par ainda divergir, o item fica indisponível para aquele usuário (`E2eeKeyMissing`, UI "acesso desatualizado: peça para compartilhar de novo"). Um alerta de adulteração só é disparado quando o `kc` do próprio envelope falha com a DEK desembrulhada do `wk`.
  - *Share concorrente com `rekey`:* as duas mutations são CAS e o DO as serializa. O `share` grava a linha com o `kc` do envelope que ele leu e **recusa** (o cliente relê o envelope, desembrulha a DEK atual e tenta de novo) se o `kc` atual do item for outro. O `rekey` é CAS sobre **as duas coisas que leu**: o `kc` do envelope de origem (se outro `rekey`, um `upgrade-pq` ou uma edição gravou um envelope novo nesse meio-tempo, ele recusa em vez de sobrescrevê-lo com conteúdo derivado de uma leitura obsoleta) e o conjunto de grants do item, por um contador `grantsVersion` incrementado em toda escrita em `e2ee_grants` daquele item. Se qualquer um dos dois mudou até o commit, ele relê, decifra e re-encapsula de novo. Assim, nenhuma ordem de commit deixa um grant autorizado preso a uma DEK antiga.

### 5.3 Sigchains e Anti-Downgrade

1. **Sigchain do Usuário (`user_sigchain`):** hash-chain append-only (`chainGen`, `seq`, `prevHash`, `type`, `payload`, `sig` pela `Master Identity Key`):
   - Eventos: `init` (`seq = 1`, `prevHash = null`), `add_device`, `revoke_device`, `rotate_user_key`, `upgrade_pq`, `recovery_reset` (inicia nova geração `chainGen + 1`, `seq = 1` com nova `Master Identity Key` após re-autenticação no Better Auth/IdP quando o dono perdeu a chave raiz anterior ou precisa substituir um `init` estrangeiro; ver §10).
2. **Sigchain da Org (`org_sigchain`, vive no shard da org):** hash-chain append-only (`chainGen`, `seq`, `prevHash`, `type`, `payload`, `sig`) assinada por um admin válido na própria cadeia:
   - Eventos: `org_init` (`chainGen = 1`, `seq = 1`, `prevHash = null`, payload `{ orgId, orgRootKey, creatorUserId }` coassinado pela `orgRootKey` e pela `Master Identity Key` do criador verificada na `user_sigchain` dele — única fonte autoritativa da inicialização da org), `set_policy` (liga/desliga E2EE, escolhe módulos, `suite: "classic" | "pq-hybrid"`, `verificationMode`, `adminRecovery`), `add_admin`, `remove_admin`, `add_member_key`, `remove_member`, `rotate_org_epoch`, `create_scope`, `rotate_scope_epoch`, `recovery_reset` (inicia `chainGen + 1`, `seq = 1`, autorizado pelo quorum de admins/owner da org + re-autenticação forte; ver §10).
   - **Anti-downgrade:**
     - Todo cliente persiste localmente o pin `(orgId, chainGen, lastSeq, lastHash, pinnedPolicy)` da sigchain verificada.
     - Na mesma `chainGen`, recusa qualquer cabeça com `latestSeq < lastSeq`, qualquer hash diferente no mesmo `(chainGen, lastSeq)` ou qualquer cabeça que não estenda `lastHash` via `prevHash`. Quando `chainGen` avança via `recovery_reset` (`chainGen + 1`, `seq = 1`), nunca aceita silenciosamente: aplica re-verificação out-of-band (`strict`) ou confirmação explícita (`tofu-alert`), conforme §10.
     - Se o servidor responder que a org está em `plaintext`, mas o cliente tem `pinnedPolicy.enabled === true`, o cliente **bloqueia escritas em claro** e exige o novo elo assinado `set_policy { enabled: false }` da sigchain (validando a assinatura contra um admin válido da cadeia anterior!).
     - Mesmo com elo assinado desligando E2EE, o cliente exibe um estado explícito `policyChanged` para o usuário confirmar antes de enviar novos dados em claro.
3. **Integração com Better Auth (`packages/auth`):**
   - `e2eeComponent` valida que o chamador autenticado (`ctx.auth`) tem papel `owner`/`admin` na `organization` do Better Auth ao anexar eventos administrativos na `org_sigchain` (defesa em profundidade: servidor exige papel do Better Auth **e** clientes exigem assinatura criptográfica da sigchain!).
   - Ao sair (`signOut`) ou `authExpired`, o cliente zera todas as chaves em memória (`Uint8Array.fill(0)` + descarte de `CryptoKey`s) e notifica outras abas no `multiTab`.

### 5.4 Topologia de Shards do `e2eeComponent`

- **No shard da Org / Tenant (padrão):** `org_sigchain`, `scopes`, `scope_keyboxes`, `e2ee_grants`, `migration_jobs`, `kt_org_log`. Leituras/escritas 100% locais à org, sem gargalo global!
- **Diretório de Identidades e Dispositivos (`users`, `user_sigchain`, `user_devices`, `user_vaults`):**
  - Configurável no `app.use(e2eeComponent, { config: { directoryMode } })`:
    - `"replicated"` (padrão para apps até ~50k usuários): tabela `.replicated()` no `global:main` replicada com 0 RTT para todos os shards (ideal para `email` `onInbound` e lookup instantâneo de chaves públicas inter-org).
    - `"sharded"` (apps massivos): shard dedicado `e2ee_dir:<userId>` consultado via action/RPC sob demanda (evita replicar milhões de usuários para cada shard).

---

## 6. Key Custody, Onboarding, Pareamento e Backup/Exportação

### 6.1 Desbloqueio e Custódia de Chaves (Web + React Native/Expo)

Todos os métodos desbloqueiam a mesma **User Master Key (256 bits)** — o usuário pode ter múltiplos métodos ativos em paralelo (slots no `user_vault` cifrado no servidor):

1. **Passkey PRF (WebAuthn, caminho principal na Web/iOS/Android modernos):** deriva uma KEK via extensão PRF da Passkey (integra com o plugin `passkey` do `@freecorps/ember-auth`) e desbloqueia o slot no `user_vault` com biometria, sem digitar senha.
2. **Recovery Key de 256 bits (obrigatória na criação da conta cifrada):** gerada localmente (ex.: 24 palavras BIP-39 ou código base32 legível com checksum), envolve diretamente a Master Key. O pacote exporta `createRecoveryKit()` (dados estruturados + QR payload) para o app gerar PDF/cartão imprimível.
3. **Passphrase (`scrypt`):** opção universal (funciona em Web, Expo Go, navegadores sem PRF). A passphrase **nunca** sai do cliente; `scrypt` roda em Web Worker na Web para não travar a UI.
4. **Pareamento Dispositivo-a-Dispositivo (QR / SAS sobre canal `ephemeral`):**
   - Dispositivo novo gera par efêmero X25519 (X-Wing em `pq-hybrid`) e um `r_N` aleatório, e exibe o QR, que compromete o `hello` (chaves e `H(r_N)`);
   - Dispositivo já desbloqueado lê o QR, abre canal efêmero autenticado (`ephemeral`, 0 linhas no SQLite) e encapsula para a chave do novo (`kem` sem campo livre); o novo fixa esse `kem` e só então revela `r_N` (**commit-then-reveal**: quem intercepta precisa escolher o próprio `kem` sem conhecer `r_N`, então cada **leitura do QR em E** vale uma única tentativa de 10⁻⁶ ≈ 2⁻²⁰ de casar o SAS: um relay que fixou N no próprio `kem` ganha uma tentativa nova a cada vez que E lê o mesmo QR, até `expiresAt + clockSkewMs`, e por isso o app **não** refaz `joinPairing` em silêncio com o mesmo QR depois de um erro, pede um QR novo); o SAS (6 dígitos/emojis) e as chaves de sessão cobrem `qr ‖ hello ‖ kem ‖ r_N`;
   - os usuários confirmam o SAS; o desbloqueado assina o novo dispositivo na `user_sigchain` e transfere a Master Key cifrada ponta a ponta;
   - dispositivo novo sem pin confere a Master Key contra a cadeia que o servidor serve (TOFU): contra um servidor que também viu o QR e forja a cadeia inteira, o SAS é a única autenticação;
   - sem dispositivo fantasma: depois que a co-assinatura de N sai, o elo pode ser commitado aconteça o que acontecer com o canal. E não termina (cancel, deadline, `abort` do peer) com um `append` pendente: espera o desfecho e nunca avisa N de uma recusa que não houve; com o `append` resolvido, o resultado é o dispositivo adicionado, mesmo que o `done` falhe. N reconcilia no deadline ou no `abort` do peer relendo a cadeia verificada (cada leitura limitada por `reconcileMs`); depois da co-assinatura N nunca reporta falha (um elo ausente não prova nada: o `append` do app pode estourar o timeout e ainda commitar, uma réplica pode estar atrasada e o `abort` não é autenticado); sem achar o elo na janela, `result` resolve `{ status: "unknown" }` com as chaves entregues ao chamador (`pairedLinkInChain` decide depois, sobre um estado verificado posterior; o `null` dele só significa ausência contra um servidor honesto com leitura posterior ao commit). Em E, um `append` que rejeita significa "não confirmado": o `append` do app precisa ter timeout próprio, deve rejeitar só em recusa definitiva quando puder, e a UI confere a lista de dispositivos depois dessa falha.
5. **Org Admin Recovery (opt-in por org):** quando `adminRecovery: true` na sigchain da org, escopos corporativos têm um keybox adicional cifrado para a `Org Recovery Key` (guardada pelos admins). Se um funcionário perde todos os dispositivos e sua Recovery Key, um admin re-emite o acesso do funcionário aos escopos corporativos sem perda de dados.

**Requisito para a PR 4 (herdado da revisão da PR 1, §3.2): wraps sob chave de baixa entropia.** Todo wrap sob uma chave derivada de algo adivinhável (passphrase, senha de link `#k=` com senha, qualquer KEK via `scrypt`) precisa:
- ser **key-committing**, com a mesma separação do envelope: `HKDF` da chave derivada em `encKey` e `commitKey` com rótulos distintos, e um commitment `HMAC-SHA256(commitKey, rótulo || 0x00 || AAD)` verificado em tempo constante **antes** de decifrar. AES-GCM sozinho não é key-committing: um servidor malicioso montaria um ciphertext que abre sob várias senhas candidatas e descobriria qual é a certa por particionamento ("partitioning oracle"), testando muitas por tentativa;
- falhar de forma **indistinguível para o servidor** no estágio do wrap e no estágio do payload: mesmo código de erro, mesmos dados, mesmo comportamento observável (nenhum pedido extra, nenhuma escrita, nenhum tempo distinguível que o cliente reporte) entre "senha errada" e "payload adulterado", para que nenhuma das duas falhas sirva de oráculo;
- usar parâmetros `scrypt` com o piso fixo da §3.1 (os parâmetros lidos do servidor nunca baixam o custo);
- autenticar na **AAD do wrap** o propósito (rótulo próprio, ex.: `"ember-e2ee:v1:vault"` / `"ember-e2ee:v1:link"`), os ids do contexto (usuário, vault, link) e os parâmetros `scrypt` na forma codificada canônica (`scrypt$1$N=…,r=…,p=…,l=…$<salt>`), com a mesma codificação inequívoca da §3.2. Assim o servidor não move um wrap entre links ou vaults, não reaproveita um wrap de outro propósito e não troca os parâmetros (nem o salt) sem que o open falhe.

### 6.2 Backup e Exportação Portátil Cifrada

Recurso de primeira classe em `@freecorps/ember-e2ee/backup`:
- **Exportação streaming (`.ember-backup`):** cliente (ou CLI local) percorre tabelas selecionadas + arquivos referenciados no R2 em streaming, gerando um arquivo empacotado:
  - Modo **cifrado** (padrão): cifrado com `AES-256-GCM` em chunks de 1 MiB usando a Recovery Key ou uma passphrase escolhida pelo usuário no momento do export;
  - Modo **plaintext** (opt-in explícito e auditado via `audit.log`): para portabilidade/compliance (LGPD/GDPR).
- **Manifesto assinado:** inclui timestamp, versão do schema, contagem de registros/arquivos, SHA-256 de cada entrada e assinatura `Ed25519` (+ `ML-DSA-65` em `pq-hybrid`).
- **Importação/Restauração verificada:** valida assinatura e hashes antes de gravar, re-cifra para o escopo/epoch de destino se necessário e mantém integridade dos `FileId`s no R2.

---

## 7. Migrações Seguras de Criptografia (Schema + Dados + CLI)

Migrar criptografia é computacionalmente caro e irreversível se feito sem controle. O design separa **proteção no deploy** de **execução controlada em lotes**.

### 7.1 Guards em `migrate.ts` e `ember deploy`

Segue exatamente o padrão de `--allow-schema-rollback` em `packages/cli/src/deploy/preflight.ts` e `schema-history.ts`:

| Mudança no `.e2ee()` | Comportamento padrão do `migrate.ts` / `ember deploy` | Como autorizar / executar |
|---|---|---|
| Adicionar `.e2ee({ mode: "optional", ... })` a tabela existente | **Permitido** (sem rewrite imediato; adiciona coluna `"_e2ee"`, atualiza triggers FTS5 com guard `WHEN new."_e2ee" IS NULL`). | Normal (zero downtime; dados antigos seguem em claro até rodar `ember e2ee migrate --direction encrypt`). |
| Mudar `mode: "optional" → "required"` com docs em claro existentes | **RECUSADO** (reporta contagem exata de docs ainda em claro por shard). | Primeiro rodar `ember e2ee migrate --direction encrypt` até 0 docs em claro; depois deploy normal (ou `--allow-e2ee-migration` em staging/dev se vazio). |
| Alterar `fields` / `exclude` ou o contrato do payload com docs cifrados existentes | **RECUSADO** por padrão (mudaria o conjunto de campos dentro de `_e2ee` e quebraria leitura se não versionado). Desde a PR 2, o planner recusa com a contagem (`MigrationStep.e2ee: "field"`): um campo que sai do conjunto ou do documento; um campo cifrado que muda de tipo de modo que o tipo novo não aceita todo valor do antigo (`shapeAccepts`); um campo cifrado que passa de opcional a obrigatório; um campo cifrado obrigatório novo (inclusive via `exclude` ou vindo do claro), que os payloads antigos não têm. Também recusa `scope` que muda (`"scope"`), a perda do último `v.file()` com `_e2ee.files` não vazio (`"files"`) e um blind index que muda de `field` ou de `normalize` enquanto há documentos com o `_bi_*` dele (`"blindIndex"`: os valores antigos casariam errado). **Aceitos com docs cifrados:** campo cifrado opcional novo, campo cifrado que passa de obrigatório a opcional ou que só é alargado, e blind index novo ou removido, porque os envelopes antigos continuam decifrando dentro do schema. | `ember deploy --allow-e2ee-migration` (ativa modo de transição onde `fv` antigo continua sendo lido/decifrado normalmente) + `ember e2ee migrate --direction reshape-fields`. `reshape-fields` é só para mudanças de **campo**. |
| Remover um modo de `wkms` com docs selados nesse modo | **RECUSADO** desde a PR 2, com a contagem dos docs nesse modo (`MigrationStep.e2ee: "wkm"`, `json_extract("_e2ee", '$.wkm')`). O `wkm` esperado no open vem do schema/política (`TableManifest.e2ee.wkms`), então tirar o modo antes de re-selar deixaria esses docs sem abrir. | Não é `reshape-fields`: segue a sequência da §3.2. (1) Manter o modo antigo em `wkms`; (2) re-selar os docs afetados (`--direction reseal-scope` para `hpke-*` → `scope-aes-gcm`, ou `rekey`/`upgrade-pq`, todos com DEK nova); (3) só então remover o modo. O deploy não tira `hpke-*` de `wkms` enquanto houver docs nesse modo. |
| Remover `.e2ee()` ou `required → optional` (downgrade) com docs cifrados | **RECUSADO** por padrão (`E2eeDowngradeError`). Na PR 2, remover `.e2ee()` com docs cifrados já é recusado pelo planner (`_e2ee` sairia com dados), mas **`required → optional` com docs cifrados é aceito**: o planner só vê a coluna `_e2ee` ficar opcional, o que não perde dado. O guard `E2eeDowngradeError` dessa transição é requisito explícito da PR 7. | Exige `--allow-e2ee-downgrade` no deploy; para remover `.e2ee()` de vez, exige primeiro `ember e2ee migrate --direction decrypt` até 0 docs cifrados. |

### 7.2 Runner de Migração de Dados (`ember e2ee migrate` + Dashboard)

Dois caminhos fundamentalmente diferentes (porque o servidor **nunca** tem chave privada):

1. **Caminho A — `plaintext → encrypted` (`--direction encrypt` — Zero-Access Server-Side):**
   - Cifrar exige **apenas a chave pública** do escopo/org (HPKE `classic` ou `pq-hybrid`)!
   - Roda no servidor sobre `@freecorps/ember-migrations` + `@freecorps/ember-workpool`:
     - Lotes pequenos e seguros (padrão: `batchSize: 50`, teto configurável de CPU/linhas por turno para nunca bater nos limites do DO — 1s CPU, 8k rowsWritten).
     - **Nota sobre D6 (mutations síncronas):** como HPKE/WebCrypto é assíncrono, a action lê um lote (`runQuery`), calcula o hash canônico SHA-256 (`toJSONValue`) de cada documento retornado (junto com `_id` e `_creationTime`), cifra os documentos em memória no Worker (fora do DO!) vinculando o `docId` na AAD e grava via `runMutation` atômica com **CAS obrigatório por hash/versão exata do documento lido** (`expectedDocHash`, nunca apenas `expectedPlain: true`, que sobrescreveria edições concorrentes em plaintext com ciphertext obsoleto). Dentro da transação, a mutation recalcula o hash canônico da linha atual e verifica que `_e2ee` continua ausente; em caso de divergência, aborta aquele item sem sobrescrever o valor mais novo e o reprocessa no próximo turno.
     - Cursor persistido, pausável/retomável (`pause` / `resume` / `cancel`), progresso visível na CLI e na tela do Dashboard.
   - Arquivos `v.file()` referenciados nos campos sendo cifrados: migrados em chunks no Worker (baixa do R2, cifra com `File DEK` fresca em chunks, sobe novo objeto cifrado no R2, atualiza `_e2ee` + `_e2ee.files` na mesma transação; o blob plaintext antigo tem `refcount` zerado e sai no GC!).

2. **Caminho B — `encrypted → plaintext` (`decrypt`), `rekey` (rotação retroativa), `upgrade-pq` (clássico → PQ-hybrid) ou `reshape-fields` (Client/Operator-Side):**
   - **O servidor não tem a chave privada**, então roda em um **runner autorizado no lado do cliente** (Web Worker no painel de admin do app **ou** CLI local `ember e2ee migrate --direction decrypt|rekey|upgrade-pq --key-file ...` usando a Recovery Key / Org Key):
     - Lê lotes paginados por cursor (`_creationTime, _id`), transforma no cliente com `concurrency` e `rateLimit` configuráveis (evitando saturar o DO), envia via mutation CAS idempotente (com checkpoint persistido no servidor em `e2ee_migrations` para retomar se a conexão cair).
     - **Precondição do CAS no Caminho B:** toda mutation de `decrypt`, `rekey`, `upgrade-pq` e `reshape-fields` compara o `kc` do envelope que o runner leu com o `_e2ee.kc` atual da linha (o `kc` muda a cada DEK nova e é vinculado à AAD, então identifica exatamente a versão cifrada lida). Se a linha mudou, porque `_e2ee` foi trocado ou removido ou o documento foi apagado, a mutation não grava nada daquele item e o runner o reprocessa no próximo lote a partir da leitura nova. `rekey` também compara `grantsVersion` (§5.2).
     - Exige confirmação explícita (digitada na CLI ou no Dashboard) e grava evento em `audit.log` + `org_sigchain` quando muda política.
     - **`rekey` com epoch novo, `upgrade-pq` e troca de `wkm` selam de novo com DEK nova** (decifrar + `sealEnvelope`): a AAD do payload e o `kc` vinculam `(scope, epoch, wkm)`, então só reembrulhar a DEK (`wrapDek`) falharia no open (estágio `payload`). `wrapDek` sem decifrar o payload só vale para o mesmo `(scope, epoch, wkm)`, por exemplo para trocar a chave que embrulha dentro do mesmo epoch (§3.2).

3. **Convivência em estado misto:**
   - Em qualquer ponto da migração (0%, 37%, pausada ou 100%), leituras, escritas, paginação, offline e **pesquisa** funcionam normalmente sem downtime.

---

## 8. Pesquisa Completa (Plaintext, Cifrado e Tabelas Mistas)

Garantir que a busca funcione **por completo** — quer todos os documentos estejam em claro, todos cifrados, ou **misturados na mesma tabela** — é um requisito central.

### 8.1 Arquitetura do Motor de Busca Híbrido (`e2ee.search` / `useE2eeSearch`)

```text
Consulta de busca do usuário: query("fatura outubro", { filter: { mailboxId } })
       │
       ├── Escopo 100% plaintext (0 docs cifrados no shard/escopo)
       │        └──▶ .searchIndex() direto no servidor (FTS5 do DO) — 0 overhead!
       │
       └── Escopo 100% cifrado OU Misto (plaintext + cifrados)
                ├──▶ [Paralelo 1] FTS5 Local no Cliente (mesmo tokenizer do servidor:
                │                  `unicode61 remove_diacritics 2` ou `trigram`, BM25, snippet, highlight)
                │                  • Indexa todos os docs cifrados decifrados do escopo
                │                  • Indexa também docs em claro que já estão na réplica local
                │
                ├──▶ [Paralelo 2 — só no modo Misto] .searchIndex() no Servidor
                │                  • Cobre docs em claro antigos ainda não baixados no cache local
                │                  • Triggers FTS5 do servidor já excluem docs com `_e2ee IS NOT NULL`
                │
                └──▶ Fusão Determinística no Cliente:
                                   • Dedup por `_id`
                                   • Reciprocal Rank Fusion (RRF) / BM25 normalizado
                                   • Aplica `filterFields` (metadados em claro no servidor+local; campos cifrados no local)
                                   • Gera `snippet` / `highlight` idênticos para ambos os lados
```

### 8.2 Cobertura Completa de Histórico Cifrado (estilo Proton Encrypted Search)

- **Problema real:** numa caixa com 50.000 emails cifrados, o cliente não pode travar esperando baixar tudo no primeiro load.
- **Solução:**
  1. Um **Search Indexer Worker** em background faz backfill paginado dos docs cifrados do escopo (dos mais recentes aos mais antigos), decifra em lotes pequenos (sem travar a main thread) e alimenta o índice FTS5 local. **Proteção atômica contra race com `lock()`, escritas obsoletas e deletes:**
     - **Atomicidade com `lock()`:** a checagem de `unlockGeneration` (§8.3), cada escrita no FTS5 (`INSERT`/`UPDATE`/`DELETE`) e o purge de `lock()`/`signOut`/`authExpired` (que limpa o índice FTS5 `:memory:` e a tabela de watermarks juntos) executam **atomicamente sem interleaving** dentro de uma única seção síncrona do Worker (sem `await` entre checar e escrever, ou serializados na mesma fila single-writer do purge). Em caso de divergência de `unlockGeneration`, o lote inteiro é descartado sem gravar nenhum plaintext no índice.
     - **Ordenação monotônica e tombstones de delete:** o indexer mantém por `docId` um watermark `(shardVersion, digest, deleted: boolean)` (usando a versão monotônica do shard recebida em todo `snapshot`/`patch` do protocolo Ember). Uma escrita de **atualização** só grava quando `incomingShardVersion > watermark.shardVersion` ou quando `incomingShardVersion === watermark.shardVersion && !watermark.deleted && incomingDigest !== watermark.digest` (re-indexação legítima na mesma versão com conteúdo divergente; mesma versão com digest idêntico é no-op, e qualquer `incomingShardVersion < watermark.shardVersion` ou `watermark.deleted` na mesma versão é pulado). **Deletes** seguem a mesma ordenação (`deleteShardVersion >= watermark.shardVersion`): removem a linha do FTS5 e retêm um **tombstone** `(shardVersion: deleteShardVersion, deleted: true)` até o próximo purge/reset, impedindo que um lote de backfill atrasado ressuscite um documento já deletado.
  2. Atualiza incrementalmente em tempo real a cada `patch` / `rowdiff` (inserts, updates e deletes) recebido pelo `EmberClient`, sujeito às mesmas garantias atômicas de `unlockGeneration` e ordenação monotônica com tombstones.
  3. Expõe estado reativo `searchStatus`: `{ state: "idle" | "indexing" | "ready", indexedCount, totalCount, oldestIndexedAt, partial: boolean }` — a busca já funciona imediatamente sobre o que foi indexado e indica quando o histórico completo estiver coberto.
  4. **Armazenamento na Web vs React Native:**
     - **Web (padrão — zero plaintext em disco):** `@freecorps/ember-offline` persiste **apenas ciphertext** em OPFS / IndexedDB; após o unlock, o Worker sobe um banco **`@sqlite.org/sqlite-wasm` `:memory:`** com FTS5 (reutilizando o mesmo compilador/tokenizer de `packages/server/src/search.ts`). Rápido e seguro para até ~50k–100k documentos.
     - **Web (modo opt-in `persistentEncryptedIndex` para >100k docs):** um **VFS cifrado por página AES-256-GCM sobre OPFS** (chave derivada da chave de sessão/dispositivo) persiste o índice FTS5 cifrado entre reloads sem gravar 1 byte de plaintext no disco.
     - **React Native (`expo-sqlite`):** FTS5 local sobre banco protegido (SQLCipher / criptografia de arquivo do SO + chave no `SecureStore`).
  5. **`e2ee.blindIndex()` (opt-in explícito):** para buscas de igualdade exata server-side sem baixar o corpus (ex.: achar um registro por `email` ou `cpf` exato), o cliente calcula `HMAC-SHA256(blindKey, normalize(val))` truncado a 128 bits e grava em `_bi_<name>`, permitindo `.withIndex("by_bi_email")` no servidor. Documentado e tipado com aviso explícito sobre vazamento de frequência.

### 8.3 `EmberClient` Middleware, Otimismo e `multiTab`

- **Ponto de extensão genérico no `EmberClient` (`packages/client`):**
  - `plugins?: ClientPlugin[]` com hooks agnósticos a crypto:
    - `beforeMutation(fn, args, ctx)` → retorna `{ wireArgs, optimisticArgs }` (permite rodar updates otimistas em **plaintext** na UI enquanto despacha e enfileira offline o `wireArgs` **cifrado**!).
    - `afterResult(fn, value, ctx)` → decifra e reidrata `_e2ee` em snapshots, patches (`rowdiff`/`vdiff`), `paginate()` e `httpFirst`. Para evitar re-decifrar linhas inalteradas num patch sem jamais burlar autenticação, a chave do cache de decifragem é o **digest SHA-256 do envelope autenticado completo e de todos os campos vinculados na AAD** (`shard`, `table`, `docId`, `scope`, `epoch`, `wkm`, `wk`, `iv`, `ct`, `sorted(files)`); qualquer alteração em `ct`, `wk`, `_e2ee.files` ou na AAD gera *cache miss* e obriga nova verificação GCM (que falha em caso de adulteração). **Proteção atômica em estado trancado e decifragens em voo:** `afterResult` **recusa qualquer *cache hit* enquanto o cliente estiver trancado (`locked`)**; `lock()`, `signOut` e `authExpired` **avançam um token monotônico de geração/cancelamento (`unlockGeneration`)** e **limpam integralmente o cache de plaintext decifrado** (bem como o índice FTS5 `:memory:` e seus watermarks no Worker) em todas as abas. Toda decifragem assíncrona captura o `unlockGeneration` ao iniciar e **executa a checagem do token + escrita no cache/retorno de plaintext como uma única seção síncrona atômica** (sem `await` intermediário, impossibilitando interleaving com `lock()`, `signOut` ou `authExpired`) — qualquer conclusão em voo iniciada antes do `lock()` é descartada sem retornar nem cachear plaintext.
    - `wrapFileUpload` / `wrapFileDownload` → streaming AEAD em chunks sobre `client.files`.
- **Coordenação `multiTab` (`packages/client/src/multitab.ts`):**
  - **Nunca** grava chaves em `localStorage` nem `IndexedDB` em claro.
  - Quando o usuário desbloqueia a aba A, a aba B (mesma origem + mesma identidade verificada) pede unlock via `BroadcastChannel` usando troca efêmera em RAM (ou a aba líder mantém a chave desbloqueada em memória enquanto aberta); no `signOut`, `authExpired` ou `lock()`, o broadcast zera as chaves **e limpa o cache de plaintext decifrado** em todas as abas instantaneamente.

---

## 9. Integração com Componentes Oficiais, Plataforma e Terceiros

### 9.1 Contrato aberto para componentes de terceiros (`@freecorps/ember-e2ee/envelope`)

Qualquer componente (`defineComponent`) pode suportar E2EE sem depender do motor completo:
- Importa apenas `@freecorps/ember-e2ee/envelope` (validador `e2eeEnvelopeValidator`, tipos `E2eeEnvelope`, `PlainOrEncrypted<T>`, type guards `isE2eeEnvelope()`).
- Tabelas dentro de um componente podem usar `.e2ee({ ... })` exatamente como tabelas do app (o `composeApp` preserva a metadata de `.e2ee()` nas tabelas `<install>$<tabela>`).
- Componentes que precisam cifrar na borda (`zero-access`) recebem um handle/referência do `e2eeComponent` (ou função `getScopePublicKey(scope)`) e usam `@freecorps/ember-e2ee/seal` (apenas encapsulamento HPKE `classic`/`pq-hybrid`, zero chave privada).

### 9.2 Matriz de integração com os componentes oficiais do Ember

| Componente | Integração E2EE |
|---|---|
| **`files` (R2)** | `e2ee.files`: streaming AEAD em chunks de 1 MiB (compatível com multipart de 10 MiB / 32 MiB do R2, sem carregar arquivo inteiro na RAM, com suporte a **seek / range download** por índice de chunk!). `File DEK` + nome + MIME + miniatura gerada no cliente vão dentro do `_e2ee` do documento; `storageId` vai em `_e2ee.files` para manter refcount/GC intacto. Compartilhar o arquivo é O(1) via grant da `File DEK`. |
| **`email` (`@freecorps/ember-email`)** | Modo `e2ee` por mailbox/org: no `onInbound`, se a mailbox/org tem política E2EE ativa, o Worker consulta a chave pública da mailbox (0 RTT se `directoryMode: "replicated"`), cifra assunto/corpo/HTML/anexos/raw `.eml` via HPKE (`zero-access`) antes de gravar no DO/R2 e pula o FTS5 do servidor. Emails internos entre usuários/orgs do sistema podem ir E2EE cliente→cliente; envio para destinatários externos suporta envio normal em claro ou **link cifrado `#k=...` com senha opcional** (estilo Proton Password-Protected Email). Compartilhamento de threads/caixas usa grants O(1). |
| **`agent` (`@freecorps/ember-agent`)** | Opção `zeroAccessHistory: true`: a LLM continua recebendo o prompt em trânsito (explicitamente documentado e rotulado `zero-access`, nunca `e2ee`), mas assim que a geração termina (ou no fechamento do turno), as mensagens/deltas são cifrados no servidor com a chave pública da thread/usuário (HPKE) e o plaintext é apagado — protegendo o histórico salvo em repouso/Dashboard. |
| **`presence` (`ephemeral`)** | Payloads de presença, typing e cursores cifrados ponta a ponta com a `Scope Key` da sala (via `AES-256-GCM` com IV fresco) antes do `pub` no canal efêmero. O mesmo canal efêmero transporta o handshake QR/SAS de pareamento de dispositivos sem gravar linha no SQLite. |
| **`push` / `expo-push`** | Dois modos: (1) **E2EE remetente→aparelho:** remetente cifra o payload da notificação diretamente para as chaves HPKE P-256 dos dispositivos do destinatário (compatível com a NSE Swift já em produção em `packages/expo-push`); (2) **Wake-up cego:** servidor envia push sem conteúdo (`{ wake: true, scope }`) e o app busca e decifra do shard ao acordar. |
| **`audit` (`@freecorps/ember-audit`)** | Helper `e2eeAuditRedactor()` para `auditTriggers`: substitui blobs `_e2ee` no diff por `{ __e2ee: 1, scope, epoch, bytes }` (evita inflar `audit_log` / R2 com ciphertexts e evita gravar plaintext quando misto). O `e2eeComponent` expõe gancho opcional para registrar eventos de chave (`device.added`, `epoch.rotated`, `policy.changed`, `grant.created`, `grant.revoked`, `admin.recovery.used`, `migration.started`) no `audit.log()`. |
| **`webhooks` (`@freecorps/ember-webhooks`)** | Política explícita quando a org está com E2EE ativo: payloads de eventos com campos cifrados enviam apenas metadados ou `{ encrypted: true, envelope }` (configurável por endpoint), jamais tentando ler plaintext inexistente. |
| **`sentry` (`@freecorps/ember-sentry`)** | Scrubber + invariante de erro: toda exceção em `packages/e2ee` usa `defineErrors` com payload estritamente sanitizado (só códigos, `scope`, `epoch`, `table` — nunca segredos ou plaintext), verificado por suíte de testes dedicada. |
| **`flags` (`@freecorps/ember-flags`)** | Usado opcionalmente para habilitar disponibilidade de UI/rollout comercial do recurso de E2EE por plano/org — **nunca** como fonte de verdade anti-downgrade (que vive exclusivamente na `org_sigchain`). |
| **`apps/dashboard`** | (1) Tela declarativa própria do `e2eeComponent` via `defineComponent({ dashboard })`: status de política por org/módulo, sigchain head, epochs, dispositivos públicos, grants ativos (sem chaves) e progresso de migrações; (2) Data Browser reconhece `_e2ee` exibindo badge `🔒 E2EE (scope · epoch · alg)` e **bloqueia edição manual** de campos cifrados pelo painel. |

---

## 10. Key Transparency (Merkle Log + Witness)

Para fechar o ataque de **split-view** (servidor malicioso mostrando uma `user_sigchain` / `org_sigchain` para Alice e outra para Bob):

1. **Verifiable Key Directory — Sparse Merkle Tree (SMT) + Append-Only Merkle Log (CONIKS / Proton KT):**
   - Apenas uma árvore cronológica append-only (RFC 6962) prova que `(entityId, seq)` existiu no passado, mas **não** prova que `seq` ainda é a cabeça mais recente daquela entidade (um servidor malicioso poderia devolver uma chave antiga já revogada/rotacionada com prova de inclusão válida).
   - Por isso o diretório combina duas estruturas vinculadas atomicamente em cada **Signed Tree Head (STH)** = `(treeSize, logRoot, mapRoot, timestamp, sig)`:
     - **Verifiable Map (SMT) indexado por `H(chain ‖ entityId)`** (`chain` = `user` ou `org`, codificação canônica com rótulo próprio: um id de usuário e um de org iguais nunca disputam a mesma folha; fechado na revisão da PR 3): armazena exatamente **uma única entrada autoritativa por entidade (`user` ou `org`)** apontando para a cabeça mais recente `(chainGen, latestSeq, latestSigchainHash, timestamp)` (onde `chainGen` começa em `1` e avança estritamente `+1` apenas em `recovery_reset` explícito). Como cada `entityId` ocupa uma posição única na SMT, é impossível servir uma folha superada (`chainGen < current.chainGen` ou mesmo `chainGen` com `seq < latestSeq`) sob o `mapRoot` atual.
     - **Append-Only Merkle Log (RFC 6962):** cada atualização de `mapRoot` (gerada em lotes periódicos via alarm/cron no shard da org e no diretório para não pressionar `global:main`) entra como folha `H(0x00 || epochSeq || mapRoot || timestamp)` no log cronológico append-only (`logRoot`).
2. **Verificação no Cliente (inclusive em primeiro contato):**
   - Ao ler a chave pública ou sigchain de qualquer entidade (`user` ou `org`), inclusive em **primeiro contato** (onde ainda não existe pin local), o cliente **não** aceita apenas prova de inclusão cronológica + consistência de STH. Ele exige e valida:
     1. **Prova na SMT** sob o `mapRoot` do STH aceito (já confirmado contra o witness na etapa 4, jamais um STH mais antigo que `witness.highestSth`) ligando `H(chain ‖ entityId) → (chainGen, latestSeq, latestSigchainHash)`;
     2. **Atualidade da cabeça:** o STH precisa estar no mínimo em `witness.highestSth.treeSize` (quando há witness configurado — qualquer STH com `sth.treeSize < witness.highestSth.treeSize` é **rejeitado**, inclusive em primeiro contato, mesmo que internamente consistente!), e o `chainGen`, o `seq` e o hash da sigchain recebida precisam ser **exatamente iguais** a `(chainGen, latestSeq, latestSigchainHash)` na SMT sob esse STH aceito — qualquer chave ou cabeça superada é **rejeitada** (`KtSupersededKeyError`);
     3. **Prova de inclusão do `mapRoot` na folha `treeSize - 1`** do log append-only (`logRoot`, comprovando que o `mapRoot` declarado no STH é exatamente a última folha do log e não uma folha antiga) + **prova de consistência** entre o último STH visto e o novo STH (e contra o witness na etapa 4);
     4. **Verificação obrigatória contra o witness independente** (item 3 abaixo) antes de confiar na cabeça;
     5. **Pinning monotônico local (`(chainGen, lastSeq, lastHash)`):** tanto para `org_sigchain` (§5.3) quanto para `user_sigchain` já visitadas anteriormente, o cliente mantém pin de `(chainGen, lastSeq, lastHash)`. Dentro da mesma `chainGen`, recusa qualquer resposta com `latestSeq < pinnedLastSeq`, qualquer hash diferente no mesmo `(chainGen, lastSeq)` (equivocação por cliente, inclusive em `tofu-alert` sem witness) e qualquer cabeça com `latestSeq > pinnedLastSeq` que não estenda `pinnedLastHash` via `prevHash` válido. Recusa também qualquer `chainGen < pinnedChainGen`. Se `chainGen > pinnedChainGen` (um `recovery_reset` visível no log), o cliente **nunca** confia silenciosamente na nova raiz: em `strict`, bloqueia cifragem até re-verificação out-of-band (fingerprint/SAS ou quorum de admins da org); em `tofu-alert`, exibe alerta explícito de redefinição de chave raiz exigindo confirmação manual do usuário.
3. **Verificação Obrigatória contra Witness Independente (`KeyTransparencyWitness`):**
   - Um servidor malicioso sozinho ainda poderia assinar duas cadeias de STHs coerentes para usuários diferentes (*split-view*), pois as provas de inclusão e consistência passariam contra o último STH de cada cliente isoladamente. Por isso, **a detecção de split-view exige um witness independente** (ex.: um Worker em outra conta/infra, log público ou quórum de witnesses) + gossip complementar via canal `ephemeral`:
     - **Protocolo de avanço atômico e transição monotônica autenticada da SMT no Witness:**
       - O witness armazena e devolve sempre o **maior STH aceito** (`highestSth`, nunca um prefixo antigo).
       - Ao receber um novo STH, o witness verifica: (a) a assinatura do log, (b) a **prova de consistência** do `logRoot` contra o `highestSth` armazenado, (c) a **prova de inclusão do `nextSth.mapRoot` exatamente na folha de índice `nextSth.treeSize - 1`** de `nextSth.logRoot` (impedindo que o servidor anexe uma raiz mais nova `B` em `treeSize - 1` e ainda assine um STH maior apontando para a raiz antiga `A`), e (d) **cada transição intermediária da SMT folha a folha** (`mapRoot[i-1] → mapRoot[i]` para todo `i` de `highestSth.treeSize` até `nextSth.treeSize - 1`, cada `mapRoot[i]` verificado contra sua folha `i` em `nextSth.logRoot`, com as provas de inclusão/atualização de cada folha SMT alterada **e os elos assinados da sigchain** correspondentes), garantindo que:
         - **autenticação criptográfica, vínculo exato de `latestSeq` e regra de `init` / `recovery_reset`:**
           - **Primeiro `init` (`oldEntry` ausente):** aceito apenas com `chainGen = 1`, `latestSeq = 1`, `prevHash = null`:
             - Para **`user_sigchain` (`init`):** autoassinado pela nova `Master Identity Key` (vinculada ao `entityId`) e acompanhado de asserção assinada de identidade do Better Auth/IdP vinculando `(entityId, chainGen = 1, latestSeq = 1, rootPublicKey, jti, exp)` (uso único e validade curta). **Verificação na admissão vs histórica:** na admissão (submissão de uma entrada nova ainda não aceita no log), o witness verifica `ts <= exp` no `ts` da época (monotônico e no máximo `maxSkewMs` à frente do relógio dele: `ts <= witnessNow + skew`) e `jti` inédito, registrando o `entryTimestamp` coassinado no log/SMT com `entryTimestamp = ts <= exp`; uma época publicada antes de `exp` que chega ao witness depois de `exp` continua admitida (regra única em §10.5 item 6). Em leituras históricas posteriores (ex.: primeiro contato meses depois), clientes **com witness** verificam a assinatura + vínculo da asserção e checam `entryTimestamp <= exp` (usando o timestamp autenticado pelo witness, nunca `Date.now()`, mantendo `now <= exp` apenas para asserções ainda não aceitas no log); **sem witness configurado** (apenas `tofu-alert`), o cliente valida assinatura + vínculo da asserção e integridade da sigchain (checando `now <= exp` apenas para submissões ao vivo ainda não persistidas) e aplica o fluxo explícito de confirmação/alerta do `tofu-alert` sem bloquear primeiro contato com usuários já estabelecidos.
             - Para **`org_sigchain` (`org_init`, única fonte autoritativa da inicialização da org, conforme §5.3):** payload `{ orgId, orgRootKey, creatorUserId }` coassinado pela `orgRootKey` **e** pela `Master Identity Key` do criador (verificada contra a `user_sigchain` do criador já presente na SMT); o witness **verifica que `entityId === payload.orgId` e que a chave raiz aceita na folha SMT coincide exatamente com `payload.orgRootKey`**, rejeitando o `org_init` (`KtUnauthenticatedHeadError`) se `orgId`, `orgRootKey` ou qualquer assinatura divergir.
             - Um segundo `init` conflitante no mesmo `chainGen = 1` é **sempre rejeitado** (`KtSplitViewDetected`).
           - **Transição normal (`newEntry.chainGen === oldEntry.chainGen`):** todo `newEntry.latestSigchainHash` precisa corresponder a uma cadeia contínua de elos assinados a partir de `oldEntry.latestSigchainHash` (`prevHash` encadeado + assinatura válida da `Master Identity Key` da entidade ou de um admin autorizado na `org_sigchain`), **e `newEntry.latestSeq` deve ser estritamente igual ao `seq` do elo verificado cujo hash é `newEntry.latestSigchainHash`** (`newEntry.latestSeq === verifiedLink.seq`, impedindo que o servidor associe um hash legítimo a um `latestSeq` inflado para travar a entidade por DoS).
           - **Substituição de raiz / recuperação de `init` estrangeiro (`recovery_reset`, sem depender da chave privada antiga):** quando o dono legítimo perdeu sua chave raiz ou um diretório malicioso fixou um `init` estrangeiro antes do onboarding, a substituição ocorre via evento explícito `recovery_reset` com **`newEntry.chainGen === oldEntry.chainGen + 1`** e **`newEntry.latestSeq === 1`** (`verifiedLink.seq === 1`), autoassinado pela nova `Master Identity Key` (ou nova `orgRootKey`) e acompanhado de **asserção assinada de re-autenticação forte** no Better Auth/IdP (ou aprovação coassinada pelo quorum de admins/owner da org para `org_sigchain`) que vincula explicitamente **`(entityId, newChainGen, latestSeq = 1, newRootPublicKey, jti, exp)`** com **proteção contra replay por uso único (`jti` + monotonicidade de `chainGen`) e expiração curta (`exp`)**. Na admissão, o **witness** verifica a assinatura, `jti` inédito, `ts <= exp` no `ts` da época (com `ts <= witnessNow + skew`, nunca `witnessNow <= exp`: §10.5 item 6) e correspondência exata de `(entityId, newChainGen, latestSeq = 1, newRootPublicKey)` antes de registrar o avanço de `chainGen` em `highestSth`, gravando o `entryTimestamp` coassinado no log/SMT com `entryTimestamp <= exp` (rejeitando divergência, expiração ou replay com `KtUnauthenticatedHeadError`); em leituras históricas posteriores, clientes aplicam a mesma regra de verificação histórica (`entryTimestamp <= exp` sob witness, ou assinatura + vínculo + confirmação explícita em `tofu-alert` sem witness, mantendo `now <= exp` para asserções não aceitas). O witness registra esse avanço de `chainGen` de forma **pública e irreversível** no log append-only (sem jamais sobrescrever `chainGen` anterior), disparando obrigatoriamente re-verificação out-of-band em `strict` ou alerta com confirmação manual em `tofu-alert` em todos os clientes (impedindo tanto DoS permanente quanto substituição silenciosa).
         - **monotonicidade estrita:** em nenhuma transição intermediária alguma entidade teve `(chainGen, latestSeq)` reduzido nem manteve `(chainGen, latestSeq)` com `latestSigchainHash` alterado, e cada `mapRoot[i]` resulta deterministicamente dos deltas monotônicos sobre `mapRoot[i-1]` (impedindo tanto re-anexar um `mapRoot` antigo quanto esconder um rollback intermediário `A(seq=1) → B(seq=3) → C(seq=2)`).
         Somente então **avança `highestSth` atomicamente** (em uma única transação/CAS) quando `treeSize > highestSth.treeSize`.
       - O witness **rejeita** qualquer STH conflitante ou não autenticado — incluindo um segundo STH diferente para o **mesmo `treeSize`** (equivocação), um `init` conflitante no mesmo `chainGen`, prova de consistência inválida, `mapRoot` que não coincida com a folha `treeSize - 1` do `logRoot`, qualquer cabeça sem elos autenticados ou com `newEntry.latestSeq !== verifiedLink.seq` (`KtUnauthenticatedHeadError`), ou qualquer transição intermediária/final de `mapRoot` que reduza `(chainGen, latestSeq)`, altere `latestSigchainHash` no mesmo `(chainGen, latestSeq)` ou reintroduza um `mapRoot` superado.
     - **Comparação obrigatória:** em `verificationMode: "strict"` (onde um witness independente é **obrigatório na configuração da política** — tentar habilitar `strict` sem witness é recusado com `KtWitnessRequired`) e em qualquer org `tofu-alert` que tenha um witness configurado, o cliente **compara obrigatoriamente cada STH recebido contra o `highestSth` do witness** **antes** de confiar em uma chave pública ou cabeça de sigchain nova/alterada:
       - Se **`sth.treeSize < witness.highestSth.treeSize`** (o servidor entregou um STH mais antigo que a cabeça aceita pelo witness, mesmo internamente consistente): o cliente **rejeita** o STH e a prova SMT associada (`KtSupersededKeyError` — jamais confia em chave provada sob um STH mais antigo que `witness.highestSth`, inclusive em primeiro contato).
       - Se o witness responder com um head obsoleto (*stale*, menor que o STH sendo verificado ou recusando avanço), o cliente trata como **falha de comparação** e aplica o comportamento fail-closed de `verificationMode: "strict"` abaixo.
     - **Sem witness configurado (permitido apenas em `verificationMode: "tofu-alert"`):** documentado explicitamente como proteção apenas contra **rollback/equivocação por cliente** (consistência contra o último STH fixado localmente), **não** contra split-view de primeiro contato; nesse modo sem witness, qualquer nova `Master Identity Key` (ou troca de chave raiz) **nunca** é aceita silenciosamente e exige **confirmação manual explícita do usuário** (alerta visível / verificação de fingerprint ou SAS).
   - **Comportamento de falha explícito (quando um witness está configurado):**
     - **Conflito (witness rejeita o STH, `highestSth` diverge ou prova de consistência falha):** **fail-closed imediato** em todos os modos — bloqueia confiança/cifragem para a chave ou cabeça de sigchain contestada, lança `KtSplitViewDetected` e exibe alerta de segurança explícito ao usuário.
     - **Witness indisponível (rede/timeout) ou resposta *stale*:**
       - Em `verificationMode: "strict"` (e em qualquer resposta *stale*): **fail-closed** — recusa confiar em novas chaves públicas ou alterações de sigchain até o witness confirmar o novo STH (chaves já fixadas e verificadas anteriormente continuam válidas apenas para leitura dos escopos já confiados).
       - Em `verificationMode: "tofu-alert"` (apenas quando indisponível por rede/timeout, nunca em conflito): degradação controlada com aviso visível na UI (`ktStatus: "unverified-offline"`) apenas para cadeias já fixadas sem mudança de chave raiz; **nunca** aceita silenciosamente uma nova `Master Identity Key` sem confirmação do witness (ou verificação manual explícita), e revalida automaticamente assim que o witness voltar.

4. **Estado até a PR 9 (revisão de segurança da PR 3):**
   - O `recovery_reset` de **usuário** fica **desligado por padrão** no `e2eeComponent` enquanto ninguém confere a asserção do IdP: só entra com `allowUserRecoveryReset: true` na instalação **e** o gancho `E2eeOptions.recentAuth(ctx)` do app (re-autenticação recente) verdadeiro na mesma chamada. O de **org** exige papel `owner` no Better Auth, assinatura da raiz nova e do criador e, **no servidor**, maioria estrita dos admins da geração substituída entre os signatários (cada assinatura conferida; segunda revisão da PR 3); no cliente, `acceptReset` e, com a geração anterior, o mesmo quorum. Para a org que perdeu todas as chaves de admin, a válvula é opt-in na instalação (`orgResetWithoutQuorum: { delayMs }`, com `delayMs` de no mínimo 1 hora): o reset sem quorum fica pendente pela janela, um admin veta (`org.vetoReset`) e qualquer elo assinado o cancela; o cliente só o aceita por `acceptReset` (com `previous`, falta de quorum é recusada). O `org.vetoReset` faz **duas** checagens de papel, e as duas valem sempre: (1) papel administrativo no Better Auth (`adminRoles` da instalação, padrão `owner`/`admin`), sem revogação pendente por remoção (`pending_revocations` com `removed`, mesmo antes de um `remove_member` assinado); (2) admin **da cadeia** (`org_state.admins` da geração atual). Um admin do Better Auth que a cadeia não conhece recebe `E2eeForbidden { reason: "chain-admin" }`, e um admin da cadeia rebaixado no Better Auth recebe `role`. **Limite conhecido:** o veto e o elo que cancela passam pelo portão de papel do Better Auth (checagem 1), que o owner autor do reset controla; um owner que rebaixa antes todos os admins da cadeia deixa a janela passar sem veto, e só o `acceptReset` do cliente resta. Ligue a válvula só onde owners são confiáveis para isso; o veto assinado pela Master Identity Key de um admin da cadeia, gravado e independente do Better Auth, é follow-up.
   - Em qualquer modo, o cliente trata como reset também o **primeiro contato** com uma cadeia de geração > 1 (`acceptReset` obrigatório) e expõe `chainGen` e `replaces` no resultado para a UI alertar. Com pin, só `pin.chainGen + 1`, e `replaces` (obrigatório em todo `recovery_reset`) precisa seguir o pin.
   - A asserção do IdP (`assertion`) continua opcional no formato; a PR 9 passa a exigi-la e a conferi-la quando a Key Transparency está ligada (§10.5, item 6).

5. **Implementação (PR 9; contrato em contracts.md "E2EE: Key Transparency").** O texto acima vale como especificado; a implementação fixa e endurece o seguinte:
   1. **Entrada do mapa com `genTimestamp`.** `MapEntry = (chainGen, latestSeq, latestSigchainHash, entryTimestamp, genTimestamp)`: `genTimestamp` é o `entryTimestamp` da primeira entrada da geração, carregado adiante. É contra ele (e não contra o `entryTimestamp` da cabeça atual) que uma leitura histórica confere `≤ exp` da asserção.
   2. **Um passo por entidade por época.** O log nunca pula uma transição: a primeira entrada de uma entidade é a seq 1 da sua geração mais recente (`init`/`org_init` na geração 1, `recovery_reset` acima; o cliente só verifica a geração mais recente, e o primeiro contato com uma geração > 1 já é um reset para ele), a de uma geração nova é a seq 1 do seu `recovery_reset` (`latestSeq = 1`), e dentro de uma geração cada passo leva no máximo `linksPerStep` (256) elos novos. Assim as regras "`init` com `latestSeq = 1`" e "`recovery_reset` com `latestSeq = 1`" valem literalmente no witness, e um lote com vários elos de uma entidade publica várias épocas. Toda época tem ao menos um update (re-anexar uma raiz antiga ou a atual é `transition`).
   3. **Folha `treeSize - 1` sem prova de inclusão no witness.** O witness guarda o compact range do log e reanexa ele mesmo cada folha nova (`index`, `mapRoot`, `timestamp`), exigindo o `logRoot` assinado: mais forte que a prova de inclusão da última folha (fixa todas as folhas novas e a ordem). Também confere a prova de consistência da submissão. O cliente usa a prova de inclusão da folha `treeSize - 1`.
   4. **Uma entidade, um log; cada log, o seu namespace.** `org:<orgId>` só contém a org, `users` só usuários, `users:<userId>` só aquele usuário, e o witness só aceita os ids do `directoryMode` da instalação (`replicated`: `users`; `sharded`: `users:*`; `KtUnauthenticatedHeadError { log }`). Assim cada entidade tem exatamente um log possível: um log não confiável (TOFU, de outra chave) nunca bloqueia o fixado, porque não há dois logs que possam reivindicar a mesma entidade (revisão de segurança da PR 9: antes, `users:<id>` ocupava o usuário por TOFU e o log `users` real recebia `entity-log` para sempre). O `entity-log` fica como invariante.
   5. **`org_init` contra a cadeia do criador.** O witness exige que a `creatorMasterKey` seja uma Master Identity Key que ele aceitou para a cadeia do próprio criador (qualquer uma: ele guarda toda chave que já admitiu por usuário, sem teto, uma linha por geração ou `upgrade_pq`, `kt_w_user_keys`; terceira revisão, SF1: com um teto de 16, nove resets do criador entre a confirmação e a admissão recusavam a época da org para sempre, e um witness novo refazendo o histórico travava toda org com criador de 9 ou mais resets) (`requireKnownCreator`, padrão ligado). Para que isso nunca trave o log da org (segunda revisão, NB3): com `config.kt`, o `append` recusa um `org_init`/reset de org cuja `creatorMasterKey` não seja a atual ou a raiz da cadeia do criador (diretório `replicated`, pela réplica `users`; com witness, uma org que o log nunca mapeou espera em vez de falhar, porque a réplica pode só estar atrás de um `upgrade_pq`), e o lote da org só publica esse elo depois que o witness confirma que admitiu a chave (`kt.confirmCreator` → `GET /entity` com as chaves pelas quais os passos esperam, em `kt_creators`; até lá o passo espera em `kt_waiting`, nada é publicado; uma cadeia de confirmação por criador, `kt_confirm`). Um criador que o witness nunca admitiu só atrasa a org dele; a saída é um reset da org nomeando uma chave que o witness tem (para uma org nunca admitida, a primeira entrada dela; para uma admitida, só com a válvula, que deixa o reset novo saltar o que espera). O reset do criador sozinho não cobre o caso: o witness nunca viu a chave da geração bloqueada que a org nomeia.
   6. **Asserção do IdP.** Formato: assinatura do IdP (Ed25519 ou híbrida) sobre `encode("ember-e2ee:v1:kt:idp-assertion", issuer ‖ chain ‖ entity ‖ chainGen ‖ latestSeq = 1 ‖ rootKey ‖ jti ‖ exp)`, em `IdpAssertion.token` (`issueIdpAssertion` / `verifyIdpAssertion`), `exp` em ms. Uma regra só (`ktAssertionRefusal`, `kt/core.ts`), com os mesmos padrões nos dois lados (`requireInitAssertion` verdadeiro com `idpKeys`; sem `idpKeys`, `init` exigido e todo `recovery_reset` de usuário são recusados), aplicada pelo `append` do componente (no instante mais tardio da publicação, `now + batchDelayMs + 60 s`), pelo lote (no `ts` da época: o passo que falha não é mapeado, vai para `kt_blocked`) e pelo witness (no `ts` da época, mais `jti` inédito); histórico: o cliente com `idpKeys`, `genTimestamp ≤ exp`. A admissão confere `ts ≤ exp`, com `ts` monotônico e no máximo `maxSkewMs` à frente do relógio do witness, e **não** `witnessNow ≤ exp`: um witness fora do ar não transforma épocas válidas em recusas permanentes. Resíduo: o servidor pode datar uma época para trás, só até o último `ts` aceito para aquele log (no primeiro lote de um log, a qualquer data; o que a época carrega continua preso à assinatura do IdP, ao vínculo com a Master Identity Key nova, cujo dono assina o elo, e ao `jti`). A asserção não tem audiência (vincula a `rootKey`, única por usuário: reapresentá-la noutro app ou log não serve); o `jti` é gerado dentro de `issueIdpAssertion` (128 bits aleatórios), e o `append` recusa um `jti` que outro início de geração do log já usou (`replay`: o conjunto do witness é global); só uma asserção que a regra CONFERIU tem o `jti` consumido (um `init` cuja asserção a política não exige não é conferido, então uma copiada não trava nada). A rotação de chaves do IdP é por `issuer`: a chave nova vai sob um `issuer` novo, nos dois lados ao mesmo tempo, e a do `issuer` antigo fica (instalação, witness, clientes) enquanto houver gerações assinadas por ele (`kt.status` mostra o `mismatch`). No diretório `sharded`, cada usuário tem o próprio log, então o primeiro lote acontece uma vez por usuário: o servidor pode datar para trás a primeira época de qualquer usuário novo, com o mesmo limite acima. **Ligar KT numa instalação existente:** `kt.legacyUntil` (o mesmo no witness e nos clientes): até lá, a primeira entrada de uma entidade nunca mapeada é admitida sem asserção (os elos de antes do KT não têm); depois, todo início de geração precisa da sua; os `append`s novos sempre precisam. O witness só aplica a regra legada enquanto o **relógio dele** estiver até `KT_LEGACY_GRACE_MS` (1 dia) depois de `legacyUntil` (terceira revisão, SF2: datando a primeira época de um log novo, `users:<id>` no modo `sharded`, para dentro da janela, o servidor faria um `init` sem asserção ser admitido e verificado em `strict` meses depois); uma época publicada na janela que só chegue ao witness depois da graça é recusada até o operador estender `legacyUntil` dos dois lados. O cliente é mais frouxo (N2): aplica a regra legada a qualquer geração com `genTimestamp ≤ legacyUntil`, porque só vê a entrada mais recente; com witness (sempre em `strict`) a regra do witness já valeu para a cabeça que ele confirma. Limite: na janela, o servidor pode mapear raízes sem asserção para entidades que nunca mapeou (o TOFU de antes do KT). **Ligar o `recovery_reset` de usuário (`allowUserRecoveryReset`) com segurança, daqui em diante:** com `config.kt` e `idpKeys`, um witness independente com os mesmos `idpKeys` recebendo cada lote, clientes verificando cabeças de usuário com `verifyUserWithKt` e o witness, e o `recentAuth` do app (que continua exigido). Sem isso o reset de usuário continua desligado por padrão. `assertionGraceMs` foi removido (revisão da PR 9): com a regra no `ts` da época, um witness que entra depois dos primeiros lotes refaz o histórico sem relaxamento algum.
   7. **Reset de org no witness.** Pelas regras da PR 3 com a geração substituída (`previous`): maioria estrita dos admins dela; a válvula `orgResetWithoutQuorum` da instalação só passa num witness que também optou (`orgResetWithoutQuorum: true`), e clientes continuam exigindo `acceptReset`.
   8. **Chave do log e submissões.** A chave do log é do servidor (assinar STHs torna a equivocação provável, não cria confiança) e o witness a fixa no primeiro STH aceito. Uma submissão se autentica sozinha para a SEGURANÇA, mas a primeira de um log fixa a chave, então para a disponibilidade só o relay da instalação submete: `witnessHttpHandler` exige `secret` (conferido em tempo constante contra `authorization: Bearer <segredo>`) ou `authorize` (sem nenhum dos dois, e sem `allowAnySubmitter`, ele lança), e o `kt.submit` embutido envia o segredo de `ctx.env[kt.witnessSecretEnv ?? "EMBER_KT_WITNESS_SECRET"]`. Com `logKeys`, o log compartilhado `users` é allowlist; os logs por entidade (`org:*`, `users:*`), cuja chave nasce no shard no primeiro uso, fixam a chave na primeira submissão AUTORIZADA (só o app tem o segredo; quem tem o segredo é o servidor, que já é o adversário do modelo e cuja equivocação o witness torna detectável). O `GET /sth` do witness não é assinado: o cliente fala direto com o witness por TLS, nunca via proxy do app (cossinatura é follow-up).
   9. **Cadência e o `legacy_import` (PR 5).** Um elo novo fica pendente até o próximo lote (`batchDelayMs`, debounce no scheduler do shard) e até o witness admiti-lo; até lá o cliente verifica só o prefixo mapeado (`pendingLinks`) e, para um STH mais novo que o witness, falha fechado (`stale`). `ktCovers(resultado, { chainGen, seq })` é a primitiva de proveniência: verdadeiro só quando a cabeça foi confirmada pelo witness e cobre o elo. **Contrato com a PR 5 (frescor):** (a) o runner de `legacy_import` espera `ktCovers(resultado, seu legacy_import)` antes de gravar o lote; (b) o leitor usa um `KtResult` obtido **depois** de buscar o envelope (ponto de completude, §3.2); (c) o dono da cadeia faz self-monitoring da própria entrada (verifica com KT a sua cabeça) e alerta se um elo seu não chegar à cabeça confirmada num prazo; (d) não há heartbeat: a cabeça "verified" pode estar velha, e `KtResult.timestamp` (o `timestamp` do STH) deixa o chamador aplicar um limite de idade.
   10. **`tofu-alert` sem witness.** Protege: rollback e equivocação diante do que o cliente já viu (pin do log e pin da sigchain), cabeça superada sob o STH servido (prova do mapa) e raiz antiga passada como atual (última folha). Não protege: split-view em primeiro contato nem entre clientes que nunca se comparam (o gossip reduz o segundo). Por isso primeiro contato exige `acceptRootKeyId` (o fingerprint confirmado pelo usuário). Sem witness, todo timestamp do log (o `genTimestamp` incluído) é só a palavra do servidor.
   11. **Liveness (revisões de segurança da PR 9; a segunda em 13).** Uma época que o witness recusa é recusada para sempre (toda submissão seguinte começa nela) e trava o log inteiro. Princípio: nenhuma entrada controlada por um usuário comum, nem carga normal, produz uma época que o witness recuse para sempre; o que ele recusaria, o servidor recusa antes, no `append`, ou deixa de fora só para aquela entidade (`kt_blocked`). Além da asserção (item 6): uma geração tem no máximo `linksPerGeneration` elos (8192, recusados no `append`; item 13), e épocas e submissões são empacotadas por bytes (`epochBytes`/`submissionBytes`, derivados de `witnessMaxBodyBytes`: 3/8 do corpo, metade dele depois de codificado) e por custo de verificação (item 13); um lote para no orçamento (`KT_BATCH_BUDGET`, documentos lidos e escritas medidos, bem abaixo dos limites do engine), lê e escreve cada nó do mapa uma vez (cache write-back), e o que sobra vai em lotes seguintes (1.100 pendentes: 5 lotes); um lote que falha é retentado pelo scheduler e reagendado pelo próximo `append` com metade do orçamento a cada vez. O relay (`kt.submit`) compara a política do witness (`GET /policy`: `directoryMode`, `idpKeys`, `requireInitAssertion`, `orgResetWithoutQuorum`, `legacyUntil`, `costPerSubmission`, `maxBodyBytes` e os limites de submissão `epochsPerSubmission`, `updatesPerEpoch`, `linksPerUpdate`, que o lote e o relay respeitam: `ktHardenedLimits`) com a da instalação, submete por no máximo 30 s por execução (`KT_SUBMIT_BUDGET_MS`, o resto relançado na hora), relata um witness à frente do log ou com outro STH no mesmo tamanho como `diverged` (nunca "em dia"), registra recusas e divergências em `kt.status` (código e razão, nunca segredo), retenta com backoff (1 s dobrando até 1 h) enquanto houver épocas não admitidas, sem esperar outro `append`; e, depois de ver a política, o `append` recusa o que esse witness recusaria (emissor sem a mesma chave, `init` sem asserção exigida, reset de org sem quorum que ele não aceita). O commit do witness faz CAS também sobre cada registro de entidade que leu (o do criador de um `org_init` incluído). O `requireKnownCreator` aceita qualquer Master Identity Key que o witness já admitiu para a cadeia do criador (item 5): um `org_init` assinado antes de quantos resets do criador for continua admissível em qualquer ordem de chegada dos logs; o cliente, com `creatorMasterKey`, confere contra a cadeia atual do criador. Fora do `append`, o lote roda a própria checagem do witness antes de mapear (item 13). Com `witnessUrl`, o lote não publica nada antes de ver a política do witness, nem com um witness do outro `directoryMode` ou com limites abaixo dos de uma época (`gate` em `kt.status`), e aplica a MAIS ESTRITA das duas políticas (`ktStricterPolicy`) e os limites endurecidos pelos dele (`ktHardenedLimits`): um passo que só o witness recusaria bloqueia só aquela entidade (terceira revisão, SF3). **Tamanho do checkpoint (terceira revisão, B1):** `ktCheckpointBytes` mede o tamanho REAL guardado, o maior entre o UTF-8 que o engine conta (2 MiB por documento) e o `encodeJson` que o witness grava num SQLite de DO (2 MB por linha; um caractere de controle ocupa 6 bytes ali), contra `KT_CHECKPOINT_MAX_BYTES` (1,5 MiB); antes contava unidades UTF-16, e 560 escopos com nomes CJK de ~4 KB davam 774 KB estimados para 2,3 MB reais (`DocumentTooLarge` em todo lote, a transação voltava e a org nunca ia para `kt_blocked`), ou nomes com `\u0001` levavam o registro do witness a 9,8 MB. O `append` mantém um limite superior por geração (`ktBytes` em `org_state` e no resumo do usuário, `ktCheckpointGrowth`) e recusa o elo que o passaria (`checkpoint`), então `size` não ocorre no lote para uma geração contada; para uma geração de antes do contador, o lote mapeia o prefixo que cabe e bloqueia do primeiro elo que não cabe (N3), cortado na mesma passada da verificação, antes do primeiro elo em que o limite superior (o tamanho real do checkpoint com cada número no máximo, mais `ktCheckpointGrowth`) passa do teto (quarta rodada: sem a busca binária que reverificava o prefixo).
   12. **Org `strict` nunca degrada.** O modo efetivo de `verifyOrgWithKt` é o mais estrito entre o do chamador, a política fixada e a verificada; `offlineAllowed` é decidido depois da verificação, e um chamador `strict` só aceita reset de org `out-of-band`.
   13. **Verificação incremental (segunda revisão de segurança da PR 9: NB1, NB2, NB3).** O witness guarda, por entidade, o estado do verificador da PR 3 na cabeça que admitiu (`SigchainCheckpoint`, `sigchain.ts`: compacto e determinístico, só o que as regras leem: a Master Identity Key, a versão da User Key e, por dispositivo, a suite e se foi revogado; a raiz, os admins, a versão de cada membro, os removidos e a época de cada escopo), e cada update leva só os elos NOVOS do passo (`stepLinks`). A checagem (`ktCheckStep`, `kt/core.ts`) estende o checkpoint pelas regras compartilhadas (`checkUserLink`, novo, e `checkOrgLink` para elos comuns; os próprios verificadores para a seq 1 de uma geração, com o checkpoint como pin e, num reset de org, os admins dele como a geração substituída): mesmo veredito que verificar a geração inteira (propriedade em `test/kt-checkpoint.test.ts`), custo só dos elos novos. Assim acabam (a) a releitura da geração em `kt.submission` (antes, 5 contas com 3.400 elos estouravam `TooManyDocumentsRead`, e a época não se divide) e (b) a CPU O(geração) por update no witness (9 cadeias de 4.096 elos levavam 45 s numa submissão). O custo é contado em unidades de uma assinatura clássica (`ktLinkCost`: 1 por Ed25519, 10 por híbrida, conhecido antes de verificar): por época `costPerEpoch` (1024), por lote `costPerBatch` (1024, o lote verifica também), por submissão `costPerSubmission` (4096, contados antes de ler os elos; o witness recusa acima, `limit`); medido ~0,25 ms por unidade (`bench/kt-witness.ts`), ~1 s por submissão cheia; `kt.witnessTimeoutMs` (padrão `ktWitnessTimeoutMs(costPerSubmission)`, ~17 s). **O lote roda a checagem do witness** (o mesmo código e o mesmo checkpoint, em `kt_state`) antes de mapear cada passo: o que o witness recusaria não é publicado, só aquela entidade fica em `kt_blocked`, com o prefixo válido mapeado. Isso cobre também o que o `append` não conferia (regras de evento de usuário, cadeias de antes do KT). **Saída de uma entidade bloqueada (toda causa tem uma; terceira revisão, SF4):** uma geração mais nova supera o passo bloqueado, e um bloqueio só sobe (nunca volta a uma geração que o lote já deixou: CodeRabbit). O `recovery_reset` de usuário com asserção nova (o `replaces` segue a cabeça admitida pela regra do cliente, ou salta gerações nunca admitidas: um cliente fixado antes delas o verifica como reset de primeiro contato, `acceptReset`); para uma entidade nunca admitida, a seq 1 de qualquer geração posterior (um reset de org nessa posição não conta quorum: não há geração admitida para contar, como no primeiro contato de um cliente); para uma org admitida bloqueada no meio de uma geração, um `recovery_reset` que nomeia a cabeça REAL dessa geração, como o cliente exige (antes, o lote e o witness exigiam o `replaces` igual à cabeça admitida, e a org ficava sem saída): as regras de KT aceitam um `replaces` posterior à cabeça admitida da mesma geração (`replacesAhead`, só em `extendSigchain`, nunca no verificador do cliente) e contam o quorum contra os admins do checkpoint, e o `append` recusa (`reset`) o reset que o lote bloquearia, para os admins escolherem aprovadores que as duas contagens aceitam, ou usarem a válvula; para uma org cujo próprio reset fica bloqueado ou à espera de um criador nunca confirmado, a válvula (`orgResetWithoutQuorum`), que deixa um reset mais novo saltar a geração (uma org só salta sem quorum: os admins da geração saltada são desconhecidos). Sem válvula, esse último caso espera a chave do criador ser admitida; é o único que depende do operador, e nenhuma entrada comum o produz numa geração contada. Uma geração com KT tem dois tetos, e o primeiro que chegar vale: 8192 elos (`linksPerGeneration`) e o tamanho do checkpoint, `KT_CHECKPOINT_MAX_BYTES` (1,5 MiB, sob os 2 MiB de um documento ou de um valor de DO), contado no `append` pelo limite superior `ktBytes` (`ktCheckpointGrowth`, em `org_state` e no resumo do usuário). Numa org com muitos membros, escopos ou admins, ou com nomes longos, o teto de bytes chega bem antes dos 8192 elos (com escopos de 4 KiB de caracteres de controle, por volta do 64º elo): daí em diante o `append` recusa com `checkpoint`, e o operador deve planejar para isso (remover membros não devolve bytes ao contador até a geração seguinte). O custo do witness não depende de nenhum dos dois (as épocas e submissões são empacotadas por bytes, `epochBytes`/`submissionBytes`). Uma geração no teto (de elos ou de bytes) continua num `recovery_reset`. **Fila:** os pendentes são lidos por ordem de chegada (`by_order`), a seq 1 de uma geração (cuja asserção expira) antes do resto; ~190 passos por lote, então a margem de 60 s da asserção cobre milhares de inícios de geração à frente. Um lote reagendado com orçamento menor nunca fica abaixo de `KT_BATCH_FLOOR` (mapeia ao menos um passo e fecha a época), lê `512 >> shrink` pendentes e leva o `shrink` aos lotes seguintes até um publicar.

---

## 11. Plano de Implementação para o Manager Agent (DAG de 10 PRs)

Este plano foi estruturado para um **Manager Agent** delegar PRs independentes a subagentes, acompanhar revisões e CI (`bun run check`, `lint:any`, `test/workerd`, `test/browser`) e dar merge progressivamente sem quebrar `main`.

### 11.1 Grafo de Dependências (DAG)

```text
PR 1 (Crypto + PQ-Hybrid + Envelopes) ──┬──▶ PR 2 (Core: .e2ee() Schema, Engine, R2 GC, Codegen)
                                        │         │
                                        │         ├──▶ PR 3 (e2eeComponent, Sigchains, Grants, Better Auth)
                                        │         │         │
                                        │         │         ├──▶ PR 4 (Key Custody, Pairing, Backup/Export)
                                        │         │         │         │
                                        │         │         │         └──▶ PR 5 (Client Middleware, React, React Query, multiTab)
                                        │         │         │                   │
                                        │         │         │                   ├──▶ PR 6 (Offline, Busca Híbrida/Mista, Blind Index, RN)
                                        │         │         │                   ├──▶ PR 7 (Migrações Seguras: Deploy Guards + CLI + Runners)
                                        │         │         │                   └──▶ PR 8 (Files R2, Email, Agent, Presence, Push, Audit, Webhooks, Dashboard)
                                        │         │         │                             │
                                        │         │         └──▶ PR 9 (Key Transparency: Merkle Log + Witness)
                                        │         │                                       │
                                        └─────────┴───────────────────────────────────────┴──▶ PR 10 (Example App E2E, Benchmarks, Docs & Release Prep)
```

> **Paralelismo recomendado para o Manager:**
> - **Onda 1:** PR 1 (fundação crypto) → PR 2 (ganchos no core).
> - **Onda 2:** PR 3 (`e2eeComponent` + sigchains + grants).
> - **Onda 3 (em paralelo):** PR 4 (custody/pairing/backup) **e** PR 9 (Key Transparency sobre sigchains).
> - **Onda 4:** PR 5 (Client middleware + React + `multiTab`).
> - **Onda 5 (em paralelo):** PR 6 (Offline + busca mista), PR 7 (Migrações seguras + CLI) **e** PR 8 (Componentes oficiais + Dashboard).
> - **Onda 6:** PR 10 (`examples/e2ee`, benchmarks, docs finais, `verify:pack`).

---

### 11.2 Detalhamento por PR (Escopo, Arquivos, Critérios de Pronto)

#### PR 1 — Núcleo Criptográfico, PQ-Hybrid e Envelopes (`packages/e2ee` base)
- **Objetivo:** Criar `@freecorps/ember-e2ee` com primitivas puras (Web + Workers + Node + RN), subpaths `/envelope` e `/seal`, e suite `classic` + `pq-hybrid`.
- **Arquivos principais:**
  - `packages/e2ee/package.json` (com `@freecorps/ember-source` + exports `dist/`, conforme `docs/RELEASING.md`)
  - `packages/e2ee/src/crypto/` (`provider.ts`, `aes.ts`, `hpke.ts`, `pq.ts` usando `@noble/post-quantum` ML-KEM-768 + ML-DSA-65, `ed25519.ts`, `scrypt.ts`, `aad.ts`, `blind-index.ts`)
  - `packages/e2ee/src/envelope.ts` (`E2eeEnvelope`, validadores, `isE2eeEnvelope`, `sealEnvelope`, `openEnvelope`)
  - `packages/e2ee/src/errors.ts` (`defineErrors`, garantindo zero vazamento de segredos)
  - `packages/e2ee/test/` (vetores RFC 9180 HPKE, ML-KEM-768/ML-DSA-65, AAD swap/tampering, teste de sanitização de erros)
- **Critérios de pronto:** 100% dos testes unitários e adversariais passando em Node e workerd; zero import Node-only no core; `bun run typecheck` e `lint:any` verdes.

#### PR 2 — Schema Opt-in/Opt-out (`.e2ee()`), Engine, Refcount R2 e Codegen
- **Objetivo:** Ganchos mínimos e agnósticos a crypto no core do Ember para suportar `.e2ee({ mode, scope, fields | exclude, blindIndexes })`.
- **Arquivos principais:**
  - `packages/values/src/shape.ts`, `packages/server/src/schema.ts` (`.e2ee()` em `TableDefinition`, validações em `defineSchema`, `TableManifest.e2ee`)
  - `packages/server/src/layout.ts`, `packages/server/src/ddl.ts` (coluna `"_e2ee"`, campos cifráveis nullable no `optional` / omitidos no `required`, colunas `_bi_*`)
  - `packages/server/src/engine.ts` (validação de `_e2ee`, proibição de mistura plaintext + `_e2ee`, suporte a `ctx.db.insert(table, doc, { id })` com ULID pré-gerado validado por prefixo + unicidade para vincular `docId` na AAD desde o `insert`, comportamento de `patch`/`replace`)
  - `packages/server/src/files.ts` (`collectFiles` e `shapeHasFiles` cobrindo `_e2ee.files`)
  - `packages/server/src/search.ts`, `external.ts`, `aggregate.ts` (guard `WHEN new."_e2ee" IS NULL` no FTS5; skip em índices externos/agregados e índice esparso no `optional`)
  - `packages/server/src/functions.ts`, `packages/cli/src/codegen/` (`DatabaseWriter.insert(table, doc, { id })`, opção `e2ee` em `mutation()`, tipos gerados em `dataModel.d.ts` e `api.d.ts`, `manifest.json`)
- **Requisito herdado da PR 1 (§3.2):** o modo de encapsulamento de cada tabela (`scope-aes-gcm` vs `hpke-*` zero-access) vai para o `TableManifest.e2ee`, porque o open precisa impor o `wkm` esperado a partir do schema e nunca a partir do envelope.
- **Critérios de pronto:** apps sem `.e2ee()` mantêm **exatamente o mesmo hash de schema e DDL**; testes no `packages/server` e `packages/cli` provando `required`, `optional`, recusa de mistura plaintext+`_e2ee`, refcount R2 em docs cifrados, e FTS5 pulando docs cifrados.
- **Fechado na revisão da PR 2:** `insert(t, doc, { id })` aceita ids em `[agora - maxIdAgeMs (padrão 30 dias), agora + 60 s]` (o chamador escolhe o `_creationTime` nessa janela), também em `runLocalMutation`; o planner já recusa, com a contagem de docs cifrados, as mudanças de §7.1 que deixariam esses docs ilegíveis, fora do schema ao decifrar ou com refcount vazado (campo saindo de `fields` ou do documento, mudança de tipo que não aceita os valores antigos, opcional → obrigatório, campo cifrado obrigatório novo, `scope`, modo saindo de `wkms`, último `v.file()`, blind index que muda de `field`/`normalize` com `_bi_*` gravados), marcadas em `MigrationStep.e2ee` para os flags da PR 7; `required → optional` com docs cifrados fica aceito até o `E2eeDowngradeError` da PR 7; o campo de `scope` é escalar (string, número, int64) e sempre checado; `mutation({ e2ee })` sem argumento cifrável ou com argumento de middleware com nome de campo cifrado é `InvalidFunction`/erro de codegen. Requisitos registrados para as próximas: PR 5 deriva o escopo esperado do contexto (§3.2); PR 6 confere `_bi_*` contra o valor decifrado (o servidor só confere o formato); o app autoriza `_e2ee.files` como autorizaria argumentos `v.file()` (contracts.md).

#### PR 3 — `e2eeComponent`, Sigchains, Anti-Downgrade e Grants Híbridos
- **Objetivo:** Implementar o componente de servidor `e2eeComponent` com sigchains assinadas, hierarquia `User → Org → Scope → DEK`, grants O(1), links `#k=...`, Org Admin Recovery e integração com Better Auth.
- **Arquivos principais:**
  - `packages/e2ee/src/sigchain.ts` (criação, verificação, detecção de fork/rollback, anti-downgrade de política)
  - `packages/e2ee/src/component.ts` (`defineComponent` com tabelas por shard + modo `directoryMode: "replicated" | "sharded"`)
  - `packages/e2ee/src/grants.ts` (DEK embutida vs `e2ee_grants`: user, scope/team, external/inter-org, link `#k=...` com senha opcional, expiração e revogação)
  - `packages/e2ee/src/auth.ts` (bridge com Better Auth `organization` roles + hooks de revogação)
  - `packages/e2ee/test/workerd/` (testes com Shard DO + Auth DO reais)
- **Requisito herdado da PR 1 (§3.2):** um item aberto por grant usa `openEnvelopeWithDek`, que devolve `source: "dek"` sem `wkm`. A assinatura do grant e a sigchain autenticam como a DEK foi obtida, não quem escreveu o payload (qualquer detentor da DEK escreve um que abre), então quem recebe uma DEK por grant nunca deve exibir o item como escrito por um membro só por ter aberto.
- **Critérios de pronto:** testes de ataque simulando servidor forjando membro, injetando dispositivo sem assinatura, fazendo rollback de sigchain e tentando downgrade silencioso de política — todos rejeitados pelo verificador do cliente.

- **Fechado na PR 3 (contrato em contracts.md "E2EE"):**
  - **Formato dos elos e grants:** codificação binária canônica própria (`codec.ts`, sem JSON: uma codificação por valor, decodificador estrito, sem bytes sobrando), rótulo de domínio por estrutura e contexto de assinatura por cadeia (`ember-e2ee:v1:sigchain:user|org`, `ember-e2ee:v1:grant`). O hash do elo cobre o corpo assinado, não as assinaturas (a híbrida é aleatória: o mesmo elo tem um hash só, que é o que o pin e o mapa da PR 9 comparam).
  - **Acréscimos ao que a §5.3 lista:** `org_init` leva também `creatorMasterKey` (a cadeia se descreve sozinha; com a `user_sigchain` do criador o cliente confere a igualdade, `creatorMasterKey` nas opções); `add_device` é coassinado pela chave do próprio dispositivo (prova de posse); `upgrade_pq` pela chave antiga e pela nova; todo elo comum da org tem exatamente um signatário (a raiz ou a Master Identity Key de um admin da cadeia); com `suite: "pq-hybrid"` assinado, só assinaturas híbridas e chaves X-Wing dali em diante. `recovery_reset` da org leva `approvers` coassinando; com a geração anterior (`previous`) o cliente exige maioria estrita dos admins dela, e em qualquer caso exige `acceptReset`.
  - **Chaves:** um segredo de 32 bytes por `(scope, epoch)` (a Org Key é o escopo `org:<orgId>`) deriva a Scope Key e o par HPKE; o elo assina a chave pública, e abrir um keybox confere a chave pública derivada contra a assinada (o HPKE base não autentica o remetente; é isso que impede o servidor de plantar uma chave sua).
  - **Papéis no servidor:** componentes não leem tabelas do app, então o helper `E2ee` (código do app) lê `auth:organization`/`auth:member` do shard e passa `actor { userId, role }`; o componente confere que `actor.userId` é a identidade autenticada e o papel (`owner` para `org_init`/`recovery_reset`).
  - **`grantsVersion`:** o máximo sobre as linhas do item (0 linhas extras); revogar é um patch com `max + 1` e a linha fica como tombstone. **Requisito para a PR 7:** um `rekey` que apaga linhas de alvos revogados deixa ao menos uma linha (ou um tombstone) com o `grantsVersion` novo, senão o máximo pode voltar a um valor já lido.
  - **Diretório `sharded`:** tipo de shard fixo `e2ee_dir` (funções `shardedDirectory.*` com `shard: { e2ee_dir: "userId" }`); o app o declara em `defineSchema({ shards })` quando declara tipos.
  - **Fora do escopo, registrado:** a verificação refaz a geração inteira a cada chamada (O(n) assinaturas; verificação incremental a partir de um estado fixado fica para quando for medido); o `recovery_reset` do próprio usuário fica desligado por padrão até a PR 9 conferir a asserção do IdP (ver §10.4); o broadcast entre abas do `E2eeKeyring.clear()` é da PR 5 (`keyring.onClear`, listeners agnósticos de identidade); pareamento (PR 4) adiciona dispositivos com `add_device` coassinado.
  - **Revisão de segurança (3 blockers, 6 should-fix, 8 nits), fechada na própria PR 3, cada item com teste adversarial:**
    - *Módulos (B1):* `modules: "all" | string[]` (lista não vazia; `"all"` é a lista ausente no fio). Qualquer redução do conjunto efetivo de módulos cifrados é enfraquecimento (`"all"` → lista inclusive).
    - *Grants ligados à org (B2, B3, N8):* `verifiedOrg` obrigatório (tipo e runtime). Alvo `user` = membro ativo com a User Key exatamente a assinada em `add_member_key` (kem incluído, tempo constante) ou opt-in `external` com a sigchain verificada do alvo; alvo `org` = Org Key assinada na cadeia verificada da outra org (`targetOrg`); concedente = membro ou admin, não removido, cuja Master Identity Key (atual ou raiz da geração) é a que a org assinou.
    - *Confirmação de política (S1):* `acceptPolicyChange { chainGen, seq, hash }`; o pin devolvido em `policyChanged` precisa ser persistido.
    - *Downgrade de suite pendente (S2):* os elos depois do pin seguem a suite fixada até a confirmação; o primeiro que não segue fica retido com os seguintes (`withheldFrom`), e `sealForMembers` recusa chave abaixo da suite aplicada.
    - *Quorum do reset (S3):* `previous` verificada com o pin daquela geração; `replaces` igual à cabeça fixada quando não há `previous`; só `pin.chainGen + 1` (usuário também). No máximo 64 admins (`MAX_ORG_ADMINS`), para o quorum sempre caber num elo (`MAX_SIGNERS` = 66). Uma org `pq-hybrid` sempre mantém um signatário `pq-hybrid`.
    - *`pq-hybrid` (S4):* sem selar para X25519 numa org pq; grant `classic` ou wrap X25519 recusado; `upgrade_pq` revoga os dispositivos `classic` e `activeSigningKey` exige a suite da master.
    - *Servidor (S5):* o `append` confere os signatários contra o estado da cadeia no servidor (`org_state`, resumo do diretório com a Master Identity Key): O(1) linhas por elo, verificação síncrona noble dentro da mutation (D6), ~0,4 ms por Ed25519 e ~2,4 ms por híbrida (Node 24, laptop). `keyboxes.publish` exige admin da cadeia. O `actor` vem sempre do helper `E2ee` (CWE-863 se um app o repassar do cliente).
    - *Reset de usuário (S6):* desligado por padrão (§10.4).
    - *Nits:* `info` do HKDF com `(orgId, scope, epoch)` (N1); nada truncado em silêncio: cadeias, grants por alvo e keyboxes paginados, `grantsPerItem` imposto (N2); `share`/`itemWithGrants`/`openLink` conferem o shard (N3); revogação, `maxAccesses` e `expiresAt` são política do servidor ou do relógio do cliente, só o `rekey` revoga de verdade (N4); `verificationMode` explícito e master `pq-hybrid` com User Key X-Wing (N5); `replaces` obrigatório e SMT por `H(chain ‖ entity)` (N6); link com senha admite busca offline de senha por quem tem a URL (N7).
    - *Revisões automáticas:* `scopes`/`scope_keyboxes` por geração (um escopo reiniciado por reset não resolve para a época da geração anterior); grants de link fora do `forItem`; leitura inter-org (`E2ee.sharedWithMe`); funções do diretório `sharded` sem shard declarado (app `replicated` não precisa declarar `e2ee_dir`); rebaixamento decidido pelos `adminRoles` da instalação; `auth:member` movido de org conta como remoção; exatamente uma linha `auth:organization` por shard.
    - *CI:* a matriz "senha errada × payload adulterado" roda no Node com uma KDF substituta só de teste (o piso de produção não muda e continua validado); um round trip real no piso de 64 MiB roda em Node e workerd.
    - *Limitação registrada:* o envelope nomeia `(scope, epoch)`, não a geração; depois de um `recovery_reset` da org, conteúdo da geração anterior é re-selado pela migração (PR 7). As chaves e o keyring já separam as gerações (segunda revisão, SF4): quem abre escolhe a geração no `resolver({ orgId, chainGen })`.
  - **Segunda revisão de segurança (5 should-fix, 6 nits, 2 achados do Mira, 13 threads do CodeRabbit), fechada na própria PR 3, cada item com teste adversarial (`test/review2.test.ts`, `test/node/review2.test.ts`, `test/workerd/attacks.test.ts`):**
    - *KEM do destinatário (SF1, regressão da primeira rodada):* o recipient HPKE carrega a sua KEM (`{ kind: "user", userId, keyVersion, kem }`, `{ kind: "recovery", kem }`), ela entra na AAD do keybox e decide como o wrap abre; a KEM da época (a da chave assinada) é independente. Org classic com membro X-Wing e org migrada para pq (época 1 X25519, membro na v2 X-Wing, recovery X-Wing) abrem. Em org pq, `sealForMembers`/`sealRecoveryKeybox` recusam época X25519 (`suite`, pedir rotação) salvo `historic: true` (leitura do histórico); `reissueAccess` reemite qualquer época.
    - *Regras únicas cliente/servidor (SF2):* `checkOrgLink(view, link)` em `sigchain.ts` é a fonte única das regras de elo comum da org; o verificador roda sobre o estado em memória, o `org.append` sobre `org_state` + `org_members` + `scopes` (O(1) linhas por elo). Um teste de propriedade sobre transições aleatórias (PRNG com semente) exige que, para essas regras compartilhadas e sobre estados equivalentes, o servidor aceite exatamente o que o verificador aceita (e que uma recusa do servidor seja pela regra, `E2eeBadRequest`/`E2eeForbidden`, não por outro motivo). A paridade é das regras, não de todo veredito, e um `org.append` aceito nunca substitui a verificação do cliente. Duas diferenças são de projeto: (1) um reset aceito pela válvula `orgResetWithoutQuorum` depois da janela fica gravado, mas o cliente só o aceita por `acceptReset` e o recusa quando verifica contra a geração substituída (`previous`, sem quorum); (2) o servidor aplica a última política **assinada**, então depois de um `pq-hybrid` → `classic` assinado ele aceita um elo clássico que o cliente, ainda no piso `pq-hybrid` fixado, retém (`policyChanged`, `withheldFrom`) até o `acceptPolicyChange`. **Decisão:** readicionar um ex-admin removido por `remove_member` é permitido só depois de `add_member_key` (de novo membro), e então `add_admin`; removido só por `remove_admin`, `add_admin` direto.
    - *Quorum do reset no servidor (SF3):* maioria estrita de `org_state.admins` (`resetQuorum`, a mesma conta do cliente: aprovadores + o criador se era admin com a mesma chave), cada assinatura conferida; um owner do Better Auth sem chave da cadeia não força o reset. Válvula para "todas as chaves perdidas": `orgResetWithoutQuorum` (§10.4).
    - *Geração nas chaves (SF4):* `ScopeRef = (orgId, chainGen, scope, epoch)` no `info` do HKDF e na AAD do keybox; `E2eeKeyring` indexado por `(orgId, chainGen, scope, epoch)` (duas orgs com o mesmo nome de escopo não se sobrescrevem); `sealKey(verified, scope)` exige a época atual do estado verificado e que a chave guardada derive a pública assinada.
    - *Item pedido (SF5):* `openSharedItem` exige `item` (do contexto do app) e recusa snapshot de outro documento sem retentar; o resultado nomeia o `item`.
    - *Piso pq (N-a, Mira):* só a confirmação do último `set_policy` servido levanta o piso; confirmar uma mudança anterior, ou uma que não enfraquece, deixa o piso valendo para os elos seguintes (o estado nunca recebe chave classic antes da confirmação da política final; converge numa verificação a mais).
    - *Alvos de fora (N-c):* `external` e `targetOrg` recebem o resultado inteiro da verificação; em primeiro contato exigem `acceptFirstContact: true` (`E2eeGrantInvalid { reason: "first-contact" }`); `targetOrg` aplica a própria suite.
    - *Grants depois do `upgrade_pq` (N-d):* os grants anteriores do usuário param de verificar (a chave clássica deixa de assinar por ele); o caminho documentado é recriar com `createGrant` (DEK do `wk`) e revogar o `gid` antigo.
    - *Signatários no servidor (N-e):* saída antecipada na primeira assinatura ruim (o tempo ali não é segredo; o cliente continua verificando todas). Medido no workerd (dev laptop, uma ida e volta): append híbrido comum ~8–17 ms (o roster de até 64 admins híbridos é lido e reescrito em `org_state`), pior caso, reset com 65 assinaturas híbridas, ~200 ms.
    - *Tetos (N-f):* `limits.userLinks` (padrão 4096, todas as gerações) e `limits.linkBody` (padrão 16 KiB, elos de usuário e de org), configuráveis na instalação.
    - *Link (N-g):* `grants.openLink` confere o shard antes de contar o acesso.
  - **Terceira rodada (CodeRabbit na cabeça da segunda), fechada na própria PR 3, com testes em `test/review3.test.ts` (Node e workerd), `test/node/review2.test.ts` e `test/workerd/attacks.test.ts`:**
    - *Geração dos keyboxes:* cada linha (`KeyboxRow.chainGen`, `E2eeKeyboxInput.chainGen`) nomeia a geração em que foi selada; `keyboxes.publish` recusa o lote inteiro se alguma linha não é da geração atual (`E2eeConflict { what: "generation" }`), então um lote selado antes de um reset não substitui um keybox da geração nova. O cursor de `forRecipients` também traz `chainGen`, e um cursor de outra geração é recusado (nunca retomado na geração nova com a posição antiga, o que pularia keyboxes e terminaria em `next: null`).
    - *Sem conteúdo novo sob época X25519 numa org pq:* além do `sealKey`, um grant `scope` para época X25519 é `suite`. `sealEnvelope`/`sealToPublicKey` continuam primitivas sem org (documentado).
    - *`openKeybox`:* contexto e chave esperada copiados antes do primeiro `await`.
    - *`openSharedItem`:* o `item` do grant é conferido antes da comparação de `kc` (recusa imediata, sem retentativa).
    - *Sigchains:* `collectSigchainPages` recusa geração < 1; `replaces` é sempre `chainGen − 1` com `seq ≥ 1`, também sem histórico (`linkage`); um reset bloqueado por elo retido na `previous` dá a razão nova `policy`, não `quorum`.
    - *Ids:* `MAX_ID_BYTES` (128 bytes UTF-8) exportado e documentado; `signLink` recusa a entidade com `E2eeInvalidInput { what: "id" }` e o helper `E2ee` recusa sujeito ou org maiores com `E2eeBadRequest { what: "id" }`.
    - *Paridade qualificada:* a equivalência servidor ⇔ verificador é das regras compartilhadas sobre estados equivalentes (ver SF2 acima), com as exceções da válvula `orgResetWithoutQuorum` e da política `classic` assinada; o teste de propriedade exige que uma recusa do servidor seja `E2eeBadRequest` sempre que o cliente recusa.
    - *Medição:* o JWT é emitido antes do timer do `append` no workerd.
    - *Mira (cursor de keyboxes):* a paginação foi testada com N = limite, limite + 1 e 2·limite + 1, sozinho e entre destinatários; o cursor é a última linha enviada e a próxima página lê estritamente depois dela, então a linha de transbordo é a primeira da página seguinte (sem perda: o achado não se confirmou, ficou o teste).
    - *CodeRabbit:* destinatários repetidos recusados; `devices` paginado e só ativos (salvo `includeRevoked`); rebaixamento só gera pendência para admin da cadeia; `sealForMembers` usa o mesmo escopo e época (instantâneo antes do `await`) no wrap e na linha; `collectSigchainPages` lê a geração uma vez; README guarda o resultado aceito de `acceptPolicyChange` e usa a KEM da época assinada em `addScope`; objetivo da PR 9 com `H(chain ‖ entityId)`; testes de vazamento da chave de fragmento e do reset obsoleto apertados.

#### PR 4 — Key Custody, Onboarding, Pareamento e Backup/Exportação
- **Objetivo:** Implementar todos os fluxos de desbloqueio, recuperação, pareamento QR/SAS e exportação/backup cifrado portátil.
- **Arquivos principais:**
  - `packages/e2ee/src/custody/` (`passkey-prf.ts`, `recovery-key.ts`, `passphrase.ts`, `org-recovery.ts`, `vault.ts`)
  - `packages/e2ee/src/pairing.ts` (QR + SAS 6 dígitos sobre canal `ephemeral`)
  - `packages/e2ee/src/backup.ts` (exportação/importação `.ember-backup` em streaming cifrado + manifesto assinado + modo plaintext auditado)
  - `packages/e2ee/src/rn.ts` (adapter para React Native / Expo: `SecureStore`, fallback `@noble/*`)
- **Requisito herdado da PR 1 (§6.1):** todo wrap sob chave de baixa entropia (passphrase, link `#k=` com senha) é key-committing (HKDF em `encKey`/`commitKey` + HMAC de commitment verificado antes de decifrar), e a falha no estágio do wrap e no do payload são indistinguíveis para o servidor (sem oráculo de particionamento).
- **Critérios de pronto:** round-trip completo de setup → recovery key → passphrase → Passkey PRF (mock WebAuthn) → pareamento entre 2 clientes via canal efêmero → backup cifrado e restauração com verificação de integridade.
- **Fechado na PR 4 (contrato em contracts.md "E2EE: custódia, pareamento e backup"):**
  - *Identidade derivada:* a Master Identity Key de `(userId, chainGen, suite)` e as User Keys de `(userId, chainGen, kem, keyVersion)` saem da User Master Key por HKDF; toda Master Key desbloqueada (vault, pareamento, slot local) é conferida contra a sigchain verificada. Limite registrado: `rotate_user_key` sob a mesma Master Key não protege contra ela vazada; o remédio é `recovery_reset` com Master Key nova.
  - *Slots:* a construção key-committing dos links foi extraída para `commit.ts` e é a mesma dos slots e do header do backup (formato dos links inalterado). AAD do slot = `(propósito, userId, slot, kind, params)` com os ids que o chamador espera. Parâmetros de scrypt recusados nunca são derivados: uma derivação nos defaults ocupa o lugar (mesmo trabalho). O servidor pode guardar uma linha antiga depois de uma troca de passphrase (rollback de slot): passphrase antiga vazada pede `recovery_reset`.
  - *Passkey PRF:* cerimônia própria sobre as passkeys do Better Auth (o sign-in dele não devolve extensões); `evalByCredential` com uma entrada por slot.
  - *Pareamento:* o QR carrega o commitment do `hello` e um segredo de 32 bytes que entra como salt do HKDF; SAS e chaves sobre o transcript inteiro; confirmação de chave do dispositivo novo antes de a Master Key sair; `add_device` montado por `linkBody` e co-assinado (`signLinkBody`); frames fragmentados (o `hello` `pq-hybrid` passa de 4096 caracteres). Em `verificationMode: "strict"` a confirmação do SAS é obrigatória pelo próprio protocolo (não há caminho sem ela).
  - *Backup:* import em duas passadas (verificação inteira, depois entrega com `commit` por entrada só após o hash bater), porque o manifesto vem no fim do stream; `rows` como NDJSON de `{ id, fields, files? }` (o export decifra no cliente e o restore re-sela para o escopo/epoch de destino com `resealRow`). Plaintext: opt-in + gancho `onPlaintextExport` aguardado antes do primeiro byte; a ligação pronta com `audit.log` é da PR 8, como o streaming de R2 cifrado.
  - *Desvios:* o `user_vaults` não ganhou coluna nova (o esqueleto da PR 3 bastou); `pairing.ts` não depende de `@freecorps/ember-client` (interface estrutural de canal que um `EmberClient` satisfaz); o recovery kit não gera PDF (dados + payload de QR, como pedido).
  - *Rodada de correções (revisão de segurança dedicada + Mira + CodeRabbit), antes do lançamento do v1:*
    - **S1 (muda o wire format v1):** o SAS não tinha commit-then-reveal e o `kem` levava um nonce livre: um relay que viu o QR moía o nonce até os 6 dígitos baterem (~10⁶ tentativas esperadas, < 1 s) e N terminava ligado à Master Key do atacante. Agora o `hello` carrega `rCommit = H(r_N)`, o `kem` é só `(pairingId, enc)`, N revela `r_N` (mensagem `reveal`) só depois de fixar o primeiro `kem` que abre, e SAS e chaves cobrem `qr ‖ hello ‖ kem ‖ r_N`: uma tentativa de 2⁻²⁰ por leitura do QR em E (um relay que fixou N no próprio `kem` ganha uma tentativa nova a cada leitura do mesmo QR em E, até `expiresAt + skew`; o app não refaz `joinPairing` em silêncio com o mesmo QR) (teste de regressão "S1" em `test/pairing.test.ts`). TOFU do dispositivo novo documentado.
    - **S2:** `/rn` grava com `keychainAccessible: WHEN_UNLOCKED_THIS_DEVICE_ONLY` por padrão (constante do módulo injetado, sobrescrevível), nunca no backup do iOS. **S3:** o slot local Web protege contra inspeção casual e exportação por JS, não contra cópia do perfil. **S4:** o remédio `recovery_reset` para passphrase vazada vem desligado (`allowUserRecoveryReset`) até a PR 9, dito em `vault.ts`, `identity.ts`, no componente e no contrato.
    - Pareamento: ruído de outro socket e repetições do peer não contam tentativa; co-assinatura anexada uma vez; `done` perdido recuperado pela cadeia verificada; `clockSkewMs` (30 s) em E; Master Key em verificação pertence à sessão (zerada no cancel).
    - Servidor: `vault.put` valida o lote inteiro antes de gravar, confere o slot id, exige `recentAuth` em toda escrita; o `append` aplica as regras de dispositivo do verificador (`add_device` de id existente, `revoke_device` de desconhecido). A regra já estava em `verifyUserSigchain`; nesta PR ela entrou no `appendUserLink` espelhada à mão, com a mesma semântica. *Na integração com a PR 9:* o `appendUserLink` passou a rodar `checkUserGenesis` + `checkUserLink` (`sigchain.ts`, extraídos do verificador como o `checkOrgLink`) sobre as próprias linhas, com ou sem `config.kt`; as regras espelhadas e a cópia no gancho de KT (`kt/log.ts`) saíram.
    - Custódia: um slot de passkey por credencial; `rpId` compartilhado por subdomínios documentado; base32 com espaços; checksum BIP-39 em tempo constante; `LocalSlot.load(userId, { expect })`; `unlockVault` tenta todos os slots de passphrase; `acceptKeyboxes` compara a chave assinada, não as versões (o `userKeyVersion` recomeça em 1 num `recovery_reset`, a membership não), e não deixa o keyring pela metade.
    - Backup: writer inutilizável após falha que muda a saída, `abort()`; `contentType` conferido contra o manifesto verificado antes do `begin`; `commit` que falha recebe `abort`; entradas da mesma tabela somadas; limites do import aplicados no export; leitor sem recópias e que fecha a fonte.
  - *Segunda rodada (re-checagem de segurança + Mira + CodeRabbit):*
    - **B1 (backup):** `abort()` com uma operação em andamento zerava as chaves no lugar e a operação seguia cifrando sob chave toda zero (e `finish` assinava com a seed zero). Agora `emit` confere o estado antes de cifrar e depois do `await` da cifra, `push`/`entry`/`finish` (antes de `sign`) e os laços dos iteráveis também; `abort()` zera as chaves na hora, também com o writer ocupado; a operação em andamento para no próximo ponto de checagem e não grava nem assina depois disso. Erros estrangeiros do `sink`, dos iteráveis e do runner viram `E2eeCryptoFailed { stage: "internal" }`.
    - **Pareamento:** sem dispositivo fantasma (§6.1 item 4): E espera o desfecho do `append` (cancel, deadline, `abort` do peer e o limite de tentativas não mandam `abort` com o `append` pendente; a cópia da Master Key é zerada quando o elo vai para o `append`), `lingering` na hora em que o `append` resolve, falha do `done` não vira falha do `append`; N trata o `abort` do peer depois da co-assinatura como o deadline, relê a cadeia com espera limitada (`reconcileMs`, `reconcileIntervalMs`), nunca toma um elo ausente como prova de ausência (re-checagem 2: um `append` que estoura o timeout do app e commita depois deixava um dispositivo fantasma) e, sem achar o elo, resolve `{ status: "unknown" }` (`PairingOutcome`, `pairedLinkInChain`). `BackupWriter.abort()` zera as chaves na hora mesmo com operação em andamento (que confere o estado depois de cada suspensão e antes de cada saída). `reveal`, `ok` e `cosig` de N vão endereçados ao par (`to`), e E só aceita um `reveal` endereçado a ele.
    - Servidor: o `appendUserLink` espelha também as regras de suíte e versão do verificador (`add_device` clássico ou `encKey` não X-Wing sob Master Key `pq-hybrid`, `rotate_user_key`/`upgrade_pq` fora de sequência ou de suíte, `init` fora do seq 1), com a mesma semântica, nunca mais estrito.
    - Custódia: `storeCall` troca toda rejeição do store por `E2eeCryptoFailed { stage: "internal" }` (também os erros do pacote vindos de `indexedDbStore`); a validação da entrada fica fora da fronteira.

#### PR 5 — Middleware de Cliente (`EmberClient`), React, React Query e `multiTab`
- **Objetivo:** DX transparente no cliente: UI lê/escreve plaintext mesmo com E2EE ligado, updates otimistas funcionam em plaintext, `rowdiff`/`vdiff`/`paginate` decifram com cache indexado pelo digest SHA-256 do envelope autenticado completo (`ct`, `iv`, `wk`, `files` e todos os campos da AAD, garantindo que nenhum *cache hit* burle verificação GCM), e `multiTab` compartilha unlock em RAM sem gravar chaves em `localStorage`.
- **Arquivos principais:**
  - `packages/client/src/client.ts` (hook genérico `plugins: ClientPlugin[]` — zero import de crypto no `client`!)
  - `packages/e2ee/src/client-plugin.ts` (codec de mutations/queries/patches, cache de decifragem vinculado ao envelope autenticado completo com purge obrigatório, token monotônico `unlockGeneration` descartando decifragens em voo concluídas após `lock()` e rejeição de hits quando trancado, enforcement de política anti-downgrade, `e2eeMeta(doc)`, zeroing de chaves e cache no `lock()`, `signOut` e `authExpired`)
  - `packages/e2ee/src/react.ts` (`E2eeProvider`, `useE2ee`, `useE2eePolicy`, `useE2eeShare`, integração com `@freecorps/ember-react-query`)
  - `packages/e2ee/src/multitab.ts` (protocolo de unlock/lock sincronizado em RAM via `BroadcastChannel`)
- **Requisito herdado da PR 9 (§3.2, §10.5 item 9):** o runner de `legacy_import` espera `ktCovers(resultado, seu legacy_import)` antes de gravar o lote; o leitor classifica `"member"` só com um `KtResult` obtido **depois** de buscar o envelope (ponto de completude); o cliente do dono da cadeia faz self-monitoring da própria cabeça e alerta se um elo seu não chegar à cabeça confirmada num prazo; e, como não há heartbeat, a UI aplica um limite de idade sobre `KtResult.timestamp` onde precisar de frescor.
- **Requisito herdado da PR 1 (§3.2):** o codec chama `openEnvelope` com `expect: { scope, wkm }` do schema/política (sem `expect.wkm` só `scope-aes-gcm` abre) e usa `E2eeOpened.wkm` para não tratar envelope zero-access como escrito por um membro; um resultado `source: "dek"` (`openEnvelopeWithDek`, grants) também nunca é tratado como escrito por um membro, só pela assinatura do grant; `{ ...doc, ...fields }` é seguro porque o open recusa chaves `_*`/`constructor`/`prototype`.
- **Critérios de pronto:** testes em Node, workerd e Chromium (`test/browser`) cobrindo toggle on/off sem reload de código, update otimista em plaintext, `paginate()`, `rowdiff`, teste adversarial provando que alterar `ct` ou `_e2ee.files` mantendo o mesmo `(docId, iv)` nunca retorna plaintext em cache e falha a verificação GCM, testes de `lock()` provando que (i) ler um envelope decifrado antes do `lock()` nunca retorna plaintext em cache em nenhuma aba e exige novo unlock e (ii) uma decifragem assíncrona iniciada antes do `lock()` que conclui depois é descartada atomicamente (seção síncrona de checagem de `unlockGeneration` + escrita no cache sem `await` intermediário) sem retornar nem cachear plaintext, e `multiTab` `lock()`/`signOut` limpando chaves e cache em todas as abas.

#### PR 6 — Offline, Pesquisa Completa (Cifrada + Mista) e Blind Indexes
- **Objetivo:** Garantir busca completa em tabelas 100% plaintext, 100% cifradas e **mistas**, com zero plaintext no disco da Web por padrão.
- **Arquivos principais:**
  - `packages/e2ee/src/search/` (`hybrid-search.ts` merge FTS5 local + FTS5 servidor com dedup + RRF + snippet/highlight, `memory-fts-worker.ts` sobre `@sqlite.org/sqlite-wasm` `:memory:`, `indexer.ts` backfill paginado + `searchStatus`, `opfs-encrypted-vfs.ts` opt-in para >100k docs)
  - `packages/e2ee/src/offline.ts` (wrapper ciphertext-at-rest sobre `@freecorps/ember-offline` + adapter `expo-sqlite` / SQLCipher no RN)
  - `packages/e2ee/src/blind-index.ts` (cálculo automático de `_bi_*` no cliente)
- **Critérios de pronto:** teste E2E em Chromium real (`test/browser`) + Node com tabela **mista** (50% docs em claro, 50% cifrados, parte fora da janela local): busca retorna 100% dos matches dos dois lados sem duplicatas, `snippet`/`highlight` idênticos, inspeção de IndexedDB/OPFS comprova **zero** ocorrência do plaintext em disco, e testes de concorrência provando que (i) `lock()` acionado durante um lote em voo do Search Indexer (inclusive simulando tentativa de interleaving entre a checagem de `unlockGeneration` e a escrita no FTS5) é serializado/atômico com o purge e não deixa nenhum plaintext no índice FTS5, (ii) rodar backfill e atualização incremental (`patch`/`rowdiff`) concorrentemente para o mesmo `docId` pula a escrita obsoleta e mantém a versão mais nova indexada (permitindo re-indexação legítima na mesma versão quando o digest diverge), e (iii) deletar um documento enquanto seu backfill está pendente retém o tombstone de `shardVersion` e garante que o documento deletado nunca seja reinserido nem retornado na busca.

#### PR 7 — Migrações Seguras de Criptografia (Deploy Guards + CLI + Runners)
- **Objetivo:** Impedir migrações/downgrades acidentais no deploy e entregar runners pausáveis/retomáveis de encrypt, decrypt, rekey, upgrade-pq e reshape-fields.
- **Arquivos principais:**
  - `packages/server/src/migrate.ts` (detecção de mudanças em `.e2ee()` com contagem de linhas incompatíveis e recusa segura)
  - `packages/cli/src/deploy/preflight.ts`, `packages/cli/src/deploy/index.ts`, `packages/cli/src/main.ts` (`--allow-e2ee-migration`, `--allow-e2ee-downgrade`)
  - `packages/cli/src/e2ee.ts` (`ember e2ee migrate --direction encrypt|decrypt|rekey|upgrade-pq|reshape-fields`, `ember e2ee status`, `ember e2ee pause|resume|cancel`)
  - `packages/e2ee/src/migrations.ts` (runner zero-access server-side via `migrations`/`workpool` para `encrypt` com CAS + runner client/operator-side com throttling/checkpoint para `decrypt`/`rekey`/`upgrade-pq`/`reshape-fields`, incluindo re-cifragem de arquivos no R2)
- **Requisito herdado da PR 1 (§3.2):** `rekey` para um epoch novo, `upgrade-pq` e qualquer troca de `wkm` decifram e selam de novo com **DEK nova** (`sealEnvelope`); `wrapDek` (reembrulhar sem decifrar) só serve para o mesmo `(scope, epoch, wkm)`, porque a AAD do payload e o `kc` vinculam os três. Todo `rekey` re-encapsula a DEK nova para os grants ainda autorizados do item, apaga os dos alvos revogados e revoga os links `#k=` na mesma mutation CAS (§5.2). Tabelas com política `scope-aes-gcm` exigem o caminho `encrypt` client-side ou `reseal-scope` depois do `encrypt` zero-access, e ambos publicam `legacy_import` assinado para o conteúdo legado que selam (§3.2). `rekey`, `upgrade-pq` e `reshape-fields` que selam de novo conteúdo `"legacy-import"` publicam um `legacy_import` para os pares novos. `"member"` só vale com prova de não-inclusão. `share` é CAS sobre o `kc` do item; `rekey` é CAS sobre o `kc` do envelope que leu **e** sobre `grantsVersion` (§5.2).
- **Requisito herdado da PR 2 (§7.1):** a PR 2 aceita `mode: "required" → "optional"` com docs cifrados (o planner não recusa). A PR 7 tem de recusar essa transição com `E2eeDowngradeError` e a contagem por shard, a menos que venha `--allow-e2ee-downgrade`. Também relaxa, só com flag explícito, as recusas que a PR 2 marca em `MigrationStep.e2ee` (`field`, `scope`, `wkm`, `files`, `blindIndex`). A remoção de modo de `wkms` segue a sequência da §3.2 (manter, re-selar, remover), nunca `reshape-fields`.
- **Critérios de pronto:** testes em workerd simulando migração de 500 docs + arquivos R2 com pausa/retomada no meio, escritas concorrentes durante o backfill (CAS sem perda de dados), e `ember deploy` recusando downgrade sem flag.

#### PR 8 — Arquivos Cifrados (R2) e Integração com Componentes Oficiais + Dashboard
- **Objetivo:** Entregar streaming AEAD de arquivos no R2 e integrar oficialmente `email`, `agent`, `presence`, `push`, `audit`, `webhooks`, `sentry` e `apps/dashboard`.
- **Arquivos principais:**
  - `packages/e2ee/src/files.ts` (streaming AEAD em chunks 1 MiB, multipart 10/32 MiB R2, range/seek download, thumbnails no cliente)
  - `packages/email/src/` (hook zero-access no `onInbound` + anexos cifrados + link externo `#k=...` opcional no envio)
  - `packages/agent/src/` (opção `zeroAccessHistory` com documentação/badge claro)
  - `packages/presence/src/` (wrapper de canal efêmero cifrado)
  - `packages/push/src/` (helper remetente→aparelho HPKE P-256 + modo wake-up cego)
  - `packages/audit/src/` (`e2eeAuditRedactor`), `packages/webhooks/src/` (contrato de payload cifrado)
  - `apps/dashboard/src/` (badge `🔒 E2EE` no Data Browser, bloqueio de edição direta de campos cifrados, renderização da tela do `e2eeComponent`)
- **Critérios de pronto:** testes em workerd com R2 real (upload/download chunked + range seek + compartilhamento O(1) sem re-upload + GC após delete), inbound de email zero-access, `auditTriggers` redatando `_e2ee`, e teste do Dashboard no Chromium.

#### PR 9 — Key Transparency (Verifiable Map SMT + Merkle Log + Witness)
- **Herdado da revisão da PR 3:** a folha da SMT é indexada por `H(chain ‖ entityId)`; `replaces` já é obrigatório em todo `recovery_reset`; o `recovery_reset` de usuário está desligado por padrão no componente (`allowUserRecoveryReset` + `E2eeOptions.recentAuth`) e esta PR passa a exigir e conferir a asserção do IdP (`assertion`) no witness, para então poder ligá-lo por padrão.
- **Objetivo:** Implementar Verifiable Key Directory (Sparse Merkle Tree `H(chain ‖ entityId) → (chainGen, latestSeq, latestSigchainHash)`, com a codificação canônica com rótulo próprio da §10, item 1, + Merkle Log append-only de `mapRoot`s) com provas de atualidade/inclusão/consistência (STH) e comparação obrigatória contra witness independente antes de confiar em chaves públicas ou cabeças de sigchain novas/alteradas (§10).
- **Arquivos principais:**
  - `packages/e2ee/src/kt/smt.ts` (Sparse Merkle Tree verificável mapeando `H(chain ‖ entityId) → (chainGen, latestSeq, latestSigchainHash)`)
  - `packages/e2ee/src/kt/merkle.ts` (árvore Merkle RFC 6962, inclusão de `mapRoot` + consistência de `logRoot`)
  - `packages/e2ee/src/kt/log.ts` (tabelas no `e2eeComponent`, geração de STHs `(treeSize, logRoot, mapRoot)` em lotes)
  - `packages/e2ee/src/kt/witness.ts` (interface `KeyTransparencyWitness`, cliente HTTP de comparação obrigatória, estados `KtSplitViewDetected`, `KtSupersededKeyError`, `KtUnauthenticatedHeadError`, `KtWitnessRequired` e `unverified-offline`, gossip via `ephemeral`)
- **Critérios de pronto:** testes adversariais com witness independente simulado comprovando: (a) rejeição de chave/cabeça superada (`chainGen` ou `seq` divergentes, ou **STH entregue pelo servidor mais antigo que `witness.highestSth`** mesmo internamente consistente → `KtSupersededKeyError`) inclusive em **primeiro contato** de leitura de chave de usuário, (b) rejeição pelo witness de qualquer tentativa do servidor de **avançar `highestSth` com uma cabeça de sigchain não autenticada OU com um elo sucessor autenticamente assinado pareado com um `latestSeq` inflado** (`newEntry.latestSeq !== verifiedLink.seq` → `KtUnauthenticatedHeadError`, sem envenenar `highestSth` nem causar DoS nos elos legítimos seguintes), (c) validação de **`org_init`, `init` conflitante e `recovery_reset`**: rejeição pelo witness de `org_init` cuja `orgRootKey` ou `orgId` divirja do payload coassinado pelo criador (`KtUnauthenticatedHeadError`), rejeição de um segundo `init` competindo no mesmo `chainGen` (`KtSplitViewDetected`), rejeição pelo witness e clientes de `recovery_reset` cuja asserção de re-autenticação não vincule exatamente `(entityId, newChainGen, latestSeq = 1, newRootPublicKey)`, esteja expirada ou seja reutilizada (`KtUnauthenticatedHeadError`), e substituição legítima via `recovery_reset` (`chainGen + 1`, `latestSeq = 1`, tanto em `user_sigchain` quanto em `org_sigchain`, sem depender da chave privada estrangeira/perdida) exigindo re-verificação out-of-band em `strict` e confirmação explícita em `tofu-alert`, (d) rejeição de tentativa do servidor de **anexar uma raiz mais nova `B` em `treeSize - 1` enquanto assina um STH maior ainda nomeando a raiz antiga `A`** (verificação obrigatória de que `STH.mapRoot` coincide com a folha de índice `treeSize - 1`, tanto no witness quanto no cliente), (e) rejeição de tentativa do servidor de **re-anexar um `mapRoot` antigo como a folha mais recente do log** ou **esconder um rollback numa raiz intermediária** (`A(seq=1) → B(seq=3) → C(seq=2)` antes do witness avançar), comprovando validação folha-a-folha de todas as transições intermediárias autenticadas da SMT pelo witness e rejeição pelo cliente em primeiro contato, (f) avanço atômico de `highestSth` pelo witness somente com prova de consistência, folha `treeSize - 1` e transições intermediárias autenticadas e monotônicas válidas e rejeição de STH conflitante — inclusive um segundo STH distinto no mesmo `treeSize`, (g) detecção e rejeição de *split-view* (`KtSplitViewDetected`) e de equivocação local em `tofu-alert` sem witness via pin `(chainGen, lastSeq, lastHash)` (rejeitando hash distinto no mesmo `(chainGen, seq)` ou cabeça que não estenda `lastHash`), (h) tratamento de resposta *stale* do witness como comparação falhada (fail-closed em `strict`), (i) recusa de habilitar `verificationMode: "strict"` sem witness configurado (`KtWitnessRequired`), (j) rejeição de reescrita de histórico/rollback, e (k) comportamento fail-closed em `strict` vs degradação controlada sem aceitar troca silenciosa de chave raiz em `tofu-alert` quando o witness está indisponível.

- **Fechado na PR 9 (contrato em contracts.md "E2EE: Key Transparency", decisões em §10.5):** `/kt` (cliente: `verifyUserWithKt`/`verifyOrgWithKt`, formatos, `httpWitness`, gossip), `/kt/witness` (witness de referência, armazenamento em memória e em SQLite de DO, HTTP), `/kt/core` (o motor do log sobre qualquer store síncrono), tabelas `kt_*` e funções `kt.*` no `e2eeComponent` (opt-in `config.kt`), erros `KtSplitViewDetected`/`KtSupersededKeyError`/`KtUnauthenticatedHeadError`/`KtWitnessRequired`. Critérios (a)–(k) em `test/kt-attacks.test.ts` (Node e workerd) e `test/workerd/kt.test.ts` (DOs reais, witness num DO com SQLite próprio). Fora do escopo, registrado: quórum de witnesses, cossinatura do `highestSth` pelo witness (hoje o `GET /sth` vale pelo TLS direto com o witness) e canal `ephemeral` de gossip pronto (a verificação incremental e a saída de uma entidade em `kt_blocked` vieram na segunda revisão, abaixo).
- **Fechado na revisão de segurança da PR 9 (liveness; §10.5 itens 4, 6, 8, 9, 11 e 12):** B1 ocupação de entidade por log não listado (`directoryMode` no witness, `logKeys` como allowlist do log compartilhado, relay autenticado por segredo de `ctx.env` com `secret` exigido no `witnessHttpHandler`); B2 asserção que travava o log (regra única `ktAssertionRefusal` com o mesmo padrão nos dois lados, `ts ≤ exp` da época na admissão, `append` com margem de `batchDelayMs + 60 s`, passo expirado vira `kt_blocked`, `assertionGraceMs` removido); B3 lote que estourava `TooManyDocumentsRead` com ~500 pendentes e falhava sempre (orçamento por lote medido, cache write-back do mapa, lotes seguintes até zerar, reagendamento com orçamento menor; 1.100 pendentes drenam em 5 lotes no engine real); S1 org `strict` degradando; S2 limites de elos e bytes por geração no `append` (o lote bloqueia o que já existia acima deles); S3 CAS do witness sobre as entidades lidas; S4/S5/S6 (frescor e contrato com a PR 5 abaixo, `KtResult.timestamp`, `GET /policy` comparado pelo relay e refletido no `append`, README com o par de configurações); N1 provas canônicas do mapa (sem níveis vazios acolchoados, arrays densos); N2 aritmética segura até 2^53 no log; N3 `kt.status`; N4 asserção sem audiência, rotação por `issuer`, poda de `jti`s; N5 corpo limitado antes e durante a leitura; N6/N7 documentados. Testes: `test/kt-liveness.test.ts` (as sondas da revisão), `test/node/kt-component.test.ts`.
- **Fechado na segunda revisão de segurança da PR 9 (liveness; §10.5 itens 2, 5, 6 e 13):** NB1 `kt.submission` relia a geração inteira de cada update e estourava `TooManyDocumentsRead` (a época não se divide: log travado) e NB2 CPU do witness sem limite por época (O(geração) por update, acima do timeout do relay): verificação incremental com checkpoint do verificador da PR 3 no witness e no lote (`SigchainCheckpoint`, `checkUserLink`, `extendSigchain`, `ktCheckStep`), passos de no máximo `linksPerStep` elos, custo por assinatura (`ktLinkCost`) limitado por época, lote e submissão (contado antes de ler), `kt.witnessTimeoutMs`; NB3 um criador nunca admitido travava o log da org (`requireKnownCreator`): o `append` confere a chave do criador (réplica `users`), o lote da org espera a confirmação do witness (`GET /entity`, `kt.confirmCreator`), uma entidade bloqueada sai por uma geração nova (reset de usuário saltando gerações nunca admitidas; primeira entrada em qualquer geração), e `kt.legacyUntil` é a regra de transição para ligar KT numa instalação existente. Should-fix: fila FIFO com prioridade para inícios de geração (`by_order`); orçamento reduzido que converge (`KT_BATCH_FLOOR`, `failures` zerado só quando um lote publica, `shrink` levado aos seguintes, `take(512 >> shrink)`); `KtVerifyOptions.requireInitAssertion` (e `legacyUntil`) no cliente; teto de 8192 elos por geração só para limitar o checkpoint, sem limite de bytes por geração. Nits: segredo ausente vira `config`/`secret` sem retry; `httpWitness` com resposta limitada, política validada (`isKtWitnessPolicy`) e `redirect: "manual"`; a política do witness só endurece (poder de disponibilidade sobre o `append`, documentado); `jti` gerado em `issueIdpAssertion` e recusado em dobro no `append` e no lote; política buscada na criação do log, antes do primeiro lote, e amarrada à URL do witness (a de um witness trocado não vale); resíduo de datar para trás no modo `sharded` documentado; regras de evento de usuário no `append` com `checkUserLink` (o `revoke_device` de dispositivo desconhecido ou já revogado); a chave do `issuer` antigo do IdP fica enquanto houver gerações assinadas por ele. Testes: `test/kt-checkpoint.test.ts` (do zero ⇔ incremental), `test/kt-round2.test.ts` e `test/node/kt-round2.test.ts` (as sondas `subreads`, `cpu` e `creator` reduzidas), `bench/kt-witness.ts` (as sondas em tamanho real). Follow-up: quórum de witnesses, cossinatura do `highestSth`, gossip pronto, e o relógio congelado do `emberTest` que gera `_id` repetido depois de muitas mutations no mesmo instante (fora desta PR; os testes avançam o relógio).
- **Fechado na terceira revisão de segurança da PR 9 (liveness, §10.5.11; §10.5 itens 5, 6, 11 e 13):** B1 o tamanho do checkpoint era subestimado (unidades UTF-16 contra o UTF-8 do engine e o `encodeJson` do witness) e o log da org travava para sempre: `ktCheckpointBytes` mede o tamanho real, o maior dos dois armazenamentos, e o `append` recusa (`checkpoint`) o elo que levaria o limite superior da geração (`ktBytes`, `ktCheckpointGrowth`, em `org_state` e no resumo do usuário) acima de `KT_CHECKPOINT_MAX_BYTES`. SF1 a chave do criador saía da janela de 16 do witness: ele guarda toda chave que admitiu por usuário (`kt_w_user_keys`, `userKeyHeld`, busca pontual; `entity(chain, entity, keyIds)`), sem `formerKeyIds`. SF2 a janela `legacyUntil` nunca fechava no modo `sharded`: o witness só aplica a regra legada até `KT_LEGACY_GRACE_MS` (1 dia) depois de `legacyUntil` pelo próprio relógio. SF3 o lote ignorava a política vista do witness: com `witnessUrl` não publica antes de vê-la nem com `directoryMode` ou limites incompatíveis (`gate`), e aplica a mais estrita (`ktStricterPolicy`), bloqueando só a entidade. SF4 uma org admitida bloqueada no meio de uma geração não tinha saída: `replacesAhead` nas regras compartilhadas de KT (lote e witness), quorum contra os admins do checkpoint, checado também no `append` (`reset`); com a válvula, um reset de org salta gerações nunca admitidas, e um passo à espera do criador é superado por uma geração mais nova. Nits: N1 uma cadeia de `confirmCreator` por criador (`kt_confirm`) e a saída documentada; N2 a regra legada do cliente, mais frouxa que a do witness, documentada; N3 num bloqueio por tamanho o prefixo que cabe é mapeado (`failedSeq` por busca binária), também a partir da seq 1; N4 propriedade do zero ⇔ incremental na suite híbrida (`upgrade_pq`, dispositivos, política `pq-hybrid`, `keepsPqSigner`) com o checkpoint por `encodeJson`, e `allowSkip`/`withoutQuorum`/`replacesAhead` contra o verificador; N5 `GET /policy` publica `costPerSubmission` e `maxBodyBytes`, comparados e usados para endurecer (`ktHardenedLimits`); N6 `kt.submit` limitado a `KT_SUBMIT_BUDGET_MS` (30 s). CodeRabbit: um bloqueio nunca desce de geração (`ktHigherHold`, `nextStep`); um log restaurado ou divergente não é relatado como em dia (`diverged`); com witness, uma org nunca mapeada cuja chave de criador a réplica ainda não tem espera a confirmação em vez de falhar. Testes: `test/kt-round3.test.ts` e `test/node/kt-round3.test.ts` (as sondas `cpsize`, `cpjson`, `window`, `legacy`, `orgexit`; CJK e caracteres de controle no engine, no witness em memória e num SQLite com o limite de linha de um DO), `test/workerd/kt.test.ts` (o checkpoint perto do teto no SQLite do DO do witness), `test/kt-checkpoint.test.ts` (N4, `pqprop`).

- **Fechado na quarta rodada da PR 9 (re-checagem de segurança 3 e CodeRabbit sobre `79a9c2d4`):** a re-checagem 3 achou um laço `publish ⇄ submit ⇄ relayed` com uma política vista que trava o lote; só uma política ainda não vista aciona o relay, `config` com política e `diverged` são relidos com backoff, e `kt.relayed` só retoma o lote quando `batchPolicy(...).gate === null` (`test/node/kt-round3.test.ts`); o witness não procura prefixo (`ktCheckStep(..., { prefix: false })`); `kt.status.legacy`. CodeRabbit: (1) um passo é verificado UMA vez: `extendSigchainPrefix` (`sigchain.ts`) devolve, na mesma passada, o checkpoint dos elos antes do recusado e marca o primeiro elo em que o limite de tamanho passa do teto; `ktCheckStep` devolve esse prefixo (`KtStepVerdict.prefix`, mapeado sem reverificar) e o custo de tudo o que verificou (`cost`, retry do quorum incluído), que o lote cobra do `costPerBatch`; sai a busca binária com replays (N3 acima); a seq 1 de uma geração é verificada sozinha pelo verificador e o resto como extensão (mesmo veredito, propriedade de `test/kt-checkpoint.test.ts`). (2) O witness publica no `GET /policy` os limites de submissão que impõe (`epochsPerSubmission` = `limits.epochs`, `updatesPerEpoch`, `linksPerUpdate`; validados em `createReferenceWitness` e `isKtWitnessPolicy`); `ktHardenedLimits` endurece por eles `epochsPerSubmission`, `updatesPerEpoch` e `linksPerStep` (abaixo de 1: `gate: "limits"`), e `ktPolicyMismatch` acusa um witness abaixo da instalação. (3) `kt.submit` passa ao `kt.relayed` o `witnessUrl` que usou, e a política fica sob ele (como `creatorConfirmed`; a resposta atrasada de um witness anterior não substitui a do atual). (4) Um witness que responde mas falha no `/policy`, sem política guardada para ele, mantém um retry com backoff (`reason: "policy"`), e o lote retoma quando a política chega. (5) Docs: a regra de expiração na admissão é `ts ≤ exp` da época (com `ts ≤ witnessNow + skew`) em todo o texto; uma geração tem também o teto de bytes do checkpoint, que pode chegar antes dos 8192 elos; o follow-up da janela de 16 chaves do criador já tinha saído. Testes: `test/kt-round4.test.ts` (Node e workerd) e `test/node/kt-round4.test.ts` (um witness com `updatesPerEpoch: 1`, `epochs: 1` e `linksPerUpdate: 1`: o lote e o relay compõem o que ele aceita e o log avança; o retry do `/policy`; a URL do relay); o helper `relay` de `test/node/kt-app.ts` falha quando o witness está à frente do log local.

#### PR 10 — App Exemplo E2E (`examples/e2ee`), Benchmarks Locais, CI e Docs Finais
- **Objetivo:** Provar todo o sistema ponta a ponta num app real (org cifrada com emails + arquivos + busca mista + toggle on/off + compartilhamento + pareamento), medir o custo real do E2EE contra a baseline local da v0.10 (§12) e finalizar documentação e empacotamento.
- **Arquivos principais:**
  - `examples/e2ee/` (schema com `.e2ee()`, functions, React web app, testes `workerd` + Chromium)
  - `packages/e2ee/bench/crypto.ts` e `docs/spikes/local-bench/e2ee.ts` (comparativo local Plaintext vs `e2ee classic` vs `e2ee pq-hybrid`)
  - `docs/spikes/local-bench/E2EE_RESULTS.md`, `docs/PLAN.md`, `docs/design/contracts.md`, `docs/RELEASING.md`, `.github/workflows/ci.yml` (se a suíte passar de ~2 min, linha própria na matriz), `AGENTS.md`
- **Critérios de pronto:** `bun run check`, `bun run build`, `bun run verify:pack`, e relatório completo em `docs/spikes/local-bench/E2EE_RESULTS.md` comparando todos os cenários da §12 contra a baseline v0.10 sem criptografia (confirmando regressão ~0% quando desligado e 0 linhas extras no DO no caminho comum).

---

## 12. Benchmark Local: Baseline v0.10 (Sem E2EE) e Suíte de Medição

Todas as medições de performance do E2EE são **100% locais** (sem necessidade de testes remotos na Cloudflare). Como a v0.10 trouxe ganhos expressivos de motor, cliente e offline, a baseline abaixo foi medida diretamente sobre o `main` pós-v0.10 (`dedf8997`) na mesma máquina antes de qualquer código de E2EE entrar.

### 12.1 Baseline v0.10 sem criptografia (`dedf8997`, 2026-11-28)

**Ambiente:** Apple M3 (8 núcleos, load 1,5–1,9), Node v24.22.1, Bun 1.4.2, Miniflare/workerd com DO SQLite em disco, 0 erros em toda a rodada.

#### Ponta a ponta (`docs/spikes/local-bench/bench.ts`, `BACKENDS=ember`, 8 s por cenário)

| Cenário | Vazão / Latência (v0.10 sem E2EE) | CPU servidor | Extra |
|---|---|---|---|
| `noop` 1×1 | 556/s · p50 1,81 ms · p99 2,11 ms | 431 µs/op | piso do timer do workerd |
| `noop` 6×100 (600 em voo) | **281.165/s** · p50 1,94 ms · p99 5,12 ms | **4 µs/op** | 2.249.800 ops |
| `hot` (`incr`) 1×1 | 431/s · p50 2,42 ms · p99 3,24 ms | 905 µs/op | 0 perdidas |
| `hot` (`incr`) 6×10 | **37.086/s** · p50 1,47 ms · p99 4,61 ms | **28 µs/op** | 296.720 ops |
| `hot` (`incr`) 6×100 | **46.936/s** · p50 11,60 ms · p99 20,96 ms | **22 µs/op** | 375.900 ops |
| `hot` (`incr`) 60×1 | **20.479/s** · p50 2,69 ms · p99 6,61 ms | **51 µs/op** | 163.876 ops |
| `spread` (`put`) 1×1 | 405/s · p50 2,48 ms · p99 3,50 ms | 1.038 µs/op | — |
| `spread` (`put`) 8×50 | **58.794/s** · p50 5,83 ms · p99 24,24 ms | **17 µs/op** | 470.750 ops |
| `spread` (`put`) 32×50 | **55.949/s** · p50 26,79 ms · p99 118,27 ms | **17 µs/op** | 448.900 ops |
| `query HTTP` 1×1 | **13.129/s** · p50 0,07 ms · p99 0,10 ms | 66 µs/op | 0 erros |
| `query HTTP` 8×50 | **18.991/s** · p50 20,29 ms · p99 31,24 ms | 54 µs/op | 0 erros |
| `ws recent(10)` c1 / c4 | **p50 0,08 ms** (p99 0,13) / **0,22 ms** (p99 0,71) | — | — |
| `ws page(20)` c1 / c4 | **p50 0,10 ms** (p99 0,16) / **0,29 ms** (p99 0,32) | — | — |
| `ws counter` c1 / c4 | **p50 0,06 ms** (p99 0,14) / **0,13 ms** (p99 0,20) | — | — |
| `http recent(10)` c1 / c4 | p50 0,26 ms / 0,37 ms | — | — |
| `http page(20)` c1 / c4 | p50 0,28 ms / 0,46 ms | — | — |
| `first result` warm / new shard | **p50 0,83 ms** (p99 1,42) / **p50 3,59 ms** (p99 3,84) | — | — |
| `fan-out 100` | entrega **p50 8,76 ms · p99 12,35 ms** | — | 255 B/update, 1 frame |
| `fan-out 1000` | entrega **p50 26,82 ms · p99 50,39 ms** | — | 255 B/update, 1 frame |

#### Motor (`scripts/bench-hot-path.ts`, Node v24 / V8)

| Caminho | Baseline v0.10 (ns/op) |
|---|---|
| `validate object doc` | 217 |
| `validate string min/max (40 chars)` / `regex` | 12 / 41 |
| `encodeKey [ascii, number, id]` / `decodeKey` | 137 / 302 |
| `encodeParts paginate (50 docs)` / `rowDiffJson 50 docs` | 14.968 / 5.574 |
| `bytesToBase64 1 KiB` / `valueSize doc` | 1.175 / 622 |
| `engine query db.get` / `withIndex take(10)` | 5.126 / 22.030 |
| `engine query db.sql` / `compileSql` | 3.353 / 2.721 |
| `engine query filter take(10)` / `collect (1000 rows)` | 512.781 / 831.713 |
| `engine patch (one column)` / `increment` | 12.006 / 14.104 |
| `group commit 1 patch` / `10 patches` | 14.176 / 122.206 |
| `engine empty mutation` / `empty query` | 1.780 / 536 |
| `matchIndex.set` (1000 keys) / `matchIndex.match` | 36 / 89.631 |

#### Bundle do Cliente (`packages/client/bench/bundle-size.ts`) e Offline (`packages/offline/bench/cold.ts`)

| Medida | Baseline v0.10 |
|---|---|
| `new EmberClient(...)` (code splitting) | **84,1 KiB** on-load (gzip **26,7 KiB**) + `import()` 35,2 KiB |
| `new EmberClient(...)` (one file) | 119,7 KiB (gzip 37,9 KiB) |
| `EmberClient + multiTab` (split) | 111,5 KiB on-load (gzip 35,3 KiB) + `import()` 7,8 KiB |
| `EmberClient + files()` (split) | 89,3 KiB on-load (gzip 29,2 KiB) + `import()` 30,1 KiB |
| Offline boot (20 shards × 5 queries × 50 rows, sqlite) | **1 DB aberto**, **0,4 ms** até `hello`, **1,0 ms** até 1º resultado local |
| Offline pending burst (40 put + 40 remove, sqlite / idb / tinybase) | 2 tx: **0,6 ms** / **0,8 ms** / **0,6 ms** |
| Offline mesmo valor de novo (200 linhas: cliente / clone) | **4,2 µs** / 103,2 µs |
| Offline bridge (500 linhas, 1 mudou) | **404 B** Worker→Página |

### 12.2 O que a suíte de benchmark do E2EE deve medir

Para sabermos exatamente o custo da criptografia (sem achismo) e garantir regressão zero quando desligada:

1. **Gate de regressão zero (rodar após PR 2 e PR 5, com E2EE desligado):**
   - Re-rodar `node --conditions=@freecorps/ember-source --experimental-transform-types --no-warnings scripts/bench-hot-path.ts`, `bun packages/client/bench/bundle-size.ts`, `bun --conditions=@freecorps/ember-source packages/offline/bench/cold.ts` e `BACKENDS=ember bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/bench.ts`.
   - **Meta:** hot path do motor e vazão ponta a ponta dentro do ruído (±3%); bundle do `EmberClient` sem o plugin E2EE aumenta **< 1 KiB gzip** (apenas o gancho genérico `plugins`).
2. **Micro-benchmark criptográfico (`packages/e2ee/bench/crypto.ts`, Node/V8 + Bun):**
   - `AES-256-GCM` seal/open (envelope completo com AAD + DEK wrap): payloads de **256 B**, **4 KiB**, **64 KiB** e chunk de **1 MiB** (throughput MB/s).
   - KEM / Key Wrapping: `HPKE-X25519` vs **`HPKE-X25519-MLKEM768` (PQ-hybrid)** — latência de `seal`/`open` e bytes de overhead.
   - Assinaturas: `Ed25519` vs **`Ed25519 + ML-DSA-65`** — latência de `sign`/`verify` e verificação de sigchain (10 e 100 elos).
   - KDF `scrypt` (unlock) e `blindIndex` HMAC-SHA256.
   - Key Transparency: verificação de prova de inclusão e consistência Merkle (árvore de 1k, 10k e 100k folhas).
3. **Benchmark local ponta a ponta (`docs/spikes/local-bench/e2ee.ts`, Miniflare/workerd + DO SQLite + `EmberClient`):**
   Comparar na mesma rodada **3 modos** lado a lado: `plaintext` (baseline) × `e2ee (classic)` × `e2ee (pq-hybrid)`:
   - **Escritas (`put` 1×1 e `spread` 8×50):** vazão (ops/s), p50/p95/p99, CPU cliente vs CPU servidor, bytes no wire e **`rowsWritten` no DO** (provando **0 linhas extras** com DEK embutida vs plaintext).
   - **Leituras (`ws recent(10)`, `ws page(20)`, `first result`):** custo de decifragem na 1ª carga e no `patch`/`rowdiff` com cache indexado pelo digest SHA-256 do envelope autenticado completo.
   - **Fan-out (100 e 1.000 inscritos):** p50/p99 de entrega + decifragem no cliente + bytes/update.
   - **Compartilhamento O(1):** tempo e `rowsWritten` para criar 1 grant em documento/arquivo de 50 MiB (vs zero re-upload).
   - **Arquivos R2 chunked:** upload/download streaming AEAD de **10 MiB** e **50 MiB** (throughput MB/s e pico de memória) + range seek de 1 chunk.
   - **Busca completa (10.000 docs — 100% plaintext vs 100% cifrado vs 50/50 misto):** tempo de indexação inicial em `:memory:` FTS5 Worker (docs/s e RAM usada), latência p50/p99 da query híbrida (merge local + servidor + dedup + RRF + snippet).
   - **Migração em lotes (`encrypt` server-side zero-access vs `decrypt`/`upgrade-pq` client-side):** docs/s, CPU por lote e `rowsWritten` para 1.000 docs.

---

## 13. Checklist Global para o Manager Agent (Aplicado a Toda PR)

1. **Zero `any` novo** em `packages/*/src` (`bun scripts/check-any.ts`).
2. **Exportações duplas** em `package.json`: `dist/` + condição `"@freecorps/ember-source": "./src/*.ts"`.
3. **Sem APIs Node/CF** em `packages/values`, `packages/server` ou módulos client-side de `packages/e2ee`.
4. **Sem regressão de custo/bundle/performance** para apps que não usam E2EE (comparado contra a baseline v0.10 da §12; mesmo hash de schema quando `.e2ee()` não é usado).
5. **Revisão de segurança dedicada** em toda PR que tocar criptografia, sigchains, AAD, auth, storage local ou erros (verificando: reuso de nonce impossível, AAD completa, comparação em tempo constante onde aplicável, zero segredo em logs/erros/Sentry).
6. **Rodar uma suíte pesada ou benchmark por vez** no laptop de dev (convenção de `AGENTS.md`).
