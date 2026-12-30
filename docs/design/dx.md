# DX and Types: The Complete Map

> Status: accepted (2026-11-12), with the recommendations in §7, and implemented: Phases A–C in PR #73 (`D13`), D in PR #74 (`D14`), E in PR 3 (`D15`); contracts in `contracts.md`.
> Incremental codegen, `ember types`/`ember openapi` via `manifest.json`, and identity claims typed from `auth.config.ts`: PR 5a (v0.10).
> Left out (for later): the language service plugin (§3.12, optional); the `push` component (generic boundary of the device registry) and polymorphic parts of `email` still contain `any`, within the `bun run lint:any` budget.
> Evidence: the current Ember codebase (with reproductions performed in this analysis) and "the reference app", a large private production app on Convex 1.46 (215 modules in `convex/`, 1,208 lines of `api.d.ts`).

**Goal:** hover over `api.messages.send` in VS Code and see, without opening the server: the args, the return type with readable names (`Doc<"messages">`, not 40 expanded lines), **the errors the function can throw and each one's payload**, the shard it runs on, its documentation, and a link to the handler. All of this with zero `any` on the public surface and without the client typechecking server code.

---

## 0. One-Screen Summary

| # | Proposal | Why | Does Convex have it? |
|---|---|---|---|
| DX1 | **Per-function contract** statically generated: args, return type, **errors**, shard, visibility, docs, source | foundation for everything else | partial (no errors and no shard) |
| DX2 | **Per-function typed errors** (`defineErrors`, `throw errors.X(...)`), inferred by codegen and shown on hover | today `code: string` and `data: unknown`; the reference app reinvents this with casts | no (`ConvexError<any>`) |
| DX3 | **Zero public `any`**: `unknown` instead of `any`, string refs only via `unsafeRef()` | today `useQuery("x:y", { anything: 1 })` compiles | no |
| DX4 | **Truly required args** on the client | today `useMutation(api.messages.send)()` compiles without args (reproduced) | yes |
| DX5 | **Convergent and incremental codegen** (fixed point, reused TS program, `--check` in CI) | today a clean clone silently generates `any` (reproduced) | n/a (Convex imports modules) |
| DX6 | **Short hover + Go to Definition** (named types, propagated JSDoc, declaration map) | today the return type is expanded inline, with no docs and no F12 | F12 yes, at the cost of typechecking the entire server |
| DX7 | **Typed shards and routing from args** | today `shard?: string` built by hand | does not exist (no shards) |
| DX8 | **Typed middleware on the builder** (`query.use(...)`) that adds ctx, args, and errors | the reference app relies on `convex-helpers` for this | via `convex-helpers` |
| DX9 | **Context types**: `ctx.env`, identity claims, generated components | today `Record<string, unknown>` and hand-written `Ref<>` | partial |
| DX10 | **Validators v2**: `pick/omit/partial/extend`, `schema.doc()`, pagination, refinements, Standard Schema, client pre-validation | the `chat` example recreates `paginationOpts` by hand | partial |
| DX11 | **Typed HTTP routes** + typed fetch client + OpenAPI | `httpAction` today is raw `Request → Response` | no |
| DX12 | **Tooling**: diagnostics in `ember dev`, ESLint plugin, AI guide generated from the project, typed test harness | closes the loop | partial |

---

## 1. Where We Are

### 1.1 What Ember already does better than Convex (keep)

- **Static `api.d.ts` with no server imports** (`packages/cli/src/codegen/index.ts`). Convex generates `import type * as accounts from "../accounts.js"` for **every** module and builds `api` with `ApiFromModules<typeof fullApi>`. Measured consequences in the reference app:
  - typechecking the root project uses **~3.6 GB of RAM** and only became tolerable after migrating to TypeScript 7 (about five times faster than 5.9);
  - **inference cycles**: `api` depends on modules, which depend on `api`. The official Convex guide (`convex/_generated/ai/guidelines.md`) tells you to annotate the handler's return type; the reference app has **35 `makeFunctionReference("mod:fn")` by name**, with comments that say the inference is circular and gives `any`. It also wrote **1,745 `returns:` validators**, largely to break cycles and make typechecking cheaper.
  - In Ember, the server imports the static `api.d.ts` and the cycle does not exist. **This advantage is structural and must be preserved in any redesign.**
- Synchronous handlers checked at the type level (`SyncOnly<R>`), `ctx.vectorSearch`/`ctx.aiSearch` typed per index, `ctx.db.increment` restricted to numeric fields, `IndexRangeBuilder` following the index's field order.
- The examples (`examples/*/ember`) have zero `any`.

### 1.2 Confirmed defects

All were reproduced in this analysis in a copy of `examples/chat` (since deleted).

| # | Defect | Where | Reproduction |
|---|---|---|---|
| B1 | **Required args are optional on the client.** `client.query/mutation/action` take `args?`; `useQuery` defaults to `{}`; `ReactMutation` is `(args?) =>`; `useAction` likewise. | `client/src/client.ts:793,855,891`, `react/src/index.ts:81,90,117`, `react-query` (`emberQuery`, `emberQueryOneShot`) | `c.mutation(api.messages.send)`, `useQuery(api.rooms.get)`, and `send()` all compile; the error only shows up at runtime (`ValidationError`). The server side already gets this right with `OptionalRestArgs`. |
| B2 | **String refs are accepted across the entire API and become `unknown`/`Record<string, unknown>`.** | `QueryRef = FunctionReference<"query"> \| string` (react, react-query, client) | `useQuery("rooms:get", { nope: 1 })` compiles. A typo in the function name only appears at runtime (`FunctionNotFound`). |
| B3 | **Codegen does not converge: in a clean clone, return types depending on `ctx.runQuery` silently come out as `any`.** Step 1 writes the stub `export declare const api: any` (`codegen/index.ts:72`), and inference runs once against it. | `codegen/index.ts`, `codegen/returnTypes.ts` | `outer = query({ handler: (ctx) => ctx.runQuery(internal.rooms.inner) })` → 1st run: `FunctionReference<"query","public",{},any>`; 2nd: the right type. For the same reason, when the callee changes, the caller stays **one generation behind**. Because `_generated/` is not committed, every CI run and every fresh clone hits this. |
| B4 | **Untyped errors.** `EmberError.code` is `string` and `data` is `unknown` on the client; on the server, `code` is restricted to `EmberErrorCode`, and the app has no way to throw a custom code. `throw new Error("No such room")` arrives as `code: "Error"`. | `server/src/errors.ts:27`, `client/src/errors.ts` | The email component does `new EmberError("RateLimited" as any, …)` (`email/src/component.ts:249`). |
| B5 | **Poor hover.** The return type is printed inline and expanded (without `Doc<"rooms">`), with no function JSDoc and no Go to Definition (the `.d.ts` has no declaration map). | `codegen/returnTypes.ts` (`TypePrinter`), `apiDts()` | On `api.messages.list`, the hover is ~20 lines of object literal. In an app like the reference app, it reaches hundreds. |
| B6 | **`any` leaking to the user.** `v.any()` infers `any` (`values/src/validators.ts:84`), `AnyDataModel.document: any`, `OptimisticUpdate<Args = any>`, `MutationOptions<Args = any>`, `anyApi: any`, `anyComponents: any`. | `values`, `server`, `client` | A `v.any()` on a field turns off typechecking for everything that reads that document. |
| B7 | **Components write their own types by hand.** Client refs are duplicated `Ref<"query", {...}, ...>` (`email/src/client.ts:92+`, `workflows/src/index.ts:37+`), and internal helpers use `type Ctx = { db: any; … }` (`email/src/component.ts:108`) because `componentBuilders` does not export ctx types. | `email`, `workflows`, `push`, `rate-limit` | Accounts for most of the ~330 `any` occurrences (regex count) in `packages/*/src`: email 97, server 83, workflows 33, push 27, client 20. |
| B8 | **Shards are strings.** `ShardOptions.shard?: string`, and a function does not declare which shard kind it runs on (PLAN §3 envisioned `shard: "mailbox"` on the definition; this was never done). | `client/src/client.ts:104`, `server/src/functions.ts` | Calling a `mailbox` function on shard `org:acme` compiles. |
| B9 | **Untyped context:** `ctx.env: Record<string, unknown>` and `Identity.claims?: Record<string, unknown>`. | `functions.ts:222`, `types.ts:59` | `ctx.env.STRIPE_KEY` is `unknown` and requires a cast. |
| B10 | **Missing validator helpers:** `paginationOptsValidator` (chat recreates it by hand in `examples/chat/ember/messages.ts:7`), `paginationResultValidator`, `.pick/.omit/.partial/.extend`, `schema.doc(table)`, `v.record(keys, values)`. | `values` | — |
| B11 | **Duplicated and divergent pagination type:** React declares `continueCursor: string \| null` (`react/src/index.ts:147`) while the server declares `string` (`server/src/query.ts`). | `react`, `server` | — |
| B12 | **Codegen cost:** a fresh `ts.createProgram` on every save in `ember dev`, without reusing the previous program. Takes ~550 ms in chat (8 functions); will grow with the app. Moreover, TS 7 (which the reference app already uses) has no JavaScript API. | `returnTypes.ts` | — |

