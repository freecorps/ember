import { EmberClient, mutateOverHttp, unsafeRef } from "@freecorps/ember-client";

function connect(url: string, token: string) {
  return new EmberClient({ url, auth: () => token, defaultShard: "org:a", WebSocket: null, connectivity: null });
}
const patch = unsafeRef<"mutation">("notes:patch");
const read = unsafeRef<"query">("notes:read");

export async function denied(url: string, id: string, token: string) {
  const client = connect(url, token);
  try {
    await mutateOverHttp(client, patch, { id });
    return "unexpected commit";
  } catch (error) {
    const { code, outcome } = error as { code: string; outcome: string };
    return { code, outcome };
  } finally {
    client.close();
  }
}

export async function points(url: string, ids: string[]) {
  const client = connect(url, "point-fixture");
  const all = () => Promise.all(ids.map(id => client.query(read, { id })));
  try {
    const before = await all();
    const writes = await Promise.all(ids.map(id => mutateOverHttp(client, patch, { id })));
    return { before, writes, after: await all() };
  } finally {
    client.close();
  }
}
