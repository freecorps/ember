# E2EE

Uma org cifrada de ponta a ponta num app real: o exemplo da PR 10 do
[`@freecorps/ember-e2ee`](../../packages/e2ee) ([desenho](../../docs/design/e2ee.md)). O servidor guarda cadeias assinadas,
chaves seladas para chaves públicas e envelopes; nenhuma chave nem texto dos campos cifrados chega a ele em claro. Toda a
parte do cliente que toca uma chave está em [`web/src/secure.ts`](web/src/secure.ts), sem DOM nem React: a página, os
testes no workerd e o teste no Chromium rodam esse mesmo módulo.

## O que mostra

| Fluxo | Onde | Teste |
|---|---|---|
| Criação da org e sigchain: `org_init` coassinado pela chave raiz da org e pelo criador, chave de membro, epoch 1 do escopo, política assinada, keyboxes; os 4 elos e o keybox do criador numa única transação (`e2ee.bootstrapOrg`: tudo ou nada) | `SecureSession.createOrg` / `addMember` / `openOrg`, [`ember/e2ee.ts`](ember/e2ee.ts) | `test/e2ee.test.ts` (1º; "createOrg is atomic") |
| Desbloqueio e custódia: Master Key, Recovery Key (kit de 24 palavras), vault com passphrase (scrypt), conferidos contra a cadeia verificada; `lock()` zera tudo, e um `lock()` no meio de `onboard`/`unlock` não adota nada e zera os segredos que eles criaram | `onboard` / `unlock` / `lock` | `test/e2ee.test.ts` (1º; "lock() during an in-flight onboard() or unlock()"), Chromium |
| Documentos cifrados (`.e2ee({ mode: "required" })`): o app escreve e lê em claro, o plugin sela e abre | [`ember/docs.ts`](ember/docs.ts), [`ember/schema.ts`](ember/schema.ts) | `test/e2ee.test.ts` (1º, 2º), Chromium |
| Arquivos cifrados no R2 (`EMBERF2`, chunks de 1 MiB, File DEK dentro do documento): leitura inteira e por range | `uploadFile` / `readFile` / `readRange` | `test/e2ee.test.ts` (6º) |
| Compartilhamento O(1): 1 linha de grant, nada re-cifrado nem re-enviado; um convidado sem a chave da org abre o documento e o arquivo | `share` / `openShared` | `test/e2ee.test.ts` (7º) |
| Entrada de email zero-access (`@freecorps/ember-email/e2ee`): o Worker sela a mensagem com a chave PÚBLICA do escopo antes de gravar qualquer coisa; a caixa só se conecta num domínio que a org provou ser dela (registro TXT `_ember-mail.<domínio>`), com a chave ATUAL do escopo como a cadeia da org a tem no servidor, e com um nome que nenhuma outra org tem | [`ember/mail.ts`](ember/mail.ts), [`ember/ember.config.ts`](ember/ember.config.ts), `claimDomain` / `verifyDomain` / `connectMailbox` | `test/e2ee.test.ts` (8º, 9º: a caixa pagina; "a zero-access mailbox needs a domain…") |
| Tabela mista (`optional`) e busca completa: o FTS5 do servidor cobre as notas em claro, o índice local (sqlite-wasm `:memory:` num Worker) todas, `hybridSearch` junta | [`ember/notes.ts`](ember/notes.ts), `notesSearch` | `test/e2ee.test.ts` (10º), Chromium |
| `.e2ee()` ligado: a política assinada passa a cifrar `notes`, e as notas antigas em claro migram com `runClientMigration` (`ember e2ee migrate --direction encrypt --key-file`) | [`ember/e2eeMigrate.ts`](ember/e2eeMigrate.ts) | `test/e2ee.test.ts` (10º) |
| Pareamento de dispositivo (QR + SAS pelo canal efêmero do shard): o novo aparelho recebe a Master Key, nada gravado | `startPairing` / `joinPairing` | `test/e2ee.test.ts` (11º) |
| Primeiro contato: a cadeia da org só é aceita sem pin com o id da chave raiz (o link de convite que `createOrg` permite montar: a âncora que o servidor não escolhe) ou com o criador (na página, o dono que o Better Auth do servidor informa: confiança no primeiro uso); `lock()` zera também as chaves do aparelho e um `lock()` durante `openOrg` não instala nada; `refreshOrg` só confirma uma política mais fraca que o usuário aceitou | `openOrg` / `lock` / `refreshOrg` | `test/e2ee.test.ts` (4º, 5º) |
| Ids que o plugin gera, no engine real: um membro ocupa de propósito os slots seguintes de uma rajada e ela grava inteira (retry sob id novo) | o plugin (`@freecorps/ember-e2ee/client`) | `test/e2ee.test.ts` (3º) |
| Guarda de epoch e gatilhos do Better Auth | [`ember/triggers.ts`](ember/triggers.ts) | (todos) |

