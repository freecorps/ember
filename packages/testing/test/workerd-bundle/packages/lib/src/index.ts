import { ran } from "./log.ts";
import "./first.ts";
import "./second.ts";

ran.push("index");
export { Counter } from "./counter.ts";
export { bump, count } from "./state.ts";
export const later = () => import("./later.ts");
/** A module that the test imports too. */
export const stateLater = () => import("./state.ts");
