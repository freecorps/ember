// accept-sweep.ts, `TWICE` part 1 of 4.
import { describe } from "vitest";
import { twiceSweep } from "./accept-sweep.ts";

describe("a shard whose first start with accepted data is stopped at any of its writes too works once that is accepted", () => twiceSweep(0));
