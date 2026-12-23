import { createAuth } from "../auth";

// A static instance, for Better Auth's schema generation.
export const auth = createAuth({} as any);
