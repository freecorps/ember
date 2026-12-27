// Writing a new secret of a Worker, and deleting one, when Cloudflare's answer cannot be taken as it is.
//
// `CfClient` tries a 429, a 5xx or a lost connection again by itself and throws only the last answer. A write can land
// with a 502 and its retry get a 429 or another 4xx (#586), so the status alone never proves that nothing was written:
// the Worker's secrets are listed again after any failure, and `earlierUnknown` says that an earlier attempt may have
// landed (the listing may not show it yet).

import { CloudflareApiError, listed, type CfClient } from "./deploy/cf.ts";

export async function secretNames(client: CfClient, worker: string): Promise<string[]> {
  const path = `/workers/scripts/${worker}/secrets`;
  return listed(await client.call<Array<{ name: string }>>("GET", path), `GET ${path}`).map((s) => s.name);
}

export async function putSecret(client: CfClient, worker: string, name: string, text: string): Promise<void> {
  await client.call("PUT", `/workers/scripts/${worker}/secrets`, { name, text, type: "secret_text" });
}

/**
 * Writes a secret whose name was not bound just before. After a failure: `written` when the name is there now, `refused`
 * when every attempt was refused (4xx) and the name is not there, `unknown` otherwise.
 */
export async function putNewSecret(client: CfClient, worker: string, name: string, text: string): Promise<{ state: "written"; error?: string } | { state: "refused" | "unknown"; error: string }> {
  try {
    await putSecret(client, worker, name, text);
    return { state: "written" };
  } catch (e) {
    const error = (e as Error).message;
    const names = await secretNames(client, worker).catch(() => undefined);
    if (names?.includes(name)) return { state: "written", error };
    return { state: names && e instanceof CloudflareApiError && e.status >= 400 && e.status < 500 && !e.earlierUnknown ? "refused" : "unknown", error };
  }
}

export const deleteCommands = (names: string[], worker: string): string => names.map((n) => `\`bunx wrangler secret delete ${n} --name ${worker}\``).join(", ");

/** Deletes a secret. One already gone (404) is what was asked; after any other error it may be gone or not. */
export async function deleteSecret(client: CfClient, worker: string, name: string): Promise<void> {
  try {
    await client.call("DELETE", `/workers/scripts/${worker}/secrets/${name}`);
  } catch (e) {
    if (!(e instanceof CloudflareApiError && e.status === 404)) throw e;
  }
}
