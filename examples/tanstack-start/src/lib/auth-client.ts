import { createAuthClient } from "better-auth/react";

// The web app's own /api/auth/* (src/routes/api/auth/$.ts).
export const authClient = createAuthClient();
