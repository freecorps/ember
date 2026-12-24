import { anyApi, componentsOf, type ApiFromModules, type FilterApi } from "@freecorps/ember-server";
import app from "../ember.config.ts";

import type * as approval from "../chat/approval.ts";
import type * as basic from "../chat/basic.ts";
import type * as streamAbort from "../chat/streamAbort.ts";
import type * as streaming from "../chat/streaming.ts";
import type * as withoutAgent from "../chat/withoutAgent.ts";
import type * as objects from "../objects/generateObject.ts";
import type * as threads from "../threads.ts";
import type * as usageHandler from "../usage_tracking/usageHandler.ts";

type Api = ApiFromModules<{ "chat/approval": typeof approval; "chat/basic": typeof basic; "chat/streamAbort": typeof streamAbort; "chat/streaming": typeof streaming; "chat/withoutAgent": typeof withoutAgent; "objects/generateObject": typeof objects; threads: typeof threads; "usage_tracking/usageHandler": typeof usageHandler }>;
export const api = anyApi as unknown as FilterApi<Api, "public">;
export const internal = anyApi as unknown as FilterApi<Api, "internal">;
export const components = componentsOf(app);
