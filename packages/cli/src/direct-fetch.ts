import { redirected } from "@freecorps/ember-values";

/** The address answered with a redirect: another one has the deployment. Not "unreachable", which some reads are fine with. */
export class Redirected extends Error {
  override readonly name = "Redirected";
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/**
 * The `fetch` of a request with a credential to a deployment (`custom`, or the platform's): it goes to the address it was
 * given and nowhere else (#749). A redirect is an error that names the origin it leads to, before anything of the answer is
 * read. Its `status` is the redirect's, or 0 when it was followed all the same.
 */
export function directFetch(custom: typeof fetch | undefined, of = "the deployment"): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const res = await (custom ?? fetch)(input, { ...init, redirect: "manual" });
    const why = redirected(res, String(input), !custom, of);
    if (!why) return res;
    const own = !res.redirected && res.status >= 300 && res.status < 400;
    throw new Redirected(`${why}. No redirect is followed with a credential: use the address that answers`, own ? res.status : 0);
  }) as typeof fetch;
}
