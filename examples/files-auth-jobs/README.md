# Files, Auth, and Jobs

Authentication with Better Auth, file uploads to R2 with presigned URLs, and a scheduled job that processes each upload and updates the document in real time. A due index takes up the uploads whose job was lost, and a cron counts the uploads once a day. This is the "auth, upload, and scheduled job example" from Phase 2 of [PLAN](../../docs/PLAN.md).

## What it shows

| Feature | Where |
|---|---|
| Better Auth in the `Auth` Durable Object (email + password); `ember` wires up the database, secret, and `bearer()` + `jwt()` plugins | [`ember/auth.config.ts`](ember/auth.config.ts) |
| `ctx.auth.getUserIdentity()` in functions: the Worker verifies the short-lived JWT (5 min) before running the function | [`ember/users.ts`](ember/users.ts), [`ember/files.ts`](ember/files.ts) |
| Two-step upload: `generateUploadUrl` checks authorization and returns a presigned R2 URL; bytes upload straight to R2; `save` records the document | `files.generateUploadUrl`, `files.save`, `client.files.upload` in [`web/src/App.tsx`](web/src/App.tsx) |
| `v.file()`: reference-counted file reference (the object is garbage-collected after the last referencing document is deleted) | [`ember/schema.ts`](ember/schema.ts) |
| Scheduled job: `ctx.scheduler.runAfter(0, internal.files.process, ...)`, an action that reads the file from R2, computes metadata, and saves the result via a mutation | `files.process`, `files.finish` |
| Reactivity: the row transitions from `processing` to `ready` (or `failed`) automatically in the UI | `files.list` |
| Due index: an upload still `processing` 5 minutes after it was created wakes its own shard, which starts a new job and leases the row to it. Nothing runs while no upload is stuck | `uploads.by_status` in [`ember/schema.ts`](ember/schema.ts), `files.retry` |
| Cron: `count-uploads` writes one row of totals per day. It belongs to no row, so it stays a cron | [`ember/crons.ts`](ember/crons.ts), `files.countUploads` |
| Organizations (`organization` plugin with teams): `ember.replicate` replicates orgs, members, invites, teams, and each member's user row to shard `org:<id>` as read-only `auth:*` tables so role checks are local reads | [`ember/auth.config.ts`](ember/auth.config.ts), [`ember/orgs.ts`](ember/orgs.ts), [`test/orgs.test.ts`](test/orgs.test.ts) |
| Invitation links: `ctx.tokens` mints a token in the organization's shard; two HTTP routes find that shard again from the token alone, and one mutation there uses the link up and adds the member | [`ember/invites.ts`](ember/invites.ts), [`ember/http.ts`](ember/http.ts), [`test/orgs.test.ts`](test/orgs.test.ts) |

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

## Invitation links

An owner or an admin calls `invites.create({ org })` and shares `https://<your app>/#invite=<token>`. The web app here has no page for organizations, so this is the server side, with its tests:

1. The page reads the token from the fragment and sends `POST /invites/look`, which answers the organization's name. Nothing is used up.
2. A button sends `POST /invites/accept` with the user's JWT. The first person to do it joins; the link is gone for everybody else.

- **Fragment and `POST`, not a query string.** Workers Logs keeps request URLs, browsers send them on in `Referer`, and mail scanners open them. If you must take the token in the URL, never let the `GET` use it up, and answer it with `Referrer-Policy: no-referrer`.
- **The row decides, not the token.** The token only leads to the shard. The table keeps its hash, so reading the table opens no link, and deleting the row ends one.
- **A link ends with its maker's role**, and with the organization. Otherwise an admin who was removed could come back with a link made earlier. Removing somebody does not end other links they may have seen: end those with `invites.revoke`.
- **The key.** `ember deploy` generates it, and `ember dev` has its own. `ember keys rotate --tokens` changes it without ending the links already sent.
- **After `ember restore`** to a point before a link was used, that link works again until it expires.

## Stuck uploads

`files.save` schedules `files.process`. If that job is lost, or gives up while R2 is down, the upload stays `processing`:

1. 5 minutes after its creation the shard's alarm calls `files.retry` with the upload's id.
2. `files.retry` schedules `files.process` and returns `{ leaseJob }`: the row is not delivered again until that job ends.
3. The job finishes the upload (`ready` or `failed`), or gives up and the row comes back. The shard tries again later, each time after a longer wait, and parks the row after the last attempt.

Parked uploads wait for someone to look. `failed` is not parked: that is the answer for a bad file.

```sh
bunx ember due ls --shard global:main                                    # next time, due, leased and parked rows
bunx ember due parked --shard global:main --index uploads.by_status      # with their last error
bunx ember due retry --shard global:main --index uploads.by_status --all # deliver them again
```

Add `--env <name>` for a deployed environment. The dashboard has the same on its Schedules page.

## Tests

```sh
bun run test      # ember codegen + tsc (backend and web) + vitest in workerd
```

[`test/uploads.test.ts`](test/uploads.test.ts) runs everything in workerd against the real `Auth` Durable Object:

- without signing in, functions see no identity and uploads are rejected; after sign-up the JWT identifies the user, and sign-out clears it;
- upload → document starts in `processing` → job (via shard alarm) completes it → live query shows metadata (text, PNG, invalid PNG → `failed`); download URL works; one user cannot see or delete another's uploads;
- oversized files, missing uploads, and unauthenticated callers are rejected;
- due index: a stuck upload is processed again, once, and several stuck at once get a job and a lease each; one that finished in time is not touched; the row is not delivered again while its job runs, nor when the shard dies in the middle of it; a job that gives up gives the row back, the last attempt parks it, and `due/retry` brings it back;
- cron: a `System` Durable Object tick at midnight UTC dispatches `count-uploads`.

The test uses the same `web/src/auth.ts` as the page. The test worker ([`test/worker.ts`](test/worker.ts)) exposes a controllable clock, and [`test/testing.ts`](test/testing.ts) provides a test-only mutation to create a "stuck" upload.

## Layout

```
ember/            backend: schema.ts, auth.config.ts, files.ts, users.ts, crons.ts, _metadata.ts (+ _generated)
web/              frontend (Vite + React): src/App.tsx, src/auth.ts, src/ember.ts
test/             test worker (with the Auth DO) and tests
ember.json        resources.files: true provisions the R2 bucket (and event queue) on deploy
```