Os invariantes do §2.2 do desenho aparecem nos testes: depois de cada fluxo, o teste lê o SQLite do próprio DO e o R2
(`runInDurableObject`, `env.EMBER_FILES`), como faria alguém com o banco: nenhum texto de campo cifrado, nenhuma linha
extra no caminho comum (na tabela mista `notes`, a nota em claro grava exatamente 4 linhas e a cifrada 3, a linha de
FTS do texto a menos; nenhuma das duas escritas grava linha nas tabelas do componente), e o pareamento não grava nada
no shard. No Chromium, depois do `lock()`, o teste lê o Web Storage inteiro, confirma que não há banco IndexedDB nem
arquivo no OPFS (e leria e procuraria cada registro e arquivo que houvesse): nenhum plaintext.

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
- **Email zero-access não é cifrado de ponta a ponta na chegada.** O SMTP entrega a mensagem em claro ao Worker (o
  hook `email()` do componente), que a sela com a chave pública do escopo antes de gravar qualquer coisa. O que fica no
  servidor (DO, R2) é só ciphertext, mas o Worker viu o conteúdo naquela execução: quem controla o código do Worker
  pode ler (ou desviar) o email que chega a partir de então. Os metadados de roteamento (remetente, destinatário,
  horário) ficam em claro.
- **Posse do domínio da caixa.** Um admin reivindica o domínio (`claimDomain`: o servidor devolve o registro TXT
  `_ember-mail.<domínio>` = `ember-mail-verify=<token>`), publica no DNS e chama `verifyDomain`: o servidor lê o TXT por
  DNS-over-HTTPS (`MAIL_DNS_URL`, padrão o resolvedor da Cloudflare; nos testes, o falso de `test/dns.ts`). Só um
  endereço num domínio verificado para a org conecta uma caixa (`DomainUnverified`), um domínio verificado por uma org
  não é reivindicado por outra (`DomainTaken`), e o nome de uma caixa de outra org é recusado ANTES de o componente de
  email ser tocado (`MailboxTaken`). A chave enviada tem de ser a época ATUAL do escopo `org:<id>` como o servidor a lê
  da cadeia (`org.scopePublicKey`; `KeyMismatch` senão): o cliente a tira da cadeia que ele verificou, e o servidor não
  aceita uma chave inventada nem de outra época. Limite: a prova é a de quem controla o DNS do domínio naquele momento;
  um domínio que muda de dono continua verificado para a org (revogar fica fora do exemplo).
- **Primeiro contato com a org.** Sem pin (aparelho novo, storage limpo, membro convidado), `openOrg` exige o id da
  chave raiz (o link de convite que a página mostra ao criar a org: `#org=<id>&root=<hex>`) ou o criador; a página usa o
  dono da org no Better Auth como criador quando não há link, e a Master Key dele vem da cadeia de usuário dele, que
  também é TOFU no primeiro contato (com KT, `verifyOrgWithKt` fecha essa porta).
- **`createOrg` é atômico.** Os 4 elos iniciais (`org_init`, a chave de membro do criador, a época 1, a política) são
  montados e VERIFICADOS no cliente, o keybox da época 1 do criador é selado contra essa cadeia verificada, e uma única
  mutation (`e2ee.bootstrapOrg`) grava tudo numa transação do shard da org: ou tudo fica, ou nada (rede caída antes
  de gravar, aba fechada: chame `createOrg` de novo). Se gravou e só a resposta se perdeu, um novo `createOrg` falha
  com `E2eeConflict` (a cadeia já tem cabeça): desbloqueie e abra a org com `openOrg(orgId, { creatorUserId })`. Depois a cadeia é lida de volta, verificada contra o criador e comparada com a
  montada, e só então a chave entra no keyring (um `lock()` no meio não instala nada; a org existe e abre depois de um
  desbloqueio).
- **Retry de ids.** O plugin repete sob um id novo uma escrita desta sessão recusada com `DocumentExists` num id que ele
  gerou (até 3 vezes, também na fila offline da sessão). Uma mutation restaurada do storage depois de um restart também,
  com `e2eeOfflineStorage` + `e2eeRestoredMutations` (`@freecorps/ember-e2ee/offline`): o registro guarda que o id foi
  gerado pelo plugin e sob qual identidade E2EE (`e2eeGenId`), e uma recusa `DocumentExists { slot: true }` (OUTRO
  documento ocupa aquele µs da tabela; o id dela nunca foi gravado) é selada de novo sob um id novo, só por essa
  identidade e sempre cifrada. Um `DocumentExists` do id exato (sem `slot`: a mutation pode ter rodado) nunca é
  repetido, nem um id que o app deu: chegam ao `onRestoredMutationResult` como vieram.
