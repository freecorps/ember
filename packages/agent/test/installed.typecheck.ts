// The class takes `components.agent` as an app has it: the type that codegen writes, from the component's own functions and not from
// the interface that the class declares. Checked by `tsc -b`, never run.
import { defineApp, type ComponentsApi } from "@freecorps/ember-server";
import type { ErrorSpec, FunctionReference, PaginationOptions } from "@freecorps/ember-values";
import { Agent, type AgentOptions, agent, type ListMessagesResult, type StreamArgs } from "../src/index.ts";
import { useThreadMessages } from "../src/react.ts";

const app = defineApp().use(agent);
declare const components: ComponentsApi<typeof app>;
declare const options: AgentOptions;
export const client = () => new Agent(components.agent, options);

// The app's messages query, with and without errors of `defineErrors` (#1136).
type Messages<E extends ErrorSpec> = FunctionReference<"query", "public", { threadId: string; paginationOpts: PaginationOptions; streamArgs?: StreamArgs }, ListMessagesResult, E, null>;
declare const plain: Messages<never>;
declare const refusing: Messages<ErrorSpec<"ThreadNotFound", undefined>>;
export const useBoth = () => [useThreadMessages(plain, { threadId: "t" }, { initialNumItems: 1 }), useThreadMessages(refusing, { threadId: "t" }, { initialNumItems: 1 })];
