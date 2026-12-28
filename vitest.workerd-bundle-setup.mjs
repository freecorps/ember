import { afterAll, vi } from "vitest";

/*
 * Setup file that workerdBundle() (vitest.workerd-bundle.mjs) gives its projects: a mock that would reach the test's own import
 * of a module, and not the code under test, is an error. It is caught where every spelling of it ends up, and not in the source.
 *
 * `vi.unmock`, `vi.importActual` and `vi.importMock` need nothing: the first undoes what is refused here, and the others give
 * the test a module and change nothing for the code.
 */
const mocker = globalThis.__vitest_mocker__;
const methods = ["mockPath", "resolveMocks", "queueMock", "queueUnmock", "getSuiteFilepath", "isModuleDirectory"];
if (!methods.every((name) => typeof mocker?.[name] === "function") || !Array.isArray(mocker.constructor.pendingIds) || !(mocker.registries instanceof Map) || typeof vi.resetModules !== "function") {
  throw new Error("vitest.workerd-bundle-setup.mjs does not know this version of Vitest: see VitestMocker in its dist/chunks/startVitestModuleRunner.*.js");
}
const refuse = (call, instead) => {
  throw new Error(`vitest.workerd-bundle.mjs: ${call} does not reach the code under test, which workerd loads as one file. ${instead}`);
};

vi.resetModules = () => refuse("vi.resetModules()", "Put what needs new modules in a test file of its own.");

// With `isolate: false` this file runs again for each test file, maybe on the same mocker.
for (const name of methods) delete mocker[name];
const { mockPath, resolveMocks } = mocker;
/** Refuses a mock, but of what Vitest loads itself, as a file next to the tests. */
const check = (asked, id, external) => {
  if (external || /\/ember-code-\d+-[^/]+\//.test(id)) refuse(`vi.mock(${JSON.stringify(asked)})`, "Use vi.spyOn on a prototype or an object, or run the test in a config without workerdBundle().");
};
mocker.mockPath = function (asked, id, url, external, ...rest) {
  check(asked, id, external);
  return mockPath.call(this, asked, id, url, external, ...rest);
};

// Vitest keeps a mock until it imports the next module. A test file that has nothing to run, or that throws while it loads, may
// end before that: the mock is nobody's then, and not the next test file's, which would be blamed for it.
const pending = () => mocker.constructor.pendingIds;
const fileOf = new WeakMap();
for (const name of ["queueMock", "queueUnmock"]) {
  const queue = mocker[name];
  mocker[name] = function (...args) {
    queue.apply(this, args);
    fileOf.set(pending().at(-1), this.getSuiteFilepath());
  };
}
/** The first mock refused in this test file, which fails it also when the import that met it was caught. */
let refused;
mocker.resolveMocks = async function () {
  const file = this.getSuiteFilepath();
  // (In place: the list is a static property that Vitest writes on another class than this one.)
  const all = pending().splice(0);
  pending().push(...all.filter((mock) => (fileOf.get(mock) ?? file) === file));
  try {
    await resolveMocks.call(this);
  } catch (e) {
    refused ??= e;
    // Vitest empties its list only when all went well: the next test file of this worker would meet the same mock.
    pending().length = 0;
    throw e;
  }
};
// Vitest looks at a mock when it imports the next module. After the last one, only the code under test may have imported any.
afterAll(async () => {
  await mocker.resolveMocks();
  if (refused) throw refused;
});

// What was mocked before this file ran: by a module that Vitest loads first (`snapshotSerializers`, `diff`), or by a setup file that
// another plugin has put in front. Vitest has registered it by now, at the latest when it imported this file.
for (const { raw, id } of mocker.registries.get(mocker.getSuiteFilepath())?.registryById.values() ?? []) {
  check(raw, id, !id.startsWith("/") || mocker.isModuleDirectory(id));
}
