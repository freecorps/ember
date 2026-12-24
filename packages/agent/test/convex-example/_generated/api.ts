import { anyApi, componentsOf, type ApiFromModules, type FilterApi } from "@freecorps/ember-server";
import app from "../ember.config.ts";

import type * as threads from "../threads.ts";

export const api = anyApi as unknown as FilterApi<ApiFromModules<{ threads: typeof threads }>, "public">;
export const components = componentsOf(app);
