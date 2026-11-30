// scrypt off the main thread (unlocking derives 128 MiB of memory-hard work from the passphrase).
import { serveScryptWorker, type ScryptWorkerScope } from "@freecorps/ember-e2ee/custody/worker";

// The page's tsconfig types `self` as a Window (lib "DOM" next to "WebWorker"): asserted to the scope the function
// takes (a change to `ScryptWorkerScope` shows up here), not silenced with `never`.
serveScryptWorker(self as unknown as ScryptWorkerScope);
