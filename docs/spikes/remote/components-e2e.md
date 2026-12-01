# Components E2E in Cloudflare Production (PLAN §12)

Run on 2026-11-04 (~23:40 UTC), on the FreeCorps account (`<ACCOUNT_ID>`). Only the Worker `ember-spike-comp-test` was created;
it was deleted at the end (see Cleanup).

- **Driver:** `docs/spikes/remote/scripts/components-e2e.ts` (phases `deploy`, `run`, `destroy`, `inventory`), calling the
  CLI programmatic API (`deploy`, `destroy`) and `fetch` against the URLs. Run with
  `bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/components-e2e.ts <phase>` (from source, no build).
- **Secrets:** Cloudflare token via CLI lookup (wrangler OAuth), in memory only; random admin token per
  process, in memory. Outputs redacted (`<ACCOUNT_ID>`, `<subdomain>`, local paths).
- **No extra resources:** account registry disabled (`registry: false`, no D1), metrics disabled (no
  dataset), no actions queue (action jobs run on the shard alarm).
- **App** (project `spike-comp`, env `test`, created in `packages/runtime/.tmp`, deleted at the end):
  ```ts
  // ember/ember.config.ts
  export default defineApp()
    .use(rateLimit, { config: { binding: { name: "EMBER_SPIKE_RL", limit: 5, period: 60 } } })
    .use(workflows)
    .use(hits, { name: "web", config: { label: "spike" } });   // local component: table + POST /in/* route (mounted at /web/in/*)
  // ember/http.ts: GET /hello
  // ember/fns.ts: post (RateLimiter, token bucket 2/min), tokens, hits, edge (edgeLimit), workflow flow
  //   (action → mutation → sleep 3 s → waitForEvent → mutation), start/status/journal/event/logs
  ```

## 1. Deploy

```
deploy ember-spike-comp-test: create (new DO classes: Shard, System)
  bundle 370.2 KiB sha256 34dc70153ceb
  uploaded ember-spike-comp-test (created Shard, System)
  cron triggers: none

ember-spike-comp-test → https://ember-spike-comp-test.<subdomain>.workers.dev
waiting for shards to migrate (schema 1ab77a606b1d)...
  shards ready: global:main
deploy took 11261 ms
ratelimit bindings on the Worker: [{"name":"EMBER_SPIKE_RL","namespace_id":"2065655931","simple":{"limit":5,"period":60},"type":"ratelimit"}]
```

- The composite schema (tables `posts`, `log`, `rateLimit$rateLimits`, `workflows$workflows`, `workflows$steps`,
  `workflows$events`, `web$hits`) migrated on first access to the shard, just like any schema.
- The `ratelimit` binding requested by the component (`bindings` → `componentBindings` on deploy) was accepted in the Script PUT
  alongside `exports`, the DOs, and the `EMBER_ADMIN_TOKEN` secret (`keep_bindings`); `namespace_id` is derived from
  `ember-spike-comp-test/EMBER_SPIKE_RL`.

## 2. Checks (`run` phase, shard `global:e2e-<ts>`)

```
posts (capacity 2): [{"value":{"ok":true},"ms":724},{"value":{"ok":true},"ms":206},{"value":{"ok":false,"retryAfter":29559},"ms":188}]
PASS rateLimit: 2 allowed then refused with retryAfter
PASS rateLimit: a failing caller gives the token back (same transaction) {"error":{"code":"Error","message":"post failed after taking a token"},"tokens":{"value":2,"capacity":2,…}}
PASS clients cannot call @rateLimit/lib:limit {"code":"FunctionNotFound",…}
PASS clients cannot call @web/lib:get {"code":"FunctionNotFound",…}
PASS clients cannot call @web/lib:secret {"code":"FunctionNotFound",…}
PASS clients cannot call @workflows/lib:drive {"code":"FunctionNotFound",…}
PASS http: app route
PASS http: component route in the component's scope {"n":1,"label":"spike","shard":"global:main","ms":446}
PASS http: app reads the component through components.web
PASS http: wrong method is 405
  workflow +415 ms running:3:sleep
  workflow +3331 ms running:4:event
PASS workflow: reached waitForEvent after action, mutation and sleep steps
  workflow completed 380 ms after the event (3711 ms total)
  journal: [{"index":0,"kind":"action","name":"fns:lookup","status":"done","attempts":1,"ms":0},
            {"index":1,"kind":"mutation","name":"fns:record","status":"done","attempts":1,"ms":0},
            {"index":2,"kind":"sleep","name":"sleep","status":"done","attempts":0,"ms":3000},
            {"index":3,"kind":"event","name":"event:go","status":"done","attempts":0,"ms":279},
            {"index":4,"kind":"mutation","name":"fns:record","status":"done","attempts":1,"ms":0}]
PASS workflow: completed with the result {"status":"completed","stepCount":5,"result":42,…}
PASS workflow: mutation steps ran exactly once
PASS workflow: the sleep lasted >= 3 s (alarm)
edgeLimit results: [true,true,true,true,true,true,false,false,false,false,false,false]
PASS edgeLimit: the binding works and eventually refuses {"allowed":6}
```

What this shows:
- **Transactional `rateLimit` in production:** a mutation that fails after taking a token returns the token (both
  consumption and the app write happen in the same `transactionSync`); the third post is refused with `retryAfter` ≈ 30 s
  (2/min token bucket).
- **Isolation:** component functions (public or internal, including the internal `workflows` drive loop) are not
  reachable by clients (`FunctionNotFound`, without revealing they exist).
- **HTTP:** app route and component route mounted at `/web` (running in the component's scope, with
  `ctx.component.config`), app reading the component's table via `components.web.lib.get`, 405 on wrong method.
- **`workflows`:** start → action (ran on the shard alarm, no queue) → mutation → 3 s sleep (alarm) → event →
  mutation → `completed` in 3.7 s total; the event unblocked the workflow in 380 ms (mutation + job + drive action +
  mutation). Workflow mutations ran once each. `ms: 0` on the action/mutation steps is the
  DO clock, which does not advance during synchronous work (PLAN §14), not actual duration.
- **Cloudflare Rate Limiting binding:** 5/60 s limit, 12 calls with the same key from the same machine:
  6 allowed, then refused. One more than the limit, as documented (local counter, synced in the
  background; approximate and per location). That is why `rateLimit` uses the shard table for exact quotas and the binding
  only as a cheap cutoff in actions/HTTP.

## 3. Cleanup

```
  deleted worker ember-spike-comp-test
destroy: {"deleted":["worker ember-spike-comp-test"],"warnings":[]}
inventory ember-spike-comp*: workers [] queues [] d1 [] | local project exists: false
GET ember-spike-comp-test/settings → HTTP 404
```

The pre-deploy inventory was also empty. The Rate Limiting binding does not create an account resource (the namespace is
just a number in the binding), and no D1, queue, bucket, or dataset was created.
