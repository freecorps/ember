import { DurableObject } from "cloudflare:workers";

interface Env {
  TICKER: DurableObjectNamespace<Ticker>;
}

/** An object whose alarm sets itself again every 2 ms and starts a call to another object that nothing waits for. */
export class Ticker extends DurableObject<Env> {
  private turns = 0;

  async start(): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now() + 2);
  }

  override async alarm(): Promise<void> {
    this.turns++;
    await this.ctx.storage.setAlarm(Date.now() + 2);
    void Promise.resolve(this.env.TICKER.getByName(`peer of ${this.ctx.id.name}`).ticks);
  }

  get ticks(): number {
    return this.turns;
  }
}

export default { fetch: () => new Response("ok") };
