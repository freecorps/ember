// The app on a REAL local runtime, as `ember dev` runs it: `ember codegen`, the bundle `ember deploy` uploads
// (`buildWorker`), Miniflare/workerd with DO SQLite, R2, the email queue; and a same-origin front (what Vite's proxy is
// in development): the page's files, `/api/*` and the WebSocket forwarded to the Worker.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { connect, createServer as netServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProject } from "../../../../packages/cli/src/config.ts";
import { buildWorker } from "../../../../packages/cli/src/build.ts";
import { codegen } from "../../../../packages/cli/src/codegen/index.ts";
import { startLocal } from "../../../../packages/cli/src/local.ts";

const APP = join(dirname(fileURLToPath(import.meta.url)), "../..");

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = netServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });

export type Runtime = { url: string; stop(): Promise<void> };

/** The app's Worker on Miniflare (state in a temporary directory, removed by `stop`). */
export async function startRuntime(): Promise<Runtime> {
  const project = loadProject(APP);
  const state = mkdtempSync(join(tmpdir(), "ember-e2ee-runtime-"));
  // The build and the local state go to a temporary directory (never the project's .ember/).
  (project as { stateDir: string }).stateDir = state;
  const gen = await codegen(project);
  const build = await buildWorker(project, { outDir: join(state, "build"), loaded: gen.loaded });
  const port = await freePort();
  const components = (gen.manifest.schema as { components?: never }).components;
  const { mf, url } = await startLocal(project, build, { port, persist: false, vars: { EMBER_ADMIN_TOKEN: "admin-secret" }, ...(components ? { components } : {}) });
  return {
    url: url.href.replace(/\/$/, ""),
    stop: async () => {
      await mf.dispose();
      rmSync(state, { recursive: true, force: true });
    },
  };
}

/**
 * One origin for the page: `files` (path → [content type, body]) served as is, everything under `/api` forwarded to
 * the runtime (HTTP and the WebSocket upgrade). Better Auth checks the `Origin` header against its own URL: the
 * front presents the runtime's.
 */
export async function front(runtime: Runtime, files: Map<string, [string, Uint8Array]>): Promise<{ origin: string; close(): void }> {
  const target = new URL(runtime.url);
  const headersFor = (h: Record<string, string | string[] | undefined>) => ({ ...h, host: target.host, ...(h.origin ? { origin: target.origin } : {}) });
  const server: Server = createServer((rq, rs) => {
    const path = new URL(rq.url ?? "/", "http://x").pathname;
    if (!path.startsWith("/api")) {
      const f = files.get(path === "/" ? "/index.html" : path);
      if (!f) return void rs.writeHead(404).end();
      return void rs.writeHead(200, { "content-type": f[0] }).end(f[1]);
    }
    const up = request({ host: target.hostname, port: target.port, method: rq.method, path: rq.url, headers: headersFor(rq.headers) }, (r) => {
      rs.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(rs);
    });
    up.on("error", () => rs.writeHead(502).end());
    rq.pipe(up);
  });
  // Upgraded sockets are not tracked by `server.close()`: kept here and destroyed on `close()`.
  const open = new Set<{ destroy(): void }>();
  server.on("upgrade", (rq, socket, head) => {
    const up = connect(Number(target.port), target.hostname, () => {
      const lines = [`${rq.method} ${rq.url} HTTP/1.1`, ...Object.entries(headersFor(rq.headers)).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => `${k}: ${x}`) : v === undefined ? [] : [`${k}: ${v}`])), "", ""];
      up.write(lines.join("\r\n"));
      if (head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    open.add(up).add(socket);
    const end = () => {
      up.destroy();
      socket.destroy();
      open.delete(up);
      open.delete(socket);
    };
    up.on("error", end);
    socket.on("error", end);
    up.on("close", end);
    socket.on("close", end);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => {
      server.close();
      server.closeAllConnections();
      for (const s of open) s.destroy();
      open.clear();
    },
  };
}
