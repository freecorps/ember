// The Worker of `run.ts`: reads the file `f` of the bucket as an action does, 4 MiB at a time, and does no more with a batch
// than to wait, as an action waits for its mutation.
import { read, type Held, type XlsxLimits } from "../src/read.ts";

export default {
  async fetch(req: Request, env: { FILES: R2Bucket }): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === "PUT") {
      await env.FILES.put("f", req.body);
      return new Response("ok");
    }
    if (url.pathname !== "/run") return new Response("ok");
    const limits = JSON.parse(url.searchParams.get("limits")!) as Partial<XlsxLimits>;
    const head = (await env.FILES.head("f"))!;
    let [reads, rows, batches, cells, strings] = [0, 0, 0, 0, 0];
    const source = {
      size: head.size,
      async read(offset: number, length: number) {
        reads++;
        return new Uint8Array(await (await env.FILES.get("f", { range: { offset, length } }))!.arrayBuffer());
      },
    };
    let held!: Held;
    try {
      for await (const sheet of read(source, { limits }, { held: (h) => (held = h) })) {
        for await (const batch of sheet.batches(500)) {
          strings = held.strings.bytes;
          batches++;
          for (const r of batch) {
            rows++;
            cells += r.cells.length;
          }
          await scheduler.wait(1);
        }
      }
    } catch (e) {
      return Response.json({ refused: (e as Error).message });
    }
    return Response.json({ rows, cells, batches, reads, sharedStringsMiB: +(strings / (1 << 20)).toFixed(1) });
  },
};
