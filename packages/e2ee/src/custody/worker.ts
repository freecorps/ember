/**
 * `@freecorps/ember-e2ee/custody/worker`: what a Web Worker script imports to run the passphrase scrypt off the main
 * thread (docs/design/e2ee.md §6.1.3). The whole script:
 *
 *   // scrypt.worker.ts
 *   import { serveScryptWorker } from "@freecorps/ember-e2ee/custody/worker";
 *   serveScryptWorker(self);
 *
 * and on the page: `workerScryptRunner(() => new Worker(new URL("./scrypt.worker.ts", import.meta.url), { type: "module" }))`.
 */
export { serveScryptWorker, type ScryptWorkerScope } from "./passphrase.ts";
