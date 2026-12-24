// Types of typed routes: `input.body` is what the body's validator accepts (#667). Checked by `tsc -b`.
import { httpRouter, v } from "../src/index.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => {};

const http = httpRouter();
http.route({
  method: "POST",
  path: "/loans",
  body: v.nullable(v.object({ book: v.string() })),
  handler: (_ctx, { body }) => {
    assert<Equal<typeof body, { book: string } | null>>();
    // @ts-expect-error the request may have sent `null`
    return body.book;
  },
});
http.route({
  method: "POST",
  path: "/books",
  body: v.object({ title: v.string() }),
  handler: (_ctx, { body }) => {
    assert<Equal<typeof body, { title: string }>>();
    return null;
  },
});
http.route({
  method: "POST",
  path: "/shelves",
  body: { name: v.string() },
  handler: (_ctx, { body }) => {
    assert<Equal<typeof body, { name: string }>>();
    return null;
  },
});
http.route({
  method: "GET",
  path: "/books",
  handler: (_ctx, { body }) => {
    assert<Equal<typeof body, undefined>>();
    return null;
  },
});