### 1.3 What the reference app teaches about Convex in production

Counts are occurrences in the whole repository of that app.

| Signal | Numbers | What it means for Ember |
|---|---|---|
| Types hand-derived from `api` | 476× `FunctionReturnType<typeof api.x.y>`, 100× `FunctionArgs<>`, patterns like `FunctionReturnType<typeof api.x.list>["page"][number]` | Generate **named aliases** per function (`Returns<>`, `Item<>` for pages) and export user-declared server types |
| `Doc<>` and `Id<>` everywhere | 2,624× `Doc<"…">`, 3,720× `Id<"…">` | Keep `Doc`/`Id` and print them **by name** in the generated return type (B5) |
| Application errors | one global union with 50+ codes, untyped details, and a cast to read the code | **Per-function** errors, with payload typed by validator (DX2) |
| Client error handling | a helper normalizes `error.data` and `error.cause` and even infers the code from the message; dialogs compare the code as a string and then validate the payload at runtime | `isError(e, api.orders.confirm, "StockShortfall")` narrows the type; `e.data` arrives already validated |
| Did it commit or not? | the mobile app uses `!(error instanceof ConvexError)` to mark work as `uncertain` | Errors need to say whether the mutation **was rejected** or whether the outcome **is unknown** (network) |
| Messages | one map of default messages on the server, and two more maps on web | Default message per code on the server and typed map per code on the client (i18n) |
| Middleware | `convex-helpers` `customMutation` + `Triggers`, with 7 "accumulators" executed at the end of the mutation | First-class `query.use()` / `mutation.use()`, with `onSuccess` (DX8) |
| Type cycles | 35 refs by name, annotated handlers, 1,745 `returns:` | Ember already solves this; codegen just needs to converge (B3) |
| Typecheck cost | TS 7, `--checkers 2`, ~3.6 GB | The client must not import the server (already true); codegen needs a TS 7 strategy (B12) |

---

## 2. Principles

1. **One contract per function, generated, static.** `api.d.ts` continues to import no server code. What the server knows (validators, handler, errors, shard, docs) becomes type text.
2. **Types tell the truth or fail loudly.** An inferred `any` or `unknown` emits a warning in `ember dev` and an error in `ember codegen --strict`. Never silent.
3. **The typed path is the easy path.** String refs exist only behind a scary name (`unsafeRef`).
4. **Hover is UI.** Generated types are written for humans: short names, docs, one line per concept.
5. **Infer by default, declare to lock.** Returns and errors are inferred; `returns:` and `errors:` become a checked contract when the author wants stability (public API, components).
6. **No new mandatory dependencies** in `values`/`server` (they run in workerd, browsers, and RN).

---

## 3. Design

### 3.1 Contract and `FunctionReference` v2

```ts
// single type, shared by server, client, and the generated api.d.ts (structurally compatible)
declare const REF: unique symbol;
export interface FunctionReference<
  Type extends "query" | "mutation" | "action",
  Vis extends "public" | "internal",
  Args,            // what the caller sends (input: fields with defaults are optional)
  Returns,
  Errors extends AppErrorShape = never,
  Shard extends ShardSpec = ShardSpec,
> {
  readonly [REF]: true;          // a string is not assignable (DX3)
  readonly _type: Type;
  readonly _visibility: Vis;
  readonly _args: Args;
  readonly _returnType: Returns;
  readonly _errors: Errors;
  readonly _shard: Shard;
}
```

- The fields remain phantom (type-only); the runtime remains the Proxy with `Symbol.for("ember.functionName")`.
- Public helpers: `Args<F>`, `Returns<F>`, `Errors<F>`, `Item<F>` (item of a paginated return), `Doc<T>`, `DocInput<T>` (without system fields), `Id<T>`.
- For hover, the generated `api.d.ts` uses short aliases: `Query<Args, Returns, Errors>`, `Mutation<…>`, `Action<…>`, `InternalQuery<…>`.

**Target hover** (`api.messages.send`):

```
(property) send: Mutation<{ roomId: Id<"rooms">; author: string; body: string }, Id<"messages">, RoomNotFound | MessageTooLong | Unauthenticated>

Sends a message to a room.

@shard room (from args.roomId)
@throws RoomNotFound — { roomId: Id<"rooms"> }
@throws MessageTooLong — { max: number }
@throws Unauthenticated — (from middleware authed)
@source ember/messages.ts:24
```

### 3.2 Typed errors (DX2)

**Server:**

