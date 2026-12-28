declare const __EMBER_BUNDLE_TEST__: boolean | undefined;

/** As the runtime's test flags: what a build that ships has none of. */
export const FLAG: boolean = typeof __EMBER_BUNDLE_TEST__ === "boolean" && __EMBER_BUNDLE_TEST__;
