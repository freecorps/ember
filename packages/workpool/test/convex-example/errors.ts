import { AppError } from "@freecorps/ember-server";
/** What `ember migrate convex` makes of a `ConvexError` without a code: an app error with the same payload. */
export class ConvexError extends AppError<"AppError", unknown> {
  constructor(data: unknown) {
    super("AppError", JSON.stringify(data), data);
  }
}
export type Value = unknown;
