// The form of a storage id, apart from files.ts: a client that only tells ids apart (`@freecorps/ember-e2ee/client`) does not carry
// the file store with it.

import { isConvexId } from "./foreignIds.ts";

/** @internal */
export const STORAGE_ID_RE = /^_storage_[0-9A-HJKMNP-TV-Z]{26}$/;
/** An Ember storage id, or a Convex one an import kept (its `_files` row has the original id). */
export const isStorageId = (x: unknown): x is string => typeof x === "string" && (STORAGE_ID_RE.test(x) || isConvexId(x));
