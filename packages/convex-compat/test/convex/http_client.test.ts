// Convex's own tests of `src/browser/http_client.test.ts` (get-convex/convex-js at npm/1.28.0; Convex, Inc., Apache License 2.0, ./LICENSE), over
// `@freecorps/ember-convex-compat`. What changed: the imports, `fetch` as an option in
// place of `setFetch`, the bodies that Ember sends and answers, and one turn before the first request.
import { expect, test, vi } from "vitest";
import { ConvexHttpClient } from "../../src/browser.ts";
import { makeFunctionReference } from "../../src/server.ts";

const apiMutationFunc = makeFunctionReference<
  "mutation",
  { value: string },
  string
>("test:mutation");

test("mutation queue processes mutations sequentially", async () => {
  const client = new ConvexHttpClient("http://test", { fetch: (...a) => fetchMock(...a) });

  // Mock fetch to simulate network delays
  const fetchMock = vi.fn();
  let resolveFirst: (value: any) => void;
  let resolveSecond: (value: any) => void;

  fetchMock.mockImplementation((url, options) => {
    const body = JSON.parse(options.body);
    if (body.fn === "test:mutation" && body.args.value === "first") {
      return new Promise((resolve) => {
        resolveFirst = resolve;
      });
    }
    if (body.fn === "test:mutation" && body.args.value === "second") {
      return new Promise((resolve) => {
        resolveSecond = resolve;
      });
    }
    return Promise.reject(new Error("Unexpected mutation"));
  });

  // Start two queued mutations
  const firstPromise = client.mutation(apiMutationFunc, { value: "first" });
  const secondPromise = client.mutation(apiMutationFunc, { value: "second" });

  await new Promise((resolve) => setTimeout(resolve, 0));

  // Verify first mutation started but second hasn't
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(JSON.parse(fetchMock.mock.calls[0]![1].body).args.value).toBe(
    "first",
  );

  // Resolve first mutation
  resolveFirst!({
    ok: true,
    text: async () => JSON.stringify(await Promise.resolve({ ok: true, value: "first result" })),
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  // Verify second mutation started
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(JSON.parse(fetchMock.mock.calls[1]![1].body).args.value).toBe(
    "second",
  );

  // Resolve second mutation
  resolveSecond!({
    ok: true,
    text: async () => JSON.stringify(await Promise.resolve({ ok: true, value: "second result" })),
  });

  // Verify both promises resolve
  await expect(firstPromise).resolves.toBe("first result");
  await expect(secondPromise).resolves.toBe("second result");
});

test("unqueued mutations skip the queue", async () => {
  const client = new ConvexHttpClient("http://test", { fetch: (...a) => fetchMock(...a) });

  const fetchMock = vi.fn();
  let resolveQueued: (value: any) => void;

  fetchMock.mockImplementation((url, options) => {
    const body = JSON.parse(options.body);
    if (body.fn === "test:mutation" && body.args.value === "queued") {
      return new Promise((resolve) => {
        resolveQueued = resolve;
      });
    }
    if (body.fn === "test:mutation" && body.args.value === "unqueued") {
      return Promise.resolve({
        ok: true,
        text: async () => JSON.stringify(await
          Promise.resolve({ ok: true, value: "unqueued result" })),
      });
    }
    return Promise.reject(new Error("Unexpected mutation"));
  });

  // Start a queued mutation
  const queuedPromise = client.mutation(apiMutationFunc, { value: "queued" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(fetchMock).toHaveBeenCalledTimes(1);

  // Start an unqueued mutation while first is still running
  const unqueuedPromise = client.mutation(
    apiMutationFunc,
    { value: "unqueued" },
    { skipQueue: true },
  );
  await new Promise((resolve) => setTimeout(resolve, 0));

  // Verify both mutations started immediately
  expect(fetchMock).toHaveBeenCalledTimes(2);

  // Resolve the queued mutation
  resolveQueued!({
    ok: true,
    text: async () => JSON.stringify(await Promise.resolve({ ok: true, value: "queued result" })),
  });

  // Verify both promises resolve
  await expect(queuedPromise).resolves.toBe("queued result");
  await expect(unqueuedPromise).resolves.toBe("unqueued result");
});

test("failed mutations don't block the queue", async () => {
  const client = new ConvexHttpClient("http://test", { fetch: (...a) => fetchMock(...a) });

  const fetchMock = vi.fn();
  let resolveSecond: (value: any) => void;

  fetchMock.mockImplementation((url, options) => {
    const body = JSON.parse(options.body);
    if (body.fn === "test:mutation" && body.args.value === "first") {
      return Promise.resolve({
        ok: true,
        text: async () => JSON.stringify(await
          Promise.resolve({
            ok: false, error: { code: "Error", message: "First mutation failed" },
          })),
      });
    }
    if (body.fn === "test:mutation" && body.args.value === "second") {
      return new Promise((resolve) => {
        resolveSecond = resolve;
      });
    }
    return Promise.reject(new Error("Unexpected mutation"));
  });

  // Start two queued mutations
  const firstPromise = client.mutation(apiMutationFunc, { value: "first" });
  const secondPromise = client.mutation(apiMutationFunc, { value: "second" });

  await expect(firstPromise).rejects.toThrow("First mutation failed");

  // First mutation failed, second should start
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(JSON.parse(fetchMock.mock.calls[1]![1].body).args.value).toBe(
    "second",
  );

  // Resolve second mutation
  resolveSecond!({
    ok: true,
    text: async () => JSON.stringify(await Promise.resolve({ ok: true, value: "second result" })),
  });

  // Verify first promise rejects and second resolves
  await expect(firstPromise).rejects.toThrow("First mutation failed");
  await expect(secondPromise).resolves.toBe("second result");
});
