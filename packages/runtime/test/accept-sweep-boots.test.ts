// accept-sweep.ts, over the boots that change what is stored.
import { describe } from "vitest";
import { acceptSweep } from "./accept-sweep.ts";

describe("a shard stopped while it booted: migrations, upgrades and first boots, at any of its writes, works with its data once that is accepted", () => acceptSweep((t) => !!t.boot));
