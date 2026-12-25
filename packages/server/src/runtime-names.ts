import { EmberError } from "./errors.ts";

/** Whether `name` (absolute) is one of the runtime's own functions (`_ember:replicaApply`, ...): only the runtime calls them. */
export const isRuntimeFunction = (name: string): boolean => name.startsWith("_ember:");

/** What app and component code is refused with when it names one. */
export const runtimeFunctionError = (name: string): EmberError<"Forbidden"> => new EmberError("Forbidden", `${name} is one of Ember's own functions: app and component code cannot call it`);
