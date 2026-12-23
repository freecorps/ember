// accept-sweep.ts, over every turn that is not a boot.
import { describe } from "vitest";
import { acceptSweep } from "./accept-sweep.ts";

describe("a shard stopped in a turn of its work, at any of its writes, works with its data once that is accepted", () => acceptSweep((t) => !t.boot));
