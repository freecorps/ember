import { expect, vi } from "vitest";
import type { rangeRpc } from "../src/range-rpc.ts";
import type { RangeNamespace, RangeTarget } from "../src/stubs.ts";

// Count on the object itself, including any guard writes by the candidate's private driver.
export function checkPreflight(state: DurableObjectState, namespace: Pick<RangeNamespace, "idFromName">,
  candidate: Pick<ReturnType<typeof rangeRpc>, "preflight">, target: RangeTarget, error?: string) {
  const exec = vi.spyOn(state.storage.sql, "exec");
  try {
    const check = () => candidate.preflight(state, namespace, target);
    if (error) expect(check).toThrow(error);
    else expect(check()).toBeUndefined();
    expect(exec).toHaveBeenCalled();
    for (const result of exec.mock.results) if (result.type === "return") expect(result.value.rowsWritten).toBe(0);
  } finally {
    exec.mockRestore();
  }
}
