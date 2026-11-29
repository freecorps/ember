/**
 * PR 4 end to end in workerd: a user signed up through the real Better Auth DO sets up her encrypted account (vault
 * slots in `user_vaults`, her sigchain in the directory), then pairs a second device over the REAL ephemeral channel
 * of a Shard DO (two `EmberClient`s on the Worker's WebSocket upgrade, `pairingChannel()` deciding who joins). The
 * new device verifies the chain the directory serves, gets the Master Key, and the first device appends the
 * co-signed `add_device`. The channel's shard writes nothing (rows and version unchanged); another user cannot join.
 */
import { env, SELF } from "cloudflare:test";
import { EmberClient, type WebSocketLike } from "@freecorps/ember-client";
import { decodeJson, encodeJson } from "@freecorps/ember-values";
import { describe, expect, it } from "vitest";
import { setupEncryptedAccount, unlockVault, type VaultSlotRow } from "../../src/custody/index.ts";
import { joinPairing, pairingChannelName, startPairing } from "../../src/pairing.ts";
import { linkRef, verifyUserSigchain, type SignedLink } from "../../src/sigchain.ts";

const BASE = "http://localhost:8787";

async function authCall(path: string, o: { token?: string; body?: unknown } = {}) {
  const res = await SELF.fetch(`${BASE}/api/auth${path}`, {
    method: o.body === undefined ? "GET" : "POST",
    headers: { origin: BASE, ...(o.body !== undefined ? { "content-type": "application/json" } : {}), ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) },
    ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
  });
  const json = (await res.json().catch(() => null)) as Record<string, any> | null;
  if (!res.ok) throw new Error(`${path}: ${res.status} ${JSON.stringify(json)}`);
  return { json: json!, token: res.headers.get("set-auth-token") };
}

let n = 0;
async function signUp(name: string) {
  const email = `${name}-${Date.now()}-${n++}@example.test`;
  const r = await authCall("/sign-up/email", { body: { email, password: "correct horse battery staple", name } });
  const token = r.token!;
  return { id: r.json.user.id as string, jwt: async () => (await authCall("/token", { token })).json.token as string };
}

async function call(kind: "query" | "mutation", fn: string, args: Record<string, unknown>, shard: string, jwt: string): Promise<any> {
  const res = await SELF.fetch(`${BASE}/api/${kind}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${jwt}` }, body: encodeJson({ fn, args, shard }) });
  const body = decodeJson(await res.text()) as { ok: boolean; value?: unknown; error?: unknown };
  if (!body.ok) throw Object.assign(new Error(`${fn}: ${JSON.stringify(body.error)}`), body.error);
  return body.value;
}

class SelfWebSocket implements WebSocketLike {
  readyState = 0;
  onopen: ((ev: any) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: any) => void) | null = null;
  onerror: ((ev: any) => void) | null = null;
  private ws: WebSocket | null = null;
  constructor(url: string) {
    SELF.fetch(url.replace(/^ws/, "http"), { headers: { Upgrade: "websocket" } }).then(
      (res) => {
        const ws = res.webSocket;
        if (!ws || this.readyState !== 0) return this.closed(1006);
        ws.accept();
        this.ws = ws;
        this.readyState = 1;
        ws.addEventListener("message", (e) => this.onmessage?.({ data: e.data }));
        ws.addEventListener("close", (e) => this.closed(e.code));
        this.onopen?.({});
      },
      () => this.closed(1006),
    );
  }
  private closed(code: number): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code });
  }
  send(data: string): void {
    this.ws!.send(data);
  }
  close(code = 1000, reason = ""): void {
    this.readyState = 3;
    try {
      this.ws?.close(code, reason);
    } catch {
      /* already closed */
    }
  }
}

function client(shard: string, jwt: string) {
  return new EmberClient({
    url: BASE,
    WebSocket: SelfWebSocket,
    fetch: ((input: RequestInfo | URL, init?: RequestInit) => SELF.fetch(input as any, init as any)) as typeof fetch,
    connectivity: null,
    defaultShard: shard,
    heartbeat: false,
    httpFirst: false,
    backoff: { initialMs: 5, maxMs: 20 },
    auth: () => jwt,
  });
}

