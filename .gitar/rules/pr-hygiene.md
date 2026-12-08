---
title: "PR Hygiene and Gates"
description: "Verify English-only repo rule, acceptance evidence in PR body, and no weakened tests or allowlists"
type: check
when: "All pull requests"
actions: "Fail if non-English prose is added outside allowed files, acceptance evidence is missing for code changes, or tests/allowlists/ratchets are weakened"
---

# PR Hygiene and Gates

Validate these baseline repository rules on every PR:

1. **English only:** all changed code, comments, JSDoc, error messages, docs, and the PR title/body must be in English. Allowed exceptions: `README.pt-BR.md` and explicit non-English test fixtures (with English surrounding prose).
2. **No weakened gates:** fail if the diff skips tests (`it.skip`, `describe.skip`, `test.skip`), weakens existing assertions, bumps `scripts/any-allowlist.json` upward, or adds entries to `packages/runtime/test/singleton-allowlist.ts` without citing an open tracking issue.
3. **Acceptance evidence:** for PRs that change executable code, confirm the PR description states what was tested (test names/commands, and before/after numbers when claiming performance or size changes). Documentation-only and config-only PRs do not need benchmark numbers.
