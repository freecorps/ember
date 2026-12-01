# Files, Auth, and Jobs

Authentication with Better Auth, file uploads to R2 with presigned URLs, and a scheduled job (plus a cron) that processes each upload and updates the document in real time. This is the "auth, upload, and scheduled job example" from Phase 2 of [PLAN](../../docs/PLAN.md).

## What it shows

| Feature | Where |
|---|---|
| Better Auth in the `Auth` Durable Object (email + password); `ember` wires up the database, secret, and `bearer()` + `jwt()` plugins | [`ember/auth.config.ts`](ember/auth.config.ts) |
| `ctx.auth.getUserIdentity()` in functions: the Worker verifies the short-lived JWT (5 min) before running the function | [`ember/users.ts`](ember/users.ts), [`ember/files.ts`](ember/files.ts) |
| Two-step upload: `generateUploadUrl` checks authorization and returns a presigned R2 URL; bytes upload straight to R2; `save` records the document | `files.generateUploadUrl`, `files.save`, `client.files.upload` in [`web/src/App.tsx`](web/src/App.tsx) |
| `v.file()`: reference-counted file reference (the object is garbage-collected after the last referencing document is deleted) | [`ember/schema.ts`](ember/schema.ts) |
| Scheduled job: `ctx.scheduler.runAfter(0, internal.files.process, ...)`, an action that reads the file from R2, computes metadata, and saves the result via a mutation | `files.process`, `files.finish` |
| Reactivity: the row transitions from `processing` to `ready` (or `failed`) automatically in the UI | `files.list` |
| Cron: `retry-stuck-uploads` runs every 5 min to reschedule jobs stuck in `processing` (lost job, mid-deploy restart) | [`ember/crons.ts`](ember/crons.ts), `files.sweep` |
| Organizations (`organization` plugin with teams): `ember.replicate` replicates orgs, members, invites, teams, and each member's user row to shard `org:<id>` as read-only `auth:*` tables so role checks are local reads | [`ember/auth.config.ts`](ember/auth.config.ts), [`ember/orgs.ts`](ember/orgs.ts), [`test/orgs.test.ts`](test/orgs.test.ts) |

The job inspects text files (lines, words, preview) and PNGs (width and height); a corrupted PNG ends in `failed` with the error message. Each user can only view and delete their own uploads.

## Run

```sh
bun install                       # from the repository root
cd examples/files-auth-jobs

bun run dev                       # terminal 1: backend (ember dev) on http://localhost:8787
bun run web                       # terminal 2: web app on http://localhost:5173
```

Create an account, upload a `.txt` or `.png` file, and watch the badge transition from `processing` to `ready`.

- **R2.** Under `ember dev`, the bucket is local (Miniflare) and upload/download URLs are signed by the Worker itself (proxy mode). In a deployment with `resources.files` and R2 S3 credentials (`EMBER_R2_ACCESS_KEY_ID` and `EMBER_R2_SECRET_ACCESS_KEY`, or the token created by `ember deploy`), URLs switch to SigV4 presigned URLs so bytes never pass through the Worker. App code is identical in both modes.
- **Origin.** Better Auth rejects unknown origins. `http://localhost:5173` is listed in `trustedOrigins` (`ember/auth.config.ts`); replace it with your production origin. The Worker does not send CORS headers on `/api`, so the page talks to it on the same origin (via Vite's proxy here).
- **Session.** [`web/src/auth.ts`](web/src/auth.ts) stores the session token in `localStorage` and exchanges it for a short-lived JWT at `GET /api/auth/token`, which `EmberClient` sends. Signing in and out re-authenticates the live connection (`client.setAuth`), and all queries re-run under the new identity.

## Tests

```sh
bun run test      # ember codegen + tsc (backend and web) + vitest in workerd
```

[`test/uploads.test.ts`](test/uploads.test.ts) runs everything in workerd against the real `Auth` Durable Object:

- without signing in, functions see no identity and uploads are rejected; after sign-up the JWT identifies the user, and sign-out clears it;
- upload → document starts in `processing` → job (via shard alarm) completes it → live query shows metadata (text, PNG, invalid PNG → `failed`); download URL works; one user cannot see or delete another's uploads;
- oversized files, missing uploads, and unauthenticated callers are rejected;
- cron: a `System` Durable Object tick dispatches `retry-stuck-uploads` and processes a stuck upload.

The test uses the same `web/src/auth.ts` as the page. The test worker ([`test/worker.ts`](test/worker.ts)) exposes a controllable clock, and [`test/testing.ts`](test/testing.ts) provides a test-only mutation to create a "stuck" upload.

## Layout

```
ember/            backend: schema.ts, auth.config.ts, files.ts, users.ts, crons.ts, _metadata.ts (+ _generated)
web/              frontend (Vite + React): src/App.tsx, src/auth.ts, src/ember.ts
test/             test worker (with the Auth DO) and tests
ember.json        resources.files: true provisions the R2 bucket (and event queue) on deploy
```
