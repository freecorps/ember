/** An export of a module, if it has it: a module that a test mocks (`vi.mock`) throws when it is read by a name that its factory does not give. */
export const exported = (module: object | undefined, name: string): unknown => (module && name in module ? (module as Record<string, unknown>)[name] : undefined);
