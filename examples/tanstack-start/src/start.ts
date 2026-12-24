import { keepTokenPrivate } from "@freecorps/ember-auth/react-start";
import { createMiddleware, createStart } from "@tanstack/react-start";

// First in the list: a page with a visitor's token in it is never stored by a cache, whatever a route sets.
export const startInstance = createStart(() => ({ requestMiddleware: [createMiddleware().server(keepTokenPrivate)] }));
