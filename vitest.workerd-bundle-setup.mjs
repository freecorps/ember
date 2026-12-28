import { afterAll, vi } from "vitest";

/*
 * Setup file that workerdBundle() (vitest.workerd-bundle.mjs) gives its projects: a mock that would reach the test's own import
 * of a module, and not the code under test, is an error. It is caught where every spelling of it ends up, and not in the source.
 *
 * `vi.unmock`, `vi.importActual` and `vi.importMock` need nothing: the first undoes what is refused here, and the others give
 * the test a module and change nothing for the code.
 */
const mocker = globalThis.__vitest_mocker__;
if (typeof mocker?.mockPath !== "function" || typeof mocker.resolveMocks !== "function" || !Array.isArray(mocker.constructor.pendingIds) || typeof vi.resetModules !== "function") {
  throw new Error("vitest.workerd-bundle-setup.mjs does not know this version of Vitest: see VitestMocker in its dist/chunks/startVitestModuleRunner.*.js");
}
const refuse = (call, instead) => {
  throw new Error(`vitest.workerd-bundle.mjs: ${call} does not reach the code under test, which workerd loads as one file. ${instead}`);
};

vi.resetModules = () => refuse("vi.resetModules()", "Put what needs new modules in a test file of its own.");

// With `isolate: false` this file runs again for each test file, maybe on the same mocker.
delete mocker.mockPath;
delete mocker.resolveMocks;
const { mockPath, resolveMocks } = mocker;
mocker.mockPath = function (asked, id, url, external, ...rest) {
  // What Vitest loads itself, as a file next to the tests, it can mock.
  if (external || /\/ember-code-\d+-[^/]+\//.test(id)) refuse(`vi.mock(${JSON.stringify(asked)})`, "Use vi.spyOn on a prototype or an object, or run the test in a config without workerdBundle().");
  return mockPath.call(this, asked, id, url, external, ...rest);
};
/** The first mock refused in this test file, which fails it also when the import that met it was caught. */
let refused;
mocker.resolveMocks = async function () {
  try {
    await resolveMocks.call(this);
  } catch (e) {
    refused ??= e;
    // Vitest empties its list only when all went well: the next test file of this worker would meet the same mock.
    mocker.constructor.pendingIds.length = 0;
    throw e;
  }
};
// Vitest looks at a mock when it imports the next module. After the last one, only the code under test may have imported any.
afterAll(async () => {
  await mocker.resolveMocks();
  if (refused) throw refused;
});
