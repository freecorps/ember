import { createFunctionHandle, getFunctionName, type FunctionReference, type Visibility } from "@freecorps/ember-server";

/**
 * A handle to `ref` as the caller of `ctx` names it. In a component that is its own function (or its child's), so the
 * handle has the component's install path; without it, it would name the app's function of that name.
 */
export function handleOf(ctx: object, ref: FunctionReference<"action" | "mutation" | "query", Visibility>): string {
  const own = (ctx as { component?: { name: string } }).component?.name;
  const name = getFunctionName(ref);
  if (!own || name.startsWith("&")) return createFunctionHandle(ref);
  return createFunctionHandle(`&${own.split("/").map((p) => `@${p}/`).join("")}${name}`);
}
