import { DurableObject } from "cloudflare:workers";
import { bump } from "./state.ts";

export class Counter extends DurableObject {
  async add(): Promise<number> {
    return this.step();
  }
  step(): number {
    return bump();
  }
}
