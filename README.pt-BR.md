<div align="center">

# Ember

**Um backend reativo no estilo Convex construído nativamente sobre Cloudflare Workers e SQLite Durable Objects.**

Declare `schema.ts`, escreva funções tipadas de `query`, `mutation` e `action`, e deixe o CLI `ember` gerar tipos de ponta a ponta e fazer deploy de Durable Objects SQLite shardeados com sincronização em tempo real via WebSocket — direto na sua própria conta Cloudflare.

[![Licença: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](#licença)
[![Node >= 24](https://img.shields.io/badge/Node-%3E%3D24-339933.svg)](package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6.svg)](tsconfig.base.json)
[![Status: 0.x](https://img.shields.io/badge/Status-0.x%20Early-orange.svg)](docs/PLAN.md)

[English](README.md) · **Português (Brasil)**

[Início Rápido](#início-rápido) · [Arquitetura](#arquitetura) · [Pacotes](#pacotes) · [Exemplos](#exemplos) · [Documentação](#documentação) · [Contribuindo](#contribuindo)

</div>

---

## Por que Ember?

- **Reativo por padrão** — Assinaturas WebSocket ao vivo sobre SQLite Durable Objects com rastreamento automático de read-sets, patches incrementais, atualizações otimistas e paginação viva.
- **Shardeado por tenant** — Direcione cada organização, workspace ou usuário para seu próprio Durable Object SQLite isolado, sem pool de conexões nem vizinhos barulhentos, além de tabelas `.replicated()` para leituras entre shards com 0 RTT.
- **DX TypeScript de ponta a ponta** — `defineSchema`, validadores `v.*`, referências tipadas de funções, erros estruturados com `defineErrors`, codegen automático (`ember codegen`), exportação OpenAPI 3.1 e `ember mcp` para agentes de código.
- **Offline-first opcional** — Execute exatamente as mesmas definições de `query()` localmente em IndexedDB, SQLite-Wasm no OPFS (com FTS5), `expo-sqlite` ou TinyBase, com fila de mutations, deduplicação no servidor e coordenação entre abas.
- **Criptografia Ponta a Ponta (E2EE)** — Tabelas `.e2ee()` opcionais com HPKE híbrido pós-quântico (X25519 + ML-KEM-768 / X-Wing), sigchains assinadas, Key Transparency, compartilhamento O(1), arquivos cifrados no R2 e busca full-text cifrada no cliente.
- **Nativo da Cloudflare** — Deploy direto na sua conta Cloudflare usando Workers, Durable Objects (com restore PITR), R2, Queues, Better Auth, Email Service, Vectorize, AI Search, Analytics Engine, Browser Rendering e Turnstile.
- **Componentes oficiais e Dashboard embutido** — Componentes prontos para uso (Email, Agentes de IA, Presença, Sentry-compatível, Feature Flags, Webhooks, Analytics, Logs de Auditoria, Push, Expo Updates, Workpool, Workflows, Rate Limit, Migrações) e um Dashboard self-hosted opcional.

---

## Início Rápido

Requer **Node >= 24** (ou **Bun**). Os pacotes vivem no escopo npm `@freecorps` e o binário do CLI é `ember`.

```sh
npx @freecorps/ember-cli init          # cria ember.json + app de exemplo em ember/ (--auth adiciona Better Auth)
npm install @freecorps/ember-server @freecorps/ember-runtime @freecorps/ember-client
npm install -D @freecorps/ember-cli
npx ember dev                          # workerd local (Miniflare) + codegen ao vivo a cada mudança
npx ember deploy --env prod            # deploy na sua conta Cloudflare (wrangler login ou CLOUDFLARE_API_TOKEN)
```

> Instale o `@freecorps/ember-cli` antes de usar `npx ember`: sem ele, o npx baixa o `ember`, o CLI do Ember.js, que é outro projeto.

Adicione um adaptador de frontend conforme a necessidade: `@freecorps/ember-react`, `@freecorps/ember-react-query` (TanStack Query) ou `@freecorps/ember-react-native` (Expo / React Native).

### Defina seu schema, escreva funções, assine no React

```ts
// ember/schema.ts
import { defineSchema, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  tables: {
    rooms: defineTable({ name: v.string() }),
    messages: defineTable({
      roomId: v.id("rooms"),
      author: v.string(),
      body: v.string(),
    })
      .index("by_room", ["roomId"])
      .searchIndex("search_body", { searchField: "body", filterFields: ["roomId"] }),
  },
});
```

```ts
// ember/messages.ts
import { v } from "@freecorps/ember-server";
import { mutation, query } from "./_generated/server";

export const list = query({
  args: { roomId: v.id("rooms") },
  handler: (ctx, { roomId }) =>
    ctx.db.query("messages").withIndex("by_room", (q) => q.eq("roomId", roomId)).order("desc").take(50),
});

export const send = mutation({
  args: { roomId: v.id("rooms"), author: v.string(), body: v.string() },
  handler: (ctx, args) => ctx.db.insert("messages", args),
});
```

```tsx
// web/src/Room.tsx
import { useMutation, useQuery } from "@freecorps/ember-react";
import { api } from "../../ember/_generated/api";
import type { Id } from "../../ember/_generated/dataModel";

export function Room({ roomId }: { roomId: Id<"rooms"> }) {
  const messages = useQuery(api.messages.list, { roomId });
  const send = useMutation(api.messages.send);
  // Re-renderiza automaticamente quando qualquer cliente insere uma mensagem nesta sala
  if (messages === undefined) return <p>Carregando…</p>;
  return (
    <>
      <ul>
        {messages.map((m) => (
          <li key={m._id}>
            <b>{m.author}</b>: {m.body}
          </li>
        ))}
      </ul>
      <button onClick={() => send({ roomId, author: "eu", body: "oi" })}>Enviar</button>
    </>
  );
}
```

### Ensine o seu agente de código

Claude Code, Codex, Cursor e outros agentes aprendem Ember com as skills em [`skills/`](skills): o que muda em relação ao Convex, qual shard escolher, o que cada erro significa, e exemplos que o CI do Ember compila e executa.

```sh
npx skills add freecorps/ember         # escolha as skills e os agentes; só escreve neste projeto
npx skills update                      # depois: o texto do Ember mais novo
```

O `ember codegen` acrescenta o que elas não têm como saber: `ember/_generated/ai/guidelines.md` lista as tabelas, funções e erros do seu app.

---

## Arquitetura

```mermaid
flowchart LR
  subgraph Clients["Clientes"]
    Web["Web / React / TanStack Query"]
    Mobile["Expo / React Native"]
    Local["Opcional: Storage Offline e Plugin E2EE"]
  end

  subgraph Edge["Cloudflare Worker"]
    Router["Roteador HTTP / WebSocket<br/>Verificação JWT · Actions"]
  end

  subgraph DOs["Durable Objects (SQLite)"]
    Shard1["Shard DO (org:a)<br/>SQLite · FTS5 · Read-sets<br/>Scheduler · Canais Efêmeros"]
    Shard2["Shard DO (org:b)<br/>SQLite Isolado + Réplicas"]
    AuthDO["Auth DO<br/>Better Auth"]
    SysDO["System DO<br/>Crons · Catálogo de Shards"]
  end

  subgraph CF["Plataforma Cloudflare"]
    R2["Arquivos R2"]
    Queues["Queues"]
    AI["Vectorize / AI Search"]
    Email["Email Service"]
    AE["Analytics Engine"]
  end

  Clients <-->|"WebSocket (patches ao vivo) / HTTP"| Router
  Router <--> Shard1
  Router <--> Shard2
  Router <--> AuthDO
  Router <--> SysDO
  Router --> R2
  Router --> Queues
  Router --> AI
  Router --> Email
  Router --> AE
```

---

## Pacotes

### Núcleo

| Pacote | Descrição |
|---|---|
| [`@freecorps/ember-cli`](packages/cli) | CLI `ember`: `init`, `dev` (`--remote`, `--dashboard`), `codegen`, `types`, `openapi`, `mcp`, `deploy`, `env`, `logs`, `domains`, `metrics`, `restore`, `export`, `import`, `migrate`, `e2ee`, `dashboard` |
| [`@freecorps/ember-server`](packages/server) | `defineSchema`, `defineTable`, `defineShard`, `defineComponent`, `defineTriggers`, `defineTxnState`, `mergeStreams`, builders `query`/`mutation`/`action`, compilador SQL e planejador de schema |
| [`@freecorps/ember-runtime`](packages/runtime) | Worker + Durable Objects (`Shard`, `Auth`, `System`): transações, group commit, protocolo WebSocket, scheduler, arquivos e replicação entre shards |
| [`@freecorps/ember-values`](packages/values) | Validadores `v.*`, `Shape`, JSON Schema e codificação de chaves de índice preservando ordem |
| [`@freecorps/ember-auth`](packages/auth) | Better Auth first-party em um Durable Object `Auth` dedicado, com replicação de organizações e membros para shards, escritas transacionais a partir de mutations (`ctx.authCommands`) e eventos de sessão |

### Cliente, UI e Mobile

| Pacote | Descrição |
|---|---|
| [`@freecorps/ember-client`](packages/client) | Cliente de sincronização: protocolo WebSocket, atualizações otimistas, fila offline, coordenação entre abas, canais efêmeros e plugins de cliente |
| [`@freecorps/ember-react`](packages/react) | Hooks React: `EmberProvider`, `useQuery`, `useQueries`, `useMutation`, `useAction`, `usePaginatedQuery` |
| [`@freecorps/ember-react-query`](packages/react-query) | Adaptador `emberQuery()` para TanStack Query |
| [`@freecorps/ember-convex-compat`](packages/convex-compat) | Os nomes do cliente Convex (`convex/react`, `convex/browser`, `@convex-dev/react-query`, `@convex-dev/better-auth`) sobre o Ember, para apps em migração do Convex |
| [`@freecorps/ember-offline`](packages/offline) | Adaptadores offline-first (IndexedDB, SQLite-Wasm no OPFS com FTS5, `expo-sqlite`, TinyBase), motor de queries local e coordenação entre abas |
| [`@freecorps/ember-react-native`](packages/react-native) | Integração Expo / React Native: conectividade AppState + NetInfo, fila em AsyncStorage, auth em SecureStore e registro de push |
| [`@freecorps/ember-expo-push`](packages/expo-push) | Lado do dispositivo para push cifrado: config plugin Expo (iOS Notification Service Extension), chaves no dispositivo e task de decifragem Android |
| [`@freecorps/ember-expo-updates`](packages/expo-updates) | Componente self-hosted de EAS Update (Expo Updates Protocol v1, manifestos em cache na edge, rollouts) + CLI `ember expo` |

### Criptografia Ponta a Ponta (E2EE)

| Pacote | Descrição |
|---|---|
| [`@freecorps/ember-e2ee`](packages/e2ee) | Stack completa de E2EE: AES-256-GCM e HPKE híbrido pós-quântico (X25519 + ML-KEM-768 / X-Wing), sigchains de usuário e org, Key Transparency, custódia/vault/recovery/pareamento, plugin de cliente, offline/busca/blind-indexes cifrados, migrações de dados e arquivos R2 `EMBERF2` |

### Componentes Oficiais

| Pacote | Descrição |
|---|---|
| [`@freecorps/ember-email`](packages/email) | Email transacional e entrada via Cloudflare Email Service + Email Routing: templates, supressões, threads, anexos, setup de DNS (`/cloudflare`) e entrada zero-access (`/e2ee`) |
| [`@freecorps/ember-agent`](packages/agent) | Componente de agentes de IA: threads, deltas via WebSocket, tool calls, uso, hooks React (`/react`), histórico zero-access (`/e2ee`) e os nomes e tipos do `@convex-dev/agent` (`/convex`) |
| [`@freecorps/ember-presence`](packages/presence) | Presença em tempo real, indicadores de digitação e cursores via canais efêmeros do shard (0 escritas no banco) + salas cifradas (`/e2ee`) |
| [`@freecorps/ember-push`](packages/push) | Envio de push em actions: Expo Push, APNs direto (HTTP/2) e FCM v1, registro de dispositivos e envelopes cifrados ponta a ponta (`/sender`) |
| [`@freecorps/ember-sentry`](packages/sentry) | Rastreamento de erros compatível com a Sentry Envelope API (SDKs oficiais funcionam como estão): 0 linhas no DO na ingestão, lotes em Queue, simbolicação de sourcemaps em JS puro, arquivos no R2, alertas e scrubbing de E2EE |
| [`@freecorps/ember-analytics`](packages/analytics) | Analytics de produto no Workers Analytics Engine (0 escritas em DO): ingestão `/track`, queries SQL de funis e retenção, arquivo em R2 e mini SDK cliente |
| [`@freecorps/ember-audit`](packages/audit) | Log de auditoria transacional via `defineTriggers` com diffs por campo, redação, redatores E2EE e arquivamento diário no R2 |
| [`@freecorps/ember-flags`](packages/flags) | Feature flags e configuração remota em tabela `.replicated()` avaliada localmente em cada shard (0 RTT), além de `/eval` e `/react` |
| [`@freecorps/ember-webhooks`](packages/webhooks) | Webhooks de saída (Standard Webhooks HMAC, rotação de chaves, retries com backoff, circuit breaker, DLQ, replay) + verificação no receptor (`/verify`) |
| [`@freecorps/ember-xlsx`](packages/xlsx) | Lê um XLSX em uma action, em lotes de linhas: limites conferidos antes da primeira, datas como texto, memória que não cresce com as linhas |
| [`@freecorps/ember-workpool`](packages/workpool) | Pools de concorrência limitada para actions e mutations com backoff, `onComplete` transacional, status reativo e os nomes e tipos do `@convex-dev/workpool` (`/convex`) |
| [`@freecorps/ember-workflows`](packages/workflows) | Workflows duráveis multi-etapa sobre o scheduler do shard |
| [`@freecorps/ember-rate-limit`](packages/rate-limit) | Rate limit transacional (token bucket e janela fixa) dentro de mutations e os nomes e tipos do `@convex-dev/rate-limiter` (`/convex`) |
| [`@freecorps/ember-migrations`](packages/migrations) | Migrações de dados em lotes retomáveis entre shards com dry-run, cursor, status reativo, CLI `ember migrations` e os nomes e tipos do `@convex-dev/migrations` (`/convex`) |

### Ferramentas, Testes e Dashboard

| Pacote / App | Descrição |
|---|---|
| [`@freecorps/ember-testing`](packages/testing) | Harness de testes tipado em Node sobre o motor real (`node:sqlite`): `emberTest`, identidades, jobs agendados e `expectError` |
| [`@freecorps/eslint-plugin-ember`](packages/eslint-plugin) | Regras ESLint para referências tipadas, queries/mutations síncronas, validadores de args e promises de mutations |
| [`@freecorps/ember-dashboard-sdk`](packages/dashboard-sdk) | SDK sem dependências para painéis `embed` em sandbox dentro do Ember Dashboard |
| [`apps/dashboard`](apps/dashboard) | Ember Dashboard self-hosted (Worker API + SPA React): navegador de dados (com selos E2EE), funções, logs, shards e telas de componentes |

> Procurando um app completo em produção feito com Ember? Veja [freecorps/mail](https://github.com/freecorps/mail) — um serviço de email completo (API HTTP no estilo Resend, inbox e app mobile) rodando sobre Ember e `@freecorps/ember-email`.

---

## Exemplos

Cada exemplo traz um backend `ember/` completo, uma página Vite + React em `web/` (`src/` no `tanstack-start`; nenhuma em `email-lite`, `convex-parity` e `webhooks`) e testes de integração executados por `bun run check`.

| Exemplo | Destaques |
|---|---|
| [`examples/chat`](examples/chat) | Salas e mensagens em tempo real, `useQuery`, atualizações otimistas, paginação viva, busca FTS5 e triggers transacionais |
| [`examples/todo`](examples/todo) | Índices compostos, filtros reativos, storage offline IndexedDB, queries locais e fila de mutations offline |
| [`examples/files-auth-jobs`](examples/files-auth-jobs) | Login e organizações com Better Auth, uploads pré-assinados no R2 (`v.file()`), jobs agendados, índices de vencimento (`.due()`) e crons |
| [`examples/e2ee`](examples/e2ee) | Organização cifrada ponta a ponta: sigchains, vault/lock, docs `.e2ee()`, arquivos `EMBERF2` no R2, compartilhamento O(1), email zero-access, busca híbrida cifrada e pareamento |
| [`examples/tanstack-start`](examples/tanstack-start) | TanStack Start com Better Auth: a página é renderizada no servidor já como o visitante e segue ao vivo no navegador, sem baixar os dados de novo |
| [`examples/email-lite`](examples/email-lite) | App mínimo demonstrando `@freecorps/ember-email` |
| [`examples/convex-parity`](examples/convex-parity) | O que um app Convex usa sem mudar: o `env` tipado no nível do módulo, um cron condicional e código que percorre o schema para apagar um tenant |
| [`examples/webhooks`](examples/webhooks) | Webhook de um provedor que não diz o tenant: um índice global e `ctx.directory.lookup` levam ao shard da organização, que confere |
| [`apps/example-expo`](apps/example-expo) | App de chat Expo / React Native com login, fila offline e notificações push |

---

## Destaques

### Offline-first (opcional)

`@freecorps/ember-offline` persiste os últimos resultados do servidor e suas linhas no dispositivo e executa exatamente as mesmas definições de `query()` localmente (mesmos intervalos de índice, filtros, paginação e busca FTS5) sem rede. Mutations feitas offline entram em fila, aparecem via atualizações otimistas e são reenviadas com deduplicação no servidor ao reconectar.

```ts
import { opfsStorage } from "@freecorps/ember-offline/opfs";              // browsers: SQLite-Wasm no OPFS em um Worker
import { indexedDbStorage } from "@freecorps/ember-offline/indexeddb";     // browsers: IndexedDB
import { expoSqliteStorage } from "@freecorps/ember-offline/expo-sqlite";  // React Native / Expo
import { tinybaseStorage } from "@freecorps/ember-offline/tinybase";       // apps que já usam TinyBase
import { coordinateTabs } from "@freecorps/ember-offline";                 // um storage compartilhado entre abas

// ember-offline.worker.ts
import { serveOpfsStorage } from "@freecorps/ember-offline/opfs-worker";
import schema from "../../ember/schema";
import { list } from "../../ember/messages";
serveOpfsStorage({ name: "chat", schema, queries: { "messages:list": list } });

// app
import { EmberClient } from "@freecorps/ember-client";
import { addMessage } from "./optimistic"; // seu optimistic update de messages:send

const client = new EmberClient({
  url,
  storage: opfsStorage({ worker: new Worker(new URL("./ember-offline.worker.ts", import.meta.url), { type: "module" }) }),
  optimisticUpdates: { "messages:send": addMessage },
});
```

Cada mutation na fila lembra qual identidade (JWT `sub`) a criou: ao sair ela aguarda, se a mesma identidade voltar ela é enviada, e se outra identidade entrar no aparelho ela é descartada (`identity_changed`). Use `client.discardPending()` para limpar a fila manualmente (por exemplo, ao sair em um dispositivo compartilhado). Veja [docs/design/contracts.md](docs/design/contracts.md) ("Offline").

### Criptografia Ponta a Ponta (opcional)

Marque tabelas com `.e2ee({ mode: "required" | "optional", fields, scope })` e adicione `@freecorps/ember-e2ee/client` em `EmberClient({ plugins })`. Seu app lê e escreve objetos tipados normalmente enquanto o plugin cuida da verificação de chaves, selagem AEAD e blind indexes — o servidor nunca vê as chaves em claro nem o conteúdo em claro dos campos selados. Uma tabela `optional` também aceita documentos em claro, que o servidor guarda sem cifrar; use `mode: "required"` para recusar escritas em claro. Os bytes de arquivos são selados à parte com `uploadEncryptedFile` (`@freecorps/ember-e2ee/files`) antes de chegar ao R2, e a busca full-text sobre documentos decifrados vem de `@freecorps/ember-e2ee/search` (`searchIndexer` + `memoryFtsWorker`), junto com o plugin.

Veja [`packages/e2ee/README.md`](packages/e2ee/README.md), [`examples/e2ee`](examples/e2ee) e [docs/design/e2ee.md](docs/design/e2ee.md).

### Vindo do Convex

O Ember oferece **codemods** e um **importador de dados** para migrar apps Convex existentes:

- **Migração de código**: `ember migrate convex` reescreve um diretório `convex/` para Ember (`schema.ts`, funções, triggers, middleware) — veja [docs/migrate-from-convex.md](docs/migrate-from-convex.md).
- **Migração dos clientes**: `ember migrate convex-client` move os imports dos clientes para os nomes do Convex sobre o Ember ([`@freecorps/ember-convex-compat`](packages/convex-compat)) e lista o que não conhece. Com `--native`, os nomes que são iguais nos pacotes do próprio Ember vêm deles.
- **Migração de dados**: `ember import convex` importa snapshots ZIP do Convex (incluindo arquivos) diretamente para os shards do Ember preservando `_id`, `_creationTime` e storage IDs.

```ts
// ember/import.config.ts
import { defineImport } from "@freecorps/ember-server";
export default defineImport({
  route: (table, doc) => (table === "organizations" ? `org:${doc._id}` : `org:${doc.organizationId}`),
  // Tabelas com `.within(parent, field)` no schema seguem o shard do pai.
  skip: ["sessions"],
});
```

```sh
ember import convex snapshot.zip --dry-run
EMBER_ADMIN_TOKEN=... ember import convex snapshot.zip --env staging
ember import verify convex snapshot.zip --env staging
CONVEX_DEPLOY_KEY=... EMBER_ADMIN_TOKEN=... ember import convex --from-deployment https://x.convex.cloud --env staging --watch --allow-missing
```

Um import cujos documentos citam arquivos que o shard não tem faz todo o resto, avisa e sai com 1; `--allow-missing` aceita isso (um snapshot sem os arquivos, ou `--from-deployment`, que só traz documentos). Um import posterior com os arquivos os envia.

Detalhes sobre formatos, delta streaming e `ember export` / `ember import ember`: [docs/design/contracts.md](docs/design/contracts.md) ("Importing from Convex").

### Segredos e Variáveis de Ambiente

Gerencie segredos e variáveis de ambiente do Worker com `ember env` (nomes iniciados com `EMBER_` são reservados ao Ember):

```sh
ember env set STRIPE_KEY --env prod                     # prompt oculto (ou via stdin)
ember env set STRIPE_KEY --from-env STRIPE_KEY --env prod   # CI: lê de variável de ambiente
ember env list --env prod                               # lista apenas os nomes
ember env get STRIPE_KEY --env prod                     # verifica status (--reveal imprime o valor com EMBER_ADMIN_TOKEN)
ember env rm STRIPE_KEY --env prod
ember env set PUBLIC_URL https://app.example --var --env prod   # variável comum em ember.json
```

Os segredos ficam no Worker `ember-<project>-<env>`, entram em vigor imediatamente e permanecem intactos a cada `ember deploy`. Localmente, `ember dev` carrega esses valores de `.dev.vars` ao lado de `ember.json`.

---

## Documentação

Toda a documentação técnica do repositório está em inglês:

| Documento | Conteúdo |
|---|---|
| [docs/PLAN.md](docs/PLAN.md) | Arquitetura, decisões de design (D1–D12), roadmap e limites da Cloudflare |
| [docs/design/contracts.md](docs/design/contracts.md) | Contratos internos do motor, runtime, protocolo WS, auth, arquivos, offline, componentes e E2EE |
| [docs/design/dx.md](docs/design/dx.md) | DX TypeScript, validadores, middleware, tratamento de erros, codegen e OpenAPI |
| [docs/design/e2ee.md](docs/design/e2ee.md) | Modelo de ameaças, criptografia, sigchains, Key Transparency e migrações de E2EE |
| [docs/PERFORMANCE.md](docs/PERFORMANCE.md) | Benchmarks e melhorias de performance medidas |
| [docs/migrate-from-convex.md](docs/migrate-from-convex.md) | Guia do `ember migrate convex` |
| [docs/upgrade-0.14.md](docs/upgrade-0.14.md) | O que procurar em um app, e no ambiente dele, ao passar da 0.13.5 para a 0.14 |
| [docs/RELEASING.md](docs/RELEASING.md) | Empacotamento, export conditions e publicação no npm |
| [docs/spikes/](docs/spikes) | Evidências de protótipos, benchmarks em produção na Cloudflare e medições de E2EE |

---

## Desenvolvimento

O Ember é um monorepo em Bun workspaces. Tudo roda diretamente a partir dos fontes TypeScript via export condition `@freecorps/ember-source` — nenhum build é necessário para testes, typecheck ou `ember dev` dentro do repositório (veja [AGENTS.md](AGENTS.md)).

```sh
bun install
bun run check          # typecheck + lint:any + knip + testes de scripts + todos os testes de pacotes e exemplos
bun run check:changed  # roda verificações apenas nos workspaces alterados
bun run build          # compila dist/ de todos os pacotes (o que vai para o npm)
bun run verify:pack    # empacota tarballs, instala em projeto temporário, roda o CLI e faz typecheck
```

---

## Contribuindo

Contribuições são muito bem-vindas! Leia [CONTRIBUTING.md](CONTRIBUTING.md) antes de abrir uma issue ou pull request.

> **Idioma do repositório:** Todas as **issues**, **pull requests**, **mensagens de commit**, **documentação técnica** e **comentários no código** devem ser escritos em **inglês**. Versões traduzidas do README principal (como este `README.pt-BR.md`) são mantidas como arquivos complementares.

---

## Licença

[MIT](LICENSE)
