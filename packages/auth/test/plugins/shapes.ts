/**
 * Two plugins as Better Auth accepts them and a copy breaks (M2 on PR #477): one whose `init` keeps state on `this`, one
 * a class instance with a `#private` field. Each checks its state on every request, and has a `user.create.before` hook.
 */
import type { BetterAuthPlugin } from "better-auth";

const prefix = (p: string) => ({ options: { databaseHooks: { user: { create: { before: async (user: Record<string, unknown>) => ({ data: { ...user, name: `${p}${String(user.name)}` } }) } } } } });

export const stateful = {
  id: "synthetic-stateful",
  ready: false,
  init() {
    this.ready = true;
    return prefix("stateful ");
  },
  async onRequest() {
    if (!this.ready) throw new Error("synthetic-stateful: init did not run on this object");
  },
};

export class PrivateState {
  readonly id = "synthetic-private";
  #inits = 0;
  init() {
    this.#inits++;
    return prefix("private ");
  }
  async onRequest() {
    if (this.#inits < 1) throw new Error("synthetic-private: init did not run on this object");
  }
}
export const privateState = new PrivateState();

export const shapes = [stateful, privateState] as unknown as BetterAuthPlugin[];
