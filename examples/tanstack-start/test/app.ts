// The app as it is deployed, on this machine: Ember's Worker (the bundle `ember deploy` uploads) on Miniflare, and the
// web app that `vite build` made, with the routes of test/routes added, served by Node.
import { cpSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as netServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createBuilder } from "vite";
import { buildWorker } from "../../../packages/cli/src/build.ts";
import { codegen } from "../../../packages/cli/src/codegen/index.ts";
import { loadProject } from "../../../packages/cli/src/config.ts";
import { startLocal } from "../../../packages/cli/src/local.ts";

const APP = join(dirname(fileURLToPath(import.meta.url)), "..");

export const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = netServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

export interface App {
  web: string;
  ember: string;
  /** The web app's server, without the network. */
  fetch(request: Request): Promise<Response>;
  stop(): Promise<void>;
}

/** What is started: this example with the routes of test/routes, or what a test makes. */
export interface Source {
  /** The web app's folder; removed at the end. */
  root: string;
  /** The folder of `ember.json`. */
  project: string;
  /** What the web app's build and server read. */
  env(ember: string): Record<string, string>;
  /** Before the build, with Ember's `_generated` made. */
  prepare?(): void;
}

function example(): Source {
  const root = join(APP, ".test");
  rmSync(root, { recursive: true, force: true });
  cpSync(join(APP, "src"), join(root, "src"), { recursive: true });
  cpSync(join(APP, "test/routes"), join(root, "src/routes"), { recursive: true });
  cpSync(join(APP, "vite.config.ts"), join(root, "vite.config.ts"));
  symlinkSync("../ember", join(root, "ember"));
  return { root, project: APP, env: (ember) => ({ VITE_EMBER_URL: ember }) };
}

export async function startApp(source: Source = example()): Promise<App> {
  const state = mkdtempSync(join(tmpdir(), "ember-start-"));
  const [emberPort, webPort] = [await freePort(), await freePort()];
  const web = `http://127.0.0.1:${webPort}`;
  const ember = `http://127.0.0.1:${emberPort}`;

  const { root } = source;
  const project = loadProject(source.project);
  (project as { stateDir: string }).stateDir = state;
  const gen = await codegen(project);
  const runtime = buildWorker(project, { outDir: join(state, "build"), loaded: gen.loaded }).then((build) => startLocal(project, build, { port: emberPort, persist: false, vars: { EMBER_ADMIN_TOKEN: "admin-secret", WEB_URL: web } }));

  source.prepare?.();
  // The router's plugin writes the route tree in a folder of the one it runs in, then renames it into the app: not where that is
  // another file system (a /tmp in memory).
  Object.assign(process.env, source.env(ember), { TSR_TMP_DIR: join(root, ".tanstack/tmp") });
  process.env.NODE_ENV = "production";
  const builder = await createBuilder({ root, configFile: join(root, "vite.config.ts"), logLevel: "error", mode: "production" });
  await builder.buildApp();
  const { mf } = await runtime;

  const { default: entry } = (await import(pathToFileURL(join(root, "dist/server/server.js")).href)) as { default: { fetch(request: Request): Promise<Response> } };
  const files = join(root, "dist/client");
  const server: Server = createServer((rq, rs) => {
    void (async () => {
      const url = new URL(rq.url ?? "/", web);
      const file = join(files, url.pathname);
      if (file.startsWith(join(files, "assets")) && statSync(file, { throwIfNoEntry: false })?.isFile()) {
        return void rs.writeHead(200, { "content-type": extname(file) === ".js" ? "text/javascript" : "application/octet-stream" }).end(readFileSync(file));
      }
      const body = rq.method === "GET" || rq.method === "HEAD" ? null : (Readable.toWeb(rq) as ReadableStream);
      const answer = await entry.fetch(new Request(url, { method: rq.method!, headers: rq.headers as Record<string, string>, body, ...(body && { duplex: "half" }) } as RequestInit));
      rs.writeHead(answer.status, [...answer.headers].flat());
      if (answer.body) for await (const chunk of answer.body as unknown as AsyncIterable<Uint8Array>) rs.write(chunk);
      rs.end();
    })().catch((e: unknown) => rs.writeHead(500).end(String(e)));
  });
  await new Promise<void>((r) => server.listen(webPort, "127.0.0.1", r));
  return {
    web,
    ember,
    fetch: (request) => entry.fetch(request),
    async stop() {
      server.close();
      server.closeAllConnections();
      await mf.dispose();
      rmSync(root, { recursive: true, force: true });
      rmSync(state, { recursive: true, force: true });
    },
  };
}
