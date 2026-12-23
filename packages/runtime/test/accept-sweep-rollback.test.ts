import { describe } from "vitest";
import { rollbackSweep } from "./accept-sweep.ts";

describe("a shard stopped in a deploy that is rolled back before its data is accepted works with it, also once deployed again", rollbackSweep);
