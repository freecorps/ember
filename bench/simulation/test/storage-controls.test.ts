import { routingControls } from "./routing-controls.ts";

routingControls([
  ["issuer-skip-pin", 0], ["issuer-repeat-preparation", 16],
  ["issuer-first-send", 0], ["issuer-old-writers", 0], ["issuer-other-kind", 0],
  ["wrong-first-owner", 0], ["late-stage-reply", 0],
  ["reopen-root", 0], ["ordinary-report", 0], ["ordinary-batch", 0], ["ordinary-marker", 0],
  ["other-claim-root", 0], ["early-claim-check", 0], ["skip-claim-group", 0],
  ["inventory-missing", 0], ["inventory-rival", 0], ["inventory-copy", 0],
  ["unheld-claim", 0], ["skip-reservation-write", 0], ["skip-catalog-debt", 0],
  ["infer-registration", 0], ["malformed-registration", 0], ["ordinary-half", 0],
  ["skip-bucket-history", 0], ["partial-permit", 0], ["early-permit", 0], ["repin", 0], ["ignore-legacy", 0], ["stale-bucket", 0], ["missing-reservation", 0],
  ["serve-stage", 0], ["reuse-owner", 0],
  ["skip-claim", 0], ["wrong-copy", 0],
  ["early-split", 0], ["early-merge", 0],
  ["range-sparse-sliver", 0], ["range-sparse-side", 0], ["range-sparse-tie", 2],
  ["caught-sql", 0], ["deferred-sql", 48], ["replay-sql", 96],
  ["range-group-replay", 0], ["range-group-bounds", 0],
  ["range-group-query", 0], ["range-group-write", 0], ["range-group-forward", 0],
  ["range-child-miss", 0], ["range-child-caught", 0], ["range-child-proof", 0], ["range-child-remote", 0],
  ["nonlocal-point", 0], ["leave-descendant", 0], ["lost-delete", 0],
  ["root-narrow-token", 112],
  ["stored-token", 0], ["hint-miss", 0], ["argument-order", 0], ["child-token", 0], ["root-outside", 1], ["skip-owner", 0], ["change-retry", 0],
]);
