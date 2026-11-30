// The app's error codes: thrown by the public functions, typed on the client (`isError(e, api.mail.connect, "NotOrgAdmin")`).
import { defineErrors } from "@freecorps/ember-server";

export const errors = defineErrors({
  NotOrgAdmin: { message: "Only an admin of the organization connects a mailbox", status: 403 },
});
