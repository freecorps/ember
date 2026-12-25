/** An id of a sealed body (`E2eeEnvelope.bodies`): 16 bytes as base64url without padding (the last character has 2 significant bits), so one text per id. */
const BODY_ID = /^[A-Za-z0-9_-]{21}[AQgw]$/;
/** Whether the values of `E2eeEnvelope.bodies` have their form. (Its own file: `/e2ee-envelope` exports the contract only.) @internal */
export const areBodyNames = (bodies: Readonly<Record<string, unknown>>): boolean => Object.values(bodies).every((x) => typeof x === "string" && BODY_ID.test(x));