const stub = (shard: string) => env.SHARD.get(env.SHARD.idFromName(shard));

describe("PR 4 in workerd: account setup, vault, pairing over the Shard's ephemeral channel", () => {
  it("a second device gets the Master Key and its add_device is appended; the channel writes nothing", async () => {
    const ana = await signUp("ana");
    const jwt = await ana.jwt();
    const a = await setupEncryptedAccount({ userId: ana.id, now: Date.now(), device: { name: "Laptop" } });
    for (const l of a.links) await call("mutation", "chain:appendUser", { link: l }, "global:main", jwt);
    await call("mutation", "vault:put", { slots: a.slots }, "global:main", jwt);
    const chain = async () => {
      // One page: the chain is short (`chain:userLinks` serves the first page only).
      const page = (await call("query", "chain:userLinks", { userId: ana.id }, "global:main", jwt)) as { links: SignedLink[]; next: number | null };
      expect(page.next).toBeNull();
      return verifyUserSigchain(page.links, { userId: ana.id, verificationMode: "tofu-alert" });
    };
    const rows = (await call("query", "vault:slots", {}, "global:main", jwt)) as VaultSlotRow[];
    const state = (await chain()).state;
    expect((await unlockVault({ userId: ana.id, rows, unlock: { recoveryKey: a.recoveryKey }, expect: state })).umk).toEqual(a.umk);

    const shard = `org:pair-${crypto.randomUUID()}`;
    const cn = client(shard, jwt);
    const ce = client(shard, jwt);
    // The channel's shard once it settled (the directory's replicated tables reach it as a copy on wake: that is
    // replication, not the channel). The append of the new link is deferred past the measurement for the same reason.
    const inspectStable = async () => {
      let a = await stub(shard).inspect();
      for (;;) {
        await new Promise((r) => setTimeout(r, 50));
        const b = await stub(shard).inspect();
        if (b.rows.written === a.rows.written && b.version === a.version) return b;
        a = b;
      }
    };
    // Both sockets connected and authenticated first (a socket's own bookkeeping is not the channel's).
    for (const c of [cn, ce]) {
      const warm = c.channel(pairingChannelName(ana.id, "W".repeat(22)), {});
      await expect.poll(() => warm.status()).toBe("joined");
      warm.leave();
    }
    const before = await inspectStable();
    let pending: SignedLink | null = null;
    const phone = startPairing({ transport: cn, userId: ana.id, suite: "classic", device: { name: "Phone" }, verifiedUser: async () => (await chain()).state });
    const laptop = joinPairing({
      transport: ce,
      userId: ana.id,
      qr: phone.qr,
      umk: a.umk,
      state,
      append: (link) => {
        pending = link;
        const p = linkRef(link, "user");
        return p;
      },
      askIntervalMs: 50,
    });
    const [sn, se] = await Promise.all([phone.sas, laptop.sas]);
    expect(sn).toEqual(se);
    phone.confirm(true);
    laptop.confirm(true);
    const [paired] = await Promise.all([phone.result, laptop.result]);
    expect(paired.status).toBe("complete");
    expect(paired.umk).toEqual(a.umk);
    const inspect = await stub(shard).inspect();
    expect(inspect.rows.written).toBe(before.rows.written);
    expect(inspect.version).toBe(before.version);
    expect(inspect.ephemeral.messages).toBeGreaterThan(before.ephemeral.messages);
    // The co-signed link the laptop built: the directory takes it, and the chain now has both devices.
    await call("mutation", "chain:appendUser", { link: pending! }, "global:main", jwt);
    const after = (await chain()).state;
    expect([...after.devices.values()].map((d) => d.name).sort()).toEqual(["Laptop", "Phone"]);

    // Another user's socket cannot join ana's session (the channel's authorize).
    const bob = await signUp("bob");
    const cb = client(shard, await bob.jwt());
    const ch = cb.channel(pairingChannelName(ana.id, "A".repeat(22)), {});
    await expect.poll(() => ch.status()).toBe("refused");
    expect(ch.error()?.code).toBe("channel_denied");
    for (const c of [cn, ce, cb]) c.close();
  });
});
