import { keepTokenPrivate } from "@freecorps/ember-auth/react-start";
import { createCsrfMiddleware, createMiddleware, createStart } from "@tanstack/react-start";

export const startInstance = createStart(() => ({
  requestMiddleware: [
    // First in the list: a page with a visitor's token in it is never stored by a cache, whatever a route sets.
    createMiddleware().server(keepTokenPrivate),
    // Start checks where the calls of server functions come from by itself only in an app without this file.
    createCsrfMiddleware({ filter: (c) => c.handlerType === "serverFn" }),
  ],
}));
