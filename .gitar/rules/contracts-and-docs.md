---
title: "Contracts and Docs Sync"
description: "Verify docs/design/contracts.md, docs/PLAN.md, and AGENTS.md stay in sync with protocol, admin API, or package layout changes"
type: check
when: "PRs changing wire protocol, admin endpoints, ADMIN_API_LEVEL, public package exports, CLI commands, or PLAN invariants"
actions: "Check that corresponding contract/doc sections are updated consistently and flag stale versions or missing entries"
---

# Contracts and Docs Sync

Check whether the PR changes any externally visible contract or repository layout:

- **Admin API:** if `packages/runtime/src/admin-api.ts`, `ADMIN_FEATURES`, `ADMIN_API_LEVEL`, or `apps/dashboard/src/worker.ts` (`ROUTES`) changes, confirm `docs/design/contracts.md` is updated and every referenced `ADMIN_API_LEVEL` matches consistently.
- **Wire protocol, auth, replication, E2EE, or CLI surface:** if externally visible behavior or endpoints change, confirm the matching section in `docs/design/contracts.md` (and `docs/PLAN.md` if an invariant D1–D16 changed) is updated.
- **New packages, entry points, or major modules:** confirm `AGENTS.md` layout and `packages/*/package.json` dual exports (`dist/` + `@freecorps/ember-source`) are updated.

## Exceptions

Pass this check without comment for internal refactors, pure bug fixes that restore already-documented behavior, test-only PRs, and design-note-only PRs.
