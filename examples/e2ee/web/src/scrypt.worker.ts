// scrypt off the main thread (unlocking derives 128 MiB of memory-hard work from the passphrase).
import { serveScryptWorker } from "@freecorps/ember-e2ee/custody/worker";

serveScryptWorker(self as never);
