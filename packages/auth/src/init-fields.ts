/**
 * #507: a plugin's `init` that hides a field (`returned: false`) of a row Ember sends to the app's shards. What the
 * profile sync and the organization replicas carry follows the config, read before any `init` runs (the replicas' at
 * codegen, where none does), so the Auth object compares the two once Better Auth's context is there and refuses to serve.
 */
import type { BetterAuthOptions } from "better-auth";
import { getAuthTables } from "better-auth/db";
import { REPLICATED_MODELS } from "./ddl.ts";
import { hiddenFieldsOf, hiddenUserFieldsOf } from "./hidden.ts";

export const AUTH_FIELD_HIDDEN = "AuthFieldHidden";

/**
 * The fields the config lets Ember send to the app, as `model.field`: null when no row leaves the Auth object or no plugin
 * has an `init`. To be read before the first `init` of the isolate: one that writes in place writes the app's own config.
 */
export function shownFields(config: BetterAuthOptions, sync: boolean): readonly string[] | null {
  const replicate = (config as { ember?: { replicate?: { organization?: unknown; subscription?: unknown } } }).ember?.replicate;
  const models = sentModels({ sync, replicate });
  if (!models.length || !config.plugins?.some((p) => typeof p.init === "function")) return null;
  return visibleFields(config, models, hiddenUserFieldsOf(config));
}

/** Models whose rows leave the Auth object: `user` with the profile sync, the organization tier's with its replicas. */
function sentModels(o: { sync: boolean; replicate?: { organization?: unknown; subscription?: unknown } | undefined }): readonly string[] {
  if (o.replicate?.organization) return REPLICATED_MODELS.filter((m) => m !== "subscription" || !!o.replicate!.subscription);
  return o.sync ? ["user"] : [];
}

/** The fields of `models` that `options` lets out, as `model.field`. */
function visibleFields(options: BetterAuthOptions, models: readonly string[], hiddenUser: readonly string[]): string[] {
  const tables = getAuthTables(options);
  return models.flatMap((m) => {
    const fields = tables[m]?.fields ?? {};
    const hidden = hiddenFieldsOf(m, fields, hiddenUser);
    return Object.keys(fields).flatMap((f) => (hidden.has(f) ? [] : [`${m}.${f}`]));
  });
}

/** The error of every call when `resolved`, the options after each `init`, hides some of `visible`; null when it hides none. */
export function hiddenByInit(visible: readonly string[], resolved: BetterAuthOptions): Error | null {
  const tables = getAuthTables(resolved);
  const gone = visible.filter((v) => {
    const [model, field] = v.split(".") as [string, string];
    return hiddenFieldsOf(model, tables[model]?.fields ?? {}).has(field);
  });
  if (!gone.length) return null;
  const e = new Error(
    `${AUTH_FIELD_HIDDEN}: a plugin's init hides ${gone.join(", ")} (returned: false), which the auth config lets Ember copy to the app's shards. ` +
      "The Auth Durable Object serves nothing and sends nothing until auth.config.ts hides it too: returned: false on the field there or, for a field of user, its name in ember.hiddenUserFields",
  );
  e.name = AUTH_FIELD_HIDDEN;
  return e;
}
