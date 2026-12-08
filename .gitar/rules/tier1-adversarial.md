---
title: "Tier-1 Adversarial Review"
description: "Run Ember's adversarial correctness, concurrency, security, and compatibility checklist on Tier-1 changes"
type: check
when: "PRs modifying runtime/storage/protocol/auth/e2ee/migration source code under packages/runtime/src/, packages/server/src/, packages/values/src/, packages/auth/src/, packages/e2ee/src/, packages/push/src/sender*, packages/*/src/e2ee*, or packages/cli/src/{deploy/,secure-url.ts,restore*,migrations.ts,e2ee*}"
actions: "Load and run the ember-adversarial-review skill; report concrete defects with file:line and trigger sequences, or pass cleanly if none are found"
---

# Tier-1 Adversarial Review

When a PR changes executable code in any High-risk path defined in `.gitar/config/risk.md` (`packages/runtime/src/`, `packages/server/src/`, `packages/values/src/`, `packages/auth/src/`, `packages/e2ee/src/`, `packages/push/src/sender*`, `packages/*/src/e2ee*`, or `packages/cli/src/{deploy/,secure-url.ts,restore*,migrations.ts,e2ee*}`):

1. Load and follow the `ember-adversarial-review` skill without running shell commands or modifying files.
2. Skip comment-only or formatting-only diffs that do not alter behavior.
3. Fail this check and post concrete review findings only for real defects (data loss/corruption, crash/retry bugs, concurrency/stale-state races, security/auth/E2EE holes, broken backward compatibility, or violated PLAN invariants). Do not fail for style nits.
