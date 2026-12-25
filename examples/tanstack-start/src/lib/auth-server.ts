import { emberAuthReactStart } from "@freecorps/ember-auth/react-start";

export const { getToken, handler } = emberAuthReactStart({
  url: import.meta.env.VITE_EMBER_URL ?? "http://localhost:8787",
  // On Cloudflare, bind Ember's Worker to this one and send through it, which keeps each visitor's IP address:
  //   fetch: (request) => env.EMBER.fetch(request),
});
