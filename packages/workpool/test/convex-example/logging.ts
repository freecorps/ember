/** Stands in for the component's own logger, which the example borrows from Convex's sources: quiet here. */
export const createLogger = (_level: string) => ({ debug: (..._: unknown[]) => {}, info: (..._: unknown[]) => {}, warn: (..._: unknown[]) => {} });
