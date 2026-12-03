// zod v4: parse (zod 4 compiles object parsers with `new Function` when allowed; workerd forbids it), errors,
// JSON Schema export, and a large array to see the fallback's cost.
import { z } from "zod";
import { serve } from "./_serve.js";

const Item = z.object({ id: z.string(), qty: z.number().int().positive(), price: z.number(), tags: z.array(z.string()).optional(), when: z.iso.datetime().optional() });
export default serve({
  async run() {
    const ok = Item.safeParse({ id: "a", qty: 2, price: 1.5 });
    const bad = Item.safeParse({ id: 1, qty: -1 });
    let jit = "unknown";
    try { new Function("return 1")(); jit = "eval allowed"; } catch { jit = "eval blocked"; }
    return { ok: ok.success, issues: bad.success ? 0 : bad.error.issues.length, jsonSchema: Object.keys(z.toJSONSchema(Item).properties ?? {}).length, jit };
  },
  async bulk(env, { n }) {
    const rows = Array.from({ length: n }, (_, i) => ({ id: `r${i}`, qty: (i % 9) + 1, price: i / 3, tags: ["x", "y"] }));
    const t0 = performance.now();
    const r = z.array(Item).safeParse(rows);
    return { ok: r.success, ms: Math.round(performance.now() - t0) };
  },
});
