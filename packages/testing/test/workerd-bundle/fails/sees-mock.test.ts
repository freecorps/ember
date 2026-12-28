import { expect, test } from "vitest";
import * as helper from "../helper.ts";

test("has the mock", () => expect(helper).toHaveProperty("mocked", true));
