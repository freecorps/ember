# E2EE

Uma org cifrada de ponta a ponta num app real: o exemplo da PR 10 do
[`@freecorps/ember-e2ee`](../../packages/e2ee) ([desenho](../../docs/design/e2ee.md)). O servidor guarda cadeias assinadas,
chaves seladas para chaves públicas e envelopes; nenhuma chave nem texto dos campos cifrados chega a ele em claro. Toda a
parte do cliente que toca uma chave está em [`web/src/secure.ts`](web/src/secure.ts), sem DOM nem React: a página, os
testes no workerd e o teste no Chromium rodam esse mesmo módulo.

## O que mostra

| Fluxo | Onde | Teste |
|---|---|---|
| Criação da org e sigchain: `org_init` coassinado pela chave raiz da org e pelo criador, chave de membro, epoch 1 do escopo, política assinada, keyboxes | `SecureSession.createOrg` / `addMember` / `openOrg`, [`ember/e2ee.ts`](ember/e2ee.ts) | `test/e2ee.test.ts` (1º) |
| Desbloqueio e custódia: Master Key, Recovery Key (kit de 24 palavras), vault com passphrase (scrypt), conferidos contra a cadeia verificada; `lock()` zera tudo | `onboard` / `unlock` / `lock` | `test/e2ee.test.ts` (1º), Chromium |
| Documentos cifrados (`.e2ee({ mode: "required" })`): o app escreve e lê em claro, o plugin sela e abre | [`ember/docs.ts`](ember/docs.ts), [`ember/schema.ts`](ember/schema.ts) | `test/e2ee.test.ts` (1º, 2º), Chromium |
| Arquivos cifrados no R2 (`EMBERF2`, chunks de 1 MiB, File DEK dentro do documento): leitura inteira e por range | `uploadFile` / `readFile` / `readRange` | `test/e2ee.test.ts` (3º) |
| Compartilhamento O(1): 1 linha de grant, nada re-cifrado nem re-enviado; um convidado sem a chave da org abre o documento e o arquivo | `share` / `openShared` | `test/e2ee.test.ts` (4º) |
| Entrada de email zero-access (`@freecorps/ember-email/e2ee`): o Worker sela a mensagem com a chave PÚBLICA do escopo antes de gravar qualquer coisa | [`ember/mail.ts`](ember/mail.ts), [`ember/ember.config.ts`](ember/ember.config.ts) | `test/e2ee.test.ts` (5º) |
| Tabela mista (`optional`) e busca completa: o FTS5 do servidor cobre as notas em claro, o índice local (sqlite-wasm `:memory:` num Worker) todas, `hybridSearch` junta | [`ember/notes.ts`](ember/notes.ts), `notesSearch` | `test/e2ee.test.ts` (6º), Chromium |
| `.e2ee()` ligado: a política assinada passa a cifrar `notes`, e as notas antigas em claro migram com `runClientMigration` (`ember e2ee migrate --direction encrypt --key-file`) | [`ember/e2eeMigrate.ts`](ember/e2eeMigrate.ts) | `test/e2ee.test.ts` (6º) |
| Pareamento de dispositivo (QR + SAS pelo canal efêmero do shard): o novo aparelho recebe a Master Key, nada gravado | `startPairing` / `joinPairing` | `test/e2ee.test.ts` (7º) |
| Guarda de epoch e gatilhos do Better Auth | [`ember/triggers.ts`](ember/triggers.ts) | (todos) |

Os invariantes do §2.2 do desenho aparecem nos testes: depois de cada fluxo, o teste lê o SQLite do próprio DO e o R2
(`runInDurableObject`, `env.EMBER_FILES`), como faria alguém com o banco: nenhum texto de campo cifrado, nenhuma linha
extra no caminho comum (uma escrita cifrada custa o que custa uma em claro, sem linha nas tabelas do componente), e o
pareamento não grava nada no shard.

## Rodar

```sh
bun install                       # na raiz do repositório
cd examples/e2ee

bun run dev                       # terminal 1: o backend (ember dev) em http://localhost:8787
bun run web                       # terminal 2: a página, em http://localhost:5173
```

Crie uma conta, defina a passphrase (o Recovery Key aparece uma vez), crie uma org e escreva documentos e notas. As notas
começam em claro (a política assinada cifra só `docs`); "Encrypt notes" assina a política nova e as próximas saem
cifradas; a busca encontra todas. "Lock" apaga as chaves da memória; desbloqueie de novo com a passphrase.

## Testes

```sh
bun run test     # codegen, tsc, a suíte workerd (test/*.test.ts) e a do Chromium (test/browser)
```

- `test/*.test.ts` (workerd, `vitest.config.ts`): o Worker do app com Durable Objects, R2, o DO do Better Auth, o
  componente de email e o canal efêmero reais; cada cliente é um `EmberClient` com o plugin.
- `test/browser` (`vitest.browser.config.ts`): o mesmo app no runtime local de verdade (o bundle que `ember deploy`
  envia, no Miniflare/workerd) e um Chromium headless (playwright-core). Reaproveita um navegador do Playwright já
  instalado e é pulado sem ele; com `EMBER_REQUIRE_BROWSER=1` (como no CI), a falta dele falha.

## Limites deste exemplo

- Sem Key Transparency: a org usa `tofu-alert` com pins locais (o `--no-kt` da migração). Com KT, `verifyOrgWithKt` e um
  witness entram no lugar de `verifyOrg` (README do pacote, "Key Transparency").
- A busca completa (índice local + servidor) roda só no Chromium: o workerd não compila Wasm em tempo de execução, e o
  SQLite do DO não aceita o `BEGIN`/`PRAGMA` do índice local. No workerd o teste cobre a metade do servidor (o FTS5 só vê
  as notas em claro).
- O compartilhamento usa um grant para um membro "convidado" (na cadeia, sem keybox). Links `#k=` com senha e grants para
  outras orgs estão no README do pacote.