```ts
// ember/errors.ts (convention; can live in any module under ember/)
import { defineErrors, v } from "@freecorps/ember-server";

export const errors = defineErrors({
  RoomNotFound: { data: v.object({ roomId: v.id("rooms") }), message: "This room no longer exists." },
  MessageTooLong: { data: v.object({ max: v.number() }), message: (d) => `Messages are limited to ${d.max} characters.` },
  StockShortfall: { data: v.object({ canOverride: v.boolean(), lines: v.array(shortLine) }) },
  Unauthenticated: {},
});

// ember/messages.ts
export const send = mutation({
  args: { roomId: v.id("rooms"), author: v.string(), body: v.string() },
  errors: [errors.RoomNotFound, errors.MessageTooLong],   // optional: locks the contract
  handler: (ctx, { roomId, body }) => {
    if (body.length > MAX) throw errors.MessageTooLong({ max: MAX });
    if (!ctx.db.get(roomId)) throw errors.RoomNotFound({ roomId });
    return ctx.db.insert("messages", { roomId, author, body });
  },
});
```

- `errors.X(data)` returns an `AppError<"X", Data>` (subclass of `EmberError`) and works anywhere: handlers and `lib/` helpers (the reference app's own throwing helper becomes this).
- **On the wire:** `{ kind: "app", code, message, data }`. The server validates `data` against the validator before sending: a malformed payload becomes a system error and is logged, never leaked.
- **System errors** remain `EmberErrorCode` (`ValidationError`, `TooManyReads`, …), with `kind: "system"`. A user's `throw new Error(...)` becomes `{ kind: "system", code: "Internal" }`, with the message hidden in production (as Convex does) and visible in `ember dev`.
- **On the client side, the error says whether a commit happened:** `error.outcome: "rejected"` (the server responded and nothing was written) or `"unknown"` (network dropped after send; dedup by `mid` makes resending safe). This replaces the reference app's `instanceof ConvexError → uncertain`.

**How codegen discovers errors** (since TypeScript has no `throws`):

1. **Call-graph inference** (best effort, via the type checker): in the handler body and in project functions it calls (resolved by the checker, up to N levels), codegen looks for `throw errors.X(...)` and `ctx.fail.X(...)`, as well as `ctx.runQuery/runMutation(ref)`, whose errors propagate. A call inside `try` only propagates if the `catch` rethrows.
2. **Declaration** (`errors: [...]`): this is the contract. Codegen warns if inference finds an error outside the list ("`send` may throw `Forbidden` (lib/authz.ts:40) and does not declare it") and fails under `--strict`. It is also how a component's error, which inference does not see, gets into the contract (`errors: [rateLimitErrors.RateLimited]`).
3. Errors added by middleware (`.use()`, §3.8) are included automatically.
4. Optional, at the type level: when `errors` is declared, `ctx.fail` exposes only the codes in the list. This gives a compile-time error when trying to throw something undeclared.

**Client:**

```ts
import { isError } from "@freecorps/ember-client";

try { await send({ roomId, author, body }); }
catch (e) {
  if (isError(e, api.messages.send, "MessageTooLong")) toast(`max ${e.data.max}`);   // e.data: { max: number }
  else throw e;
}

// or without exceptions:
const r = await send.safe({ roomId, author, body });
if (!r.ok) switch (r.error.code) {           // discriminated union: "RoomNotFound" | "MessageTooLong" | SystemErrorCode
  case "RoomNotFound": …
}
```

- `_generated/errors.js` + `.d.ts`: each error with `.code` and `.is(e)`, without importing the server, for use outside the context of a specific function.
- Messages: the server holds the default message; the client can pass `errorMessages: { [code]: (data) => string }`, typed by the app's error codes (i18n).
- React Query: `TError` becomes `EmberErrorOf<F>`, and `useMutation({ ...emberMutation(api.x.y) })` comes pre-typed.

### 3.3 Precise args (DX4)

- All client entry points use the same `OptionalRestArgs<F>` as the server: `[args?]` only when `{}` is assignable to `Args`.
  - `client.query(ref, ...args)`, `client.mutation(ref, ...[args, opts])`: options move to a 3rd positional parameter, or an overload taking `{ args, shard, optimisticUpdate }`.
  - `useQuery(ref, ...argsOrSkip)`: `"skip"` still works.
  - `ReactMutation<M>` becomes `(...args: OptionalRestArgs<M>) => Promise<Returns<M>>`.
- **Input** and **output** args split when `.default()` and transforms exist (§3.10): the client sees the input, the handler receives the output.
- Type tests enforce every case (`expectTypeOf`, §5).

### 3.4 No public `any` (DX3)

- Refs: typed overloads accept only `FunctionReference`. Strings work only via `unsafeRef<"query">("mod:fn")`, which returns `FunctionReference<"query", …, unknown, unknown>`.
  - A codemod replaces string literals with `api.x.y` when the name exists in the manifest.
  - `optimisticUpdates: { "messages:send": … }` and `queries: { "messages:list": list }` (offline) become typed keys (flattened `keyof typeof api`) or a list of `[api.messages.send, fn]` pairs.
- `v.any()` → `unknown`. Anyone who truly wants `any` uses `v.unsafeAny()`. This is an intentional breaking change, announced in the CHANGELOG.
- `OptimisticUpdate<Args = unknown>`, `MutationOptions<Args = unknown>`. `anyApi`/`anyComponents` become internal.
- Internal CI lint: `@typescript-eslint/no-explicit-any` as an error in `packages/*/src`, with a per-file allowlist that can only shrink.

### 3.5 Codegen v2 (DX5, DX6)

**Pipeline:**

```
discover → load (esbuild/eval, as today) → manifest
        → type oracle (reused TS program, with virtual host)
        → fixed point: api.d.ts in memory → infer → compare → repeat (max 4)
        → emit: api.d.ts (+ .map), types.d.ts, errors.{js,d.ts}, dataModel.d.ts, server.d.ts, components.d.ts, manifest.json
```

1. **Convergence (fixes B3).** Inference sees the previous iteration's `api.d.ts` through a virtual `CompilerHost` (nothing is written to disk between iterations).
   - Iteration 1 starts from functions with `returns:` and already-known types. Iteration stops when the text no longer changes.
   - A genuine cycle (A returns B, which returns A) terminates at `unknown`, with a warning showing the cycle and suggesting `returns:`.
   - The `api: any` stub goes away; the very first file written to disk is already the converged result.
2. **Incremental.** `ts.createSemanticDiagnosticsBuilderProgram` / `oldProgram`, reused across saves in `ember dev`. Re-infers only changed modules and callers of their functions (manifest graph). Targets: **< 150 ms per save** and **< 3 s cold** on a synthetic 200-module project (new benchmark in `packages/cli/test`).
   - ✅ Implemented as follows (PR 5a): `TypeOracle` keeps the builder program and, per module, its inferred types (return type, errors, JSDoc, source position, the named types defined while printing it) and diagnostics. The cache key is the version of the module and everything it transitively imports (the builder's `getAllDependencies`), global scripts and modules that augment the global scope or another module (`declare global`, `declare module "x"`: usable without import), plus the named types defined before it (the name a type receives depends on earlier ones). A pass re-infers only modules whose file changed and those that import them; the rest come from cache. The graph is the import graph, not the manifest graph: the body of a helper (`lib/`) changes the inferred errors of its callers, so anything importing a changed file is re-inferred even if its signature did not change. The builder's own diagnostic accounting (emitting `.d.ts` to compare signatures) cost more than it saved and is not used.
   - Diagnostics are requested once, after the pass that converged (previously they were computed on every pass after the first), and after the generated files are written (#725). They are only warnings, so nothing waits for them: `ember codegen` still prints them in their old place before it exits, `ember dev` prints them once the new version runs, or once it failed to.
   - Each module's diagnostics come from the program of the pass that inferred it, while its cache key is still the same (#725): that checker already has the types of the module and of the schema. A later pass has a new checker, which would work them out again. Only the modules that the last pass inferred again are checked in the last program.
   - Unions are printed in canonical order (lexicographical, `null`/`undefined` at the end): the compiler's order is type-creation order, which depends on what it checked earlier, and an incremental run checks less than a full one. Test: a sequence of edits (body, helper, return type, added/removed module, type error) produces at every step the exact same files and warnings as a from-scratch codegen (`codegen-incremental.test.ts`).
   - Measured (dev laptop, oracle per round): synthetic 30-module project, body edit **~100 → ~27 ms**, no-op round 103 → 7 ms, return-type change (every module importing `api` is re-inferred) 175 → 125 ms, cold unchanged (~660 ms). `examples/files-auth-jobs` (9 modules): edit 46–49 → 35–43 ms, no-op 49 → 6 ms; there the bulk of the time is the first check of `@freecorps/ember-server`'s generic types, paid by whichever module is checked.
   - Measured on a large app (#725; synthetic, 271 tables × 1,830 functions, nothing generated yet, one run each): 60 → 16 CPU seconds and 50 → 10 s of waiting, 689 → 171 billion instructions, peak memory 2.6 → 1.8 GB. When half of the modules import the generated `api`, which takes three passes: 65 → 34 CPU seconds, 55 → 22 s, 965 → 356 billion instructions; there the peak memory is 5 % higher (3.1 → 3.2 GB), since the first pass's checker is kept until the diagnostics are found.
     Most of it came from one type. `DataModelFromSchema` is a mapped type at its top, so `DataModel` keeps its name and the checker skips it when it infers the arguments of `query({...})`; as a conditional type it was walked table by table, three times per function. What is left is the schema (about 110 million instructions per table, spread over its fields and indexes) and the functions' own bodies, both once per pass.
3. **TS 7.** The "type oracle" sits behind an interface. Today it runs on the `typescript` 5.9 bundled with the CLI, a private dependency that does not collide with the user's version. Once the `tsgo` API stabilizes, it slots in as a second backend. The user is free to use `tsc` 7 to typecheck their app, because `api.d.ts` is plain text.
4. **Named types (fixes B5).** `TypePrinter` recognizes:
   - `DocFor<T, V>` → `Doc<"t">` and `WithoutSystemFields<Doc<"t">>` → `DocInput<"t">`; `PaginationResult<X>` → `PaginationResult<…>`; the `Id`/`FileId` brands (as it already does);
   - **user-exported types in `ember/`** (`export type RoomSummary = …`, `export interface …`): emitted once in `_generated/types.d.ts` under the same name and referenced by name. The client does `import type { RoomSummary } from "../ember/_generated/types"`.
   - A large anonymous type (> N lines) becomes a generated alias `Returns_messages_list`, so hover shows the name.
   - A built-in type behind an alias (`type Bytes = Uint8Array<ArrayBuffer>` in a package) is printed by its own name, and a member whose key is a symbol is left out: the wire carries string keys only, and the checker's name for such a key is a number that any edit changes (#859).
5. **Propagated JSDoc:** the comment on `export const` is copied to the `api` member and receives the generated `@shard`, `@throws`, `@source`, and `@deprecated` tags (the last one if the author marked it).
6. **Go to Definition:** `api.d.ts.map` (declaration map) maps each member to the `export const` in the server file. F12 on `api.messages.send` opens `ember/messages.ts`, without the client needing to typecheck the server.
7. **Diagnostics:** type errors in `ember/` modules are shown with code frames in `ember dev`, and every `unknown`/`any` return type reports why ("`res.json()` is `any` in ember/stripe.ts:31; use `returns:` or a validator").
8. **CLI:**
   - `ember codegen --check` (CI: fails if `_generated` would change);
   - `ember codegen --strict` (fails on inferred `any`/`unknown` and on undeclared errors);
   - `ember types <fn>` (prints a function's contract in the terminal).
   - `ember types` and `ember openapi` read `_generated/manifest.json` (+ the contracts from `api.d.ts`) when it is up to date, without evaluating or typechecking the project: `.ember/codegen/sources.json` stores the hash of the two and of the sources (sha256 of everything under `ember/` except `_generated`, of files outside `ember/` that codegen read — those in the inference program and those imported by the evaluated bundle, such as a `../route-shapes.ts` from `ember/http.ts`, including from a sibling workspace package (`../`), never from `node_modules` — and of `ember.json`/`package.json`/`tsconfig.json`); a stamp containing paths codegen does not write (absolute paths, `node_modules`) is rejected; if any hash differs, they fall back to in-memory codegen. `files-auth-jobs`: 0.66 → 0.18 s.

### 3.6 Typed shards (DX7)

```ts
// schema
shards: { room: defineShard({ key: v.id("rooms") }), org: defineShard({ key: v.string() }) },

// function: declares the shard kind and where the key comes from (serializable in the manifest)
export const list = query({
  shard: { room: "roomId" },                    // key is args.roomId
  args: { roomId: v.id("rooms"), paginationOpts },
  handler: …,
});
export const stats = query({ shard: "org", handler: … });   // key comes from the caller
export const mine = query({ shard: { org: fromAuth("org") }, handler: … });   // key is the session's `org` claim
```

- **Client:** `useQuery(api.messages.list, { roomId, paginationOpts })` routes automatically to `room:<roomId>`, with no `shard` in options. For `stats`, the type **requires** `{ shard: ShardRef<"org"> }`. `shards.org("acme")` is generated and returns the `ShardRef<"org">` brand.
- **Shard from identity (`fromAuth`, multi-tenant where the org comes from the session):** `fromAuth` is exported from `./_generated/server` (and from `@freecorps/ember-server`). `useQuery(api.x.mine)` routes to `org:<token's org claim>` without `shard`: the client reads the claim from the JWT payload without verifying it (the server verifies it). The Worker routes HTTP calls by the verified claim. The engine rejects missing identity (`Unauthenticated`) and a mismatched claim (`WrongShard`), checking per caller without losing the shared result across members of the org.
  - Switching the active org switches the token; the client moves subscriptions (`loading` until the new org's value arrives). A mutation stays on the shard it had when enqueued.
  - Opaque token (no readable payload) or missing claim: `no_shard`, unless `{ shard }` is passed.
  - Jobs scheduled by these functions run as system, without identity, on the shard where they were scheduled.
  - In `api.d.ts`: `OnClaimShard<"org", "org">`; in the manifest: `{ kind, fromClaim }`.
- **Server:** `ctx.onShard(shards.room(id))`; `runtime` checks that every touched table belongs to the function's shard kind (the error points to the table).
- In the manifest, `FunctionManifest.shard = { kind, fromArg?, fromClaim? }`. This is what PLAN §3 envisioned.
- `defaultShard` continues to exist for single-shard apps and is typed as `ShardRef`.

### 3.7 Typed context (DX9)

- **`ctx.env`:** codegen generates `Env` from `ember.json` (`resources`: R2, AI, Queues, Browser…) and from a variable declaration in `ember.config.ts` (`env: { STRIPE_KEY: v.string(), FEATURE_X: v.optional(v.string()) }`).
  - Deploy refuses to push if a required variable is missing.
  - `ember dev` validates `.dev.vars` against the declaration.
  - ✅ Module-level `env` (#245): `import { env } from "./_generated/server"` is the same typed, checked view outside a ctx (module scope, helpers, HTTP actions), as on Convex. Queries and mutations may read only the vars listed in `defineApp({ env: { APP_URL: v.string(), STRIPE_KEY: v.string() }, publicEnv: ["APP_URL"] })` (`EnvNotPublic` otherwise): their results are deterministic and reach clients, so which config they see is explicit, and a secret is never read there by accident.
- **Identity:** `Identity<Claims>`, with claims coming from `auth.config.ts`. With local `ember-auth`, `ctx.auth.user()` returns `Doc<"auth:user"> | null`. `ctx.auth.require()` returns the identity or throws the typed system error `Unauthenticated`.
  - ✅ `ctx.auth.user()` (#238; queries and mutations, synchronous): the caller's row of this shard's copy of `auth:user` (`ember.replicate.organization`), found by its Better Auth `id`, so it is reactive and typed as `Doc<"auth:user"> | null`. `null` when nobody is signed in or the caller is not in the shard's organization. Where there is no copy to answer from it throws instead of answering `null`, which would read as "signed out": `WrongShard` in `global:main` and in a shard of a kind that never gets the copy, `Unavailable` in a shard its first copy has not reached, `InvalidFunction` in an app that copies no Better Auth table and in a component. Actions have `ctx.authAdmin.user.findOne`. Details in contracts.md.
  - ✅ Claims (PR 5a): `ClaimsOf<typeof authConfig>` (`@freecorps/ember-auth`) is what the app declares: Better Auth's JWT claims (`sid`, `email`, `name`, `emailVerified`), `org?` with the `organization()` plugin, and whatever `ember.claims` returns, **optional** (the function may leave one out, and a JWT from before a claim was added lacks it; every credential has the same ones, with `remoteAuth` too, #651). `defineAuth` carries this on a type-only field (`__claims`), in both value and function forms.
  - Codegen prints the type to `_generated/claims.d.ts` (`export type Claims = {...}`, no imports: usable on the client). `_generated/server.d.ts` passes `Claims` to the builders (last parameter of `QueryBuilder`/`MutationBuilder`/`ActionBuilder`/`HttpActionBuilder`, `QueryCtx<DM, Claims>`...), to `TriggerCtx`, `defineTriggers` and `defineTxnState`, and exports `Identity` and a `fromAuth` whose name is `ClaimName<Claims>`: `fromAuth("tenant")` without that claim is a type error, and the builder's `shard` rejects a `FromAuth` with another name even when using the generic `fromAuth`. The `ctx` that a component gives a callback of the app (`migrateOne`, `onComplete`, `key` of `hookAPI`) has `AppClaims`, which is `any`: a component does not know the app's claims, and the app's helpers take its own `MutationCtx`.
  - The type comes from a separate TS program (Better Auth's types stay out of the modules program) and is recomputed only when `auth.config.ts` or a file it read changes (size/mtime; a `node_modules` package via its `package.json`); the result is cached in `.ember/codegen/claims.json` across processes (checking Better Auth takes ~0.5 s). A failure (an `any` in the type, an unresolved import) is not cached: what fixes it might be a file the program did not read. `claims.d.ts` does not use helpers from the other generated files (`Id<"t">`, `FileId`...): brands come out structural.
  - An `ember.claims` claim with a built-in name (`email`) overrides Better Auth's in the JWT (the result is spread last): its type is the union of both.
  - Without `auth.config.ts` (or with `auth.from`, SSO): `Claims = Record<string, unknown>`, as before (any name, `unknown` values). Generic builders from `@freecorps/ember-server` default to `AnyClaims`.
- **Components:**
  - codegen emits the public API of every installed component into `_generated/components.d.ts`, from its manifest (same mechanism as `api.d.ts`), and component packages stop maintaining `Ref<…>` by hand (`email/src/client.ts`, `workflows/src/index.ts`);
  - `componentBuilders<typeof schema, Config>()` now also exports the component's `QueryCtx`/`MutationCtx`/`ActionCtx`, eliminating `type Ctx = { db: any … }`;
  - component errors are namespaced (`email.RateLimited`).

### 3.8 Typed middleware (DX8)

```ts
// ember/lib/builders.ts
export const authed = mutation.use((ctx) => {
  const user = ctx.auth.require();                       // may throw Unauthenticated (enters the contract)
  return { ctx: { user } };
});

export const orgMutation = authed.use({
  args: { orgId: v.id("orgs") },                         // args merged and validated before the handler
  errors: [errors.Forbidden],
  handler: (ctx, { orgId }) => {
    const member = membership(ctx, orgId);
    if (!member) throw errors.Forbidden({});
    return { ctx: { org: member.org }, onSuccess: (ctx) => flushAccumulators(ctx) };   // e.g. totals accumulated by the handler, written once before commit
  },
});

export const rename = orgMutation({ args: { name: v.string() }, handler: (ctx, { orgId, name }) => … });
// hover for api.orgs.rename: args { orgId, name }, errors Unauthenticated | Forbidden | ...
```

- Query and mutation middlewares are synchronous (D6); action middlewares may be `async`.
- `mutation.use(notMigrated<{ user: Doc<"users"> }>("authed"))` is what `ember migrate convex` writes for a builder it could not convert (#240, docs/design/txn-state.md §2): its functions register with their arguments and refuse every call with `InvalidFunction`; codegen and the deploy warn while one is left.
- `RegisteredFunction` stores the chain (composed `args`, unioned `errors`), so the manifest and codegen see the final contract.
- Sibling to middlewares: **per-table triggers** (`ember/triggers.ts`, PLAN §22 L2), the equivalent of `convex-helpers`'s `Triggers`. A middleware wraps a function; a trigger wraps every write to a table, regardless of origin (mutation, job, action, dashboard):

```ts
// ember/triggers.ts
import { defineTriggers } from "./_generated/server";
export default defineTriggers({
  messages: (ctx, change) => {               // change: { id, operation, oldDoc, newDoc }, typed as Doc<"messages">
    if (change.operation === "insert") ctx.db.patch(change.newDoc.roomId, { lastMessageAt: change.newDoc._creationTime });
  },
});
```

  Runs inside the mutation's transaction, is synchronous, and an unknown table does not compile. Details in `contracts.md` "Triggers".

### 3.9 Client APIs

- **React:**
  - `useQuery` (value or `undefined`, throws errors to the error boundary, as today);
  - `useQueryState` → `{ status: "loading" } | { status: "success"; data; optimistic; source? } | { status: "error"; error: EmberErrorOf<F> }`;
  - `useSuspenseQuery`;
  - `useMutation` returns a function with `.safe()` and `.withOptimisticUpdate()` (or `{ optimisticUpdate }` in options), and `useMutationState` gives `{ isPending, data, error, result }`;
  - 0.10: `useQuery(ref, args, { select })` (re-renders only when the selected value changes), `useConnectionState(select?)`, `useActionState(ref)` (with `reducer` for React 19's `useActionState`), `<EmberHydrate state>`, `preloadQuery`/`usePreloadedQuery` (`contracts.md` "React and React Query Hooks").
- **Typed optimistic updates:** `store.update(api.messages.list, { roomId }, (prev) => …)`, with `prev`/return typed as the query's return type. String overloads are removed.
- **Pagination:**
  - `usePaginatedQuery` accepts only refs whose args include `paginationOpts` and whose return type is `PaginationResult<T>`; the constraint comes with a readable type-error message;
  - `PaginationResult` moves to a single source of truth (`values` or `server`), fixing B11.
  - `watchPaginatedQuery<T>(client, ref, args, { initialNumItems, shard? })` (a standalone function, not a method: apps that don't paginate don't bundle it) (used by the hook, as well as React Native and non-React consumers): `{ subscribe, getSnapshot, loadMore }`, snapshot `PaginatedSnapshot<T>` (`results`, `status`, `isLoading`, `error?`). Fixed-boundary pages (`contracts.md` "Pagination").
- **Resuming from what the client already has:**
  - SSR/loaders: `client.fetchForHydration(ref, args, opts?)` → `HydratedQuery<Returns<F>>` (`fn`, `args`, `shard`, typed `value`, plus the shard's `version`, `epoch`, `ik`; serializable with `encodeJson`); in the browser `client.hydrate(...entries)`: the first subscription displays the value immediately and subscribes with `resume`. In React Query, `prefetchEmberQuery`/`emberQueryOneShot` and `EmberQueryClient` in SSR mode store the metadata in an adjacent entry (`emberHydrationKey(key)`, dehydrated together) and the browser `EmberQueryClient` hydrates the client before subscribing: nothing changes in the API;
  - lightweight cache without the offline engine: `new EmberClient({ snapshotCache: keyValueSnapshotCache(localStorage, { maxBytes?, maxAgeMs? }) })` (or `memorySnapshotCache()`), public `SnapshotCache` interface for other storage backends;
  - `LocalQueryResult` and `QueryUpdate` gained optional fields (`version`, `epoch`, `ik`; `ik`, `identity`): older adapters remain valid (without `resume`).
- **React Query:** `emberQuery` with typed `TError`; `emberMutation(ref, opts)` returns complete `mutationOptions` (`mutationFn`, `TVariables`, `TError`); 0.10: `emberAction(ref)` (same for actions) and `emberPaginatedQuery(ref, args, { numItems })` (`infiniteQueryOptions`).
- **Offline:** `_generated/offline.ts` (already planned in PLAN §10) generates the `queries` map and the optimistic-updates registry with typed keys.
- **Typed fetch and OpenAPI:**
  - `createEmberHttpClient<typeof api>({ url })`, for server-to-server, scripts, and SSR outside React;
  - `ember openapi`, for non-TS consumers (Shapes already carry everything).

### 3.10 Validators v2 (DX10)

- **Composition:** `v.object(f).pick("a")`, `.omit()`, `.partial()`, `.extend({…})`, `.fields`; `schema.doc("messages")`, `schema.input("messages")`; `v.record(keys, values)`.
- **Pagination:** `paginationOptsValidator`, `paginationResultValidator(item)`.
- **Union tables** (#245, [union-tables.md](union-tables.md)): `defineTable(v.union(v.object(A), v.object(B)))`, as on Convex. `Doc<"t">` is the union of the variants, narrowed by a discriminator, and printed by name in return types. A write must match one variant, so a document mixing two is refused, both at compile time and at run time. Indexes take any variant's fields, sparse or not.
- **Refinements in Shape** (serializable, so they reach the client, JSON Schema, and OpenAPI):
  - `v.string().min(1).max(200).email().url().regex(/…/)`;
  - `v.number().int().min(0)`;
  - `v.array(x).max(50)`;
  - `.describe("…")` (becomes JSDoc in the generated type);
  - `.default(value)` (splits input from output, §3.3).
  - Closure-based refinements are out: Shape must remain JSON.
- **`ValidationError` with `issues: Array<{ path: (string | number)[]; expected: string; message }>`,** which is exactly what a form needs to highlight the failing field.
- **Client-side pre-validation (optional):**
  - with the manifest in the bundle (`EmberClient({ manifest })`), invalid args fail before leaving the client, and when offline **before entering the queue** (today an invalid mutation sits in the queue until the network comes back);
  - tree-shaken per function: only the Shapes actually used.
- **Standard Schema:** `v.*` validators implement `~standard`, so they plug directly into TanStack Form, react-hook-form, and similar libraries. The reverse direction (accepting Zod/Valibot in `args`) belongs in a separate `ember-zod` package converting via JSON Schema, and only if there is demand; core stays dependency-free.

### 3.11 Typed HTTP routes (DX11)

```ts
http.route({
  method: "POST", path: "/mailboxes/:id/messages",
  params: { id: v.string() }, query: { dryRun: v.optional(v.boolean()) },
  body: v.object({ to: v.array(v.string()), subject: v.string() }),
  returns: v.object({ id: v.string() }),
  errors: [errors.MailboxNotFound],
  handler: async (ctx, { params, query, body }) => ({ id: … }),   // Response optional; object becomes JSON
});
```

- Raw `httpAction` continues to exist for webhooks.
- Declared routes enter the manifest and generate `_generated/http.d.ts` (typed fetch client) and OpenAPI.
- `email-lite/ember/http.ts` (`await r.json() as any` in tests) is the first to migrate.
- Public queries can be edge-cached for anonymous calls: `query({ cache: { maxAge: 60, swr: 300 }, … })`
  (integer seconds; `maxAge` 1 s to 1 year, `swr` optional) serves `GET /api/query/<fn>?args=<URL-encoded JSON>` with
  `Cache-Control: public, max-age=60, stale-while-revalidate=300` and stores in `caches.default` keyed by Worker version.
  Calls with a bearer token or session cookie are never cached. Use for public data (catalog, status page, feed):
  the value can lag writes by up to `maxAge + swr`. Without `cache`, GET remains 405. OpenAPI gains the `get` for these.
- Ephemeral jobs: `mutation/action({ retainMs: 0 })` deletes a scheduled run's `_jobs` row as soon as it finishes
  successfully (or is canceled), instead of keeping it for 7 days for `ctx.scheduler.get` — for frequent jobs whose history nobody reads.

### 3.12 Tooling (DX12)

- **`ember dev`:** type and contract diagnostics with code frames; a per-save summary ("3 functions changed contract: `messages.send` gained error `Forbidden`").
- **`@freecorps/eslint-plugin-ember`:**
  - `no-string-function-refs`;
  - `no-floating-mutation` (ignored mutation Promise);
  - `throw-declared-errors`;
  - `no-async-query-handler` (reinforces `SyncOnly`, with a better message);
  - `require-args-validators`;
  - ✅ `no-db-in-loop` (performance hint), `no-nondeterministic-in-sync` (`ctx.now` / `ctx.random()`), `no-collect-length`, `no-throw-raw-error` (the syntactic half of `throw-declared-errors` above: `throw new Error` in a public function), and `no-async-query-handler` covering `defineTriggers` and builders with `.use()`.
- **Project-generated AI guide:** `_generated/ai/guidelines.md`. Convex ships a static guide (the reference app has its own); Ember's can include this app's tables, indexes, shards, errors, and builders, and be much better.
- **Typed test harness:** promote `examples/_testing` to `@freecorps/ember-testing`, with:
  - `const t = emberTest({ schema, modules })`; with components, `emberTest({ schema, modules, app })` (`ember.config.ts`), composed just like in the Worker;
  - typed `await t.mutation(api.messages.send, args)`;
  - `t.withIdentity(...)`;
  - `await expect(t.mutation(...)).rejects.toBeEmberError(api.messages.send, "RoomNotFound")`.
  - ✅ `t.fetch` for HTTP routes and, for porting Convex test suites, `@freecorps/ember-testing/convex-test` (`convexTest(schema, import.meta.glob(...))`, `t.run` (one transaction across its awaits, with `ctx.storage.store`/`get`, #242), `withIdentity`, `finishInProgressScheduledFunctions`, `finishAllScheduledFunctions(vi.runAllTimers)`; clock = `Date.now()`, one `setTimeout` per job, so vitest fake timers drive the scheduler; `convexTest({ schema, modules })`, functions written in the call, `ctx.db.system` for the test's own code, #242; Better Auth's rows, `ctx.authCommands` and `ctx.authAdmin` by `register(t)` of `@freecorps/ember-auth/test`, #242). Differences noted in the package README: synchronous db, identity claims live inside `claims`, `t.registerComponent` and the `/test` entries of workpool, rate-limit, migrations and agent take Ember components, and the `ember.config` among the modules is the app (#242) (PLAN §22 L8).
  - ✅ in-memory `ctx.storage` in actions/HTTP (the shard's real `_files` table and a Map standing in for R2: ids, `sha256`, dedup, `FileInUse`, GC; `t.fetch` serves the URLs), `t.measure(fn)` / `t.lastStats()` (`rowsRead`, `rowsWritten`, `documentsRead` from engine `usage`), `t.close()` / `using` / `await using`.
- **Language service plugin (optional, later):** hover hints that only Ember can provide, such as "this query re-runs when `messages` changes in range `by_room[roomId]`" (the read set is known), "index used: `by_room`", and "estimated cost: 1 range scan".

### 3.13 Shared results and `authorize`

The shard stores each subscription's result per `(function, args)` and re-runs it after every commit that touches its read set. An execution that **did not read** `ctx.auth` yields the same value for every user, so the shard computes it once for everyone: 430 users watching a list mean one re-execution per commit, not 430. This happens automatically. Almost every real query starts by checking access, and reading identity makes the result per-user; `authorize` separates the two:

```ts
export const list = query({
  args: { roomId: v.id("rooms") },
  errors: [errors.NotMember],
  // Per user, with its own read set: re-runs only when this user's membership changes.
  authorize: (ctx, { roomId }) => {
    const me = ctx.auth.require();
    if (!isMember(ctx, roomId, me.subject)) ctx.fail.NotMember({ roomId });
  },
  // Once for all members: `ctx.auth` does not exist here (type error).
  handler: (ctx, { roomId }) => ctx.db.query("messages").withIndex("by_room", (q) => q.eq("roomId", roomId)).order("desc").take(50),
});
```

- Denying access means throwing in `authorize` (`ctx.fail.X`, `ctx.auth.require()`); those errors enter the contract just like handler errors (codegen infers from both).
- Middlewares run before the authorization check and before the handler (both phases get the same `ctx` the handler would), meaning twice on a full call: keep them side-effect-free; `onSuccess` runs only after the handler. A middleware that reads `ctx.auth` (`withUser`) makes the result per-user again: still correct, just not shared. Read identity in `authorize`.
- Security: the shared value reaches only those who passed the check and is revoked from anyone who stops passing (the socket receives the error). If the handler reads identity through another path (a middleware, untyped JS), the shard detects the read and falls back to per-user computation before sending anything.
- Nested calls (`ctx.runQuery`) and HTTP run `authorize` followed by the handler, like a regular query.
- **Per-user view over shared data** ("liked by me", read markers): the part everyone sees lives in a query without `ctx.auth`, and the per-user query calls it via `ctx.runQuery(api.feed.list, args)` and merges only the user's own data. On a commit, the shard runs the list once and serves the other nested calls from a per-version memo (`NestedQueryMemo`): each user gets their own copy of the value (safe to mutate), the list's read set merges into each caller's, and the nested query's `authorize` still runs per user. A nested call that reads identity is not reused. Measured: 300 users, list of 50 + one join per user, 58.5 → 28.9 ms CPU per commit (`docs/spikes/local-bench/RESULTS.md`). `ember dev` displays `a shared ctx.runQuery reused N×` on the commit line and recommends this pattern in the warning for queries that read `ctx.auth`; the AI guide (`_generated/ai/guidelines.md`) does too.

### 3.14 Due indexes: `.due()`

✅ (#247, [due-indexes.md](due-indexes.md); contract in contracts.md "Due indexes".) What a row waits for (an expiry, a lease, a stuck job, a tenant's next digest) is declared on the index that a sweep would have scanned:

```ts
// schema.ts
sessions: defineTable({ userId: v.id("users"), expiresAt: v.number() })
  .index("by_expiresAt", ["expiresAt"])
  .due("expiresAt", internal.sessions.expire),

// sessions.ts
export const expire = internalMutation({
  args: dueArgs("sessions"),
  handler: (ctx, { ids }) => {
    for (const id of ids) ctx.db.delete(id);
  },
});
```

- **Typed end to end.** `field` must be a numeric field of that index, `where` takes exactly the index fields before it, and `ids` are `Id<"sessions">[]`. A handler of another table, a public mutation or a string is an error in `tsc` or codegen.
- **The handler makes each row not due.** A row it leaves due is retried with backoff and then parked, so a mistake shows up in `ember dev`, `ember due ls` and the dashboard instead of looping.
- **I/O goes in a job, and the row is leased to it:** `return { leaseJob: ctx.scheduler.runAfter(0, internal.files.process, { id }) }`. [`examples/files-auth-jobs`](../../examples/files-auth-jobs) does this for stuck uploads.

**Use `now`, not `Date.now()`, for the next time.** On Cloudflare the clock does not move while a handler runs, so `Date.now()` equals `now`. A row moved to `Date.now()` is still due: it is charged, and it parks. A row that comes back every hour:

```ts
// schema.ts
reports: defineTable({ nextRunAt: v.number() })
  .index("by_nextRunAt", ["nextRunAt"])
  .due("nextRunAt", internal.reports.run),

// reports.ts
export const run = internalMutation({
  args: dueArgs("reports"),
  handler: (ctx, { ids, now }) => {
    // One hour after this delivery. With `Date.now()` alone the row would still be due.
    for (const id of ids) ctx.db.patch(id, { nextRunAt: now + 3_600_000 });
  },
});
```

In `emberTest` the two clocks differ (`now` is the test's, `Date.now()` the host's), so the wrong version can pass there; the harness warns once when a handler writes one. For a schedule, `nextCronMatch(parseCron("0 9 * * *"), now, "UTC")` gives the next time, and a row that is days late gets one delivery, not one per day missed.

---

## 4. Comparison

| Capability | Convex | Ember today | Ember proposed |
|---|---|---|---|
| Client typechecks the server | yes (slow; ~3.6 GB in the reference app) | no | no |
| Server ↔ `api` inference cycles | yes (annotate or ref by name) | no | no |
| Codegen converges on its own | n/a | **no (B3)** | yes, fixed point |
| Required args on the client | yes | **no (B1)** | yes |
| String ref accepted without warning | no | **yes (B2)** | only `unsafeRef` |
| Hover with names (`Doc<"t">`) | yes (via `typeof`) | no | yes + aliases + user types |
| Function JSDoc in hover | yes | no | yes + `@throws`/`@shard`/`@source` |
| Go to Definition to the handler | yes | no | yes (declaration map) |
| Typed errors per function | no | no | **yes, inferred and declarable** |
| "Did it commit?" on the error | no | no | `outcome: "rejected" \| "unknown"` |
| Typed middleware that adds errors | `convex-helpers` (no errors) | no | first-class |
| Typed shards and routing by args | n/a | no | yes |
| Typed `env` | no (`process.env`) | no | yes, validated at deploy |
| Components with generated types | yes | by hand | generated |
| Typed HTTP routes + OpenAPI | no | no | yes |
| Client pre-validation / before offline queue | no | no | yes (opt-in) |
| Standard Schema | no | no | yes |
| Project AI guide | static | no | generated from the project |

---

## 5. Phases

Each phase consists of small PRs (conventional commits) and type tests:
- **Type tests:** `*.test-d.ts` files with Vitest's `expectTypeOf`, run with `vitest --typecheck` in each package;
- **Codegen golden files:** `packages/cli/test/codegen/__golden__/` for `api.d.ts`, `types.d.ts`, and `errors.d.ts` of fixture projects;
- **Benchmark:** synthetic 200-module project, measuring cold and incremental runtime.

**Phase A — fixes (no new concepts).**
- B1: `OptionalRestArgs` in `client`, `react`, `react-query`, and `react-native`.
- B3: fixed point in codegen and removal of the `any` stub.
- B6: `v.any()` → `unknown`, `unknown` defaults.
- B10: `paginationOptsValidator`/`paginationResultValidator`, `pick/omit/partial/extend`.
- B11: single source of truth for `PaginationResult`.
- Internal `any` lint with allowlist.
- *Acceptance:* the cases in §1.2 become type tests that fail today and pass afterward; a clean clone + a single `ember codegen` produces the exact same `api.d.ts` as two runs.

**Phase B — contract v2 and typed errors.**
- `FunctionReference` v2 (brand, `_errors`, `_shard`), `defineErrors`, `AppError`, and wire `kind/outcome`.
- `isError`, `.safe()`, `useQueryState`/`useMutationState`, `TError` in React Query.
- Call-graph error inference, declared `errors:`, `_generated/errors.*`.
- String refs only via `unsafeRef`, plus the codemod.
- *Acceptance:* `examples/chat` uses `RoomNotFound`/`MessageTooLong` end to end, and hover shows the errors.

**Phase C — codegen v2 (hover and navigation).**
- Named types (`Doc<>`, user-exported types, aliases).
- JSDoc + generated tags, declaration map, incremental program, `--check`/`--strict`/`ember types`, diagnostics in `ember dev`.
- "Type oracle" interface (TS 5.9 today, tsgo later).
- *Acceptance:* hover for `api.messages.list` fits in 3 lines; F12 opens the handler; 200-module benchmark < 150 ms incremental.

**Phase D — context and composition.**
- Typed shards + routing by args (with runtime and manifest).
- Typed `env`, `Identity<Claims>`, `ctx.auth.require()`.
- `.use()` (middleware) with args, errors, and `onSuccess`.
- Components with generated types and exported ctx (migrate `email`, `workflows`, `push`, `rate-limit` and eliminate their `any`s).
- *Acceptance:* `packages/email` has no `any` outside the allowlist; an example with two shard kinds routes without explicit `shard:`.

**Phase E — edges.**
- Refinements and `.default()` on validators, `issues` on `ValidationError`, client pre-validation, Standard Schema.
- Typed HTTP routes + fetch client + `ember openapi`.
- ESLint plugin, generated AI guide, and `@freecorps/ember-testing`.
- Language service plugin (optional).

**Suggested order:** A → B → C can move in quick succession (A is cheap and unblocks the rest). D and E can interleave according to the needs of the email app and an eventual port of the reference app.

---

## 6. Compatibility

- We are in 0.7.x: breaking changes land in minor releases, with CHANGELOG notes and a codemod (`ember migrate dx`) for:
  - string refs → `api.x.y`;
  - `v.any()` → `v.unsafeAny()` (when the user wants to keep the old behavior);
  - `client.mutation(ref, args, opts)` (signature unchanged when `args` exists);
  - string-keyed `optimisticUpdates`/`queries` → typed pairs.
- `manifest.json` gains `formatVersion: 2` (shard, errors, HTTP routes, refinements). The runtime reads versions 1 and 2 for one release.
- The generated `api.d.ts` remains structurally compatible with the old `FunctionReference` during the transition: new fields have defaults.

---

## 7. Open Decisions (for the project author)

1. **Errors: inferred by default or required declaration?** Proposal: infer by default; `--strict` requires declaration on public functions.
2. **Error syntax:** `throw errors.X(data)` (works in helpers) and/or `ctx.fail.X(data)` (type-checked)? Proposal: both, with `throw` as the primary form.
3. **Where errors live:** `ember/errors.ts` by convention (a global registry, like the reference app's) or `defineErrors` in any module? Proposal: any module, with codegen checking code uniqueness.
4. **Function shard:** `shard: { room: "roomId" }` (declarative, goes into the manifest) or `shardKey: (args) => …` (closure, which the client cannot run without importing the server)? Proposal: declarative.
5. **Keep `useQuery` identical to Convex** (value or `undefined`, throws to boundary) and add `useQueryState`, or change the default? Proposal: keep (easy migration from Convex) and add.
6. **Client pre-validation:** opt-in (manifest in the bundle) or default? Proposal: opt-in, defaulted on only for the offline queue.
7. **Zod/Valibot in `args`:** is the `ember-zod` package worth building now? Proposal: no; Standard Schema output first.
