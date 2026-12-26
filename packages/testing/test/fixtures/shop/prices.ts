import { internalQueryGeneric as internalQuery, moduleEnv, v } from "@freecorps/ember-server";

/** As `_generated/server.js` has it for `defineApp({ env: { REGION_URL: v.string(), SEATS: v.optional(v.string()) } })`. */
export const env = moduleEnv({ env: { REGION_URL: { shape: v.string().shape, optional: false } } }) as { REGION_URL: string };
/** Read as the module loads. */
export const REGION = env.REGION_URL;
export const quote = (kg: number): number => kg * 2;
export const list = internalQuery({ handler: () => [quote(1)] });
