import { ConvexQueryClient } from "@convex-dev/react-query";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ConvexProviderWithAuth, ConvexReactClient } from "convex/react";
import type { ReactNode } from "react";

const signedOut = { isLoading: false, isAuthenticated: false, fetchAccessToken: async () => null };

export function createApp() {
  const convex = new ConvexReactClient(import.meta.env.VITE_CONVEX_URL, { unsavedChangesWarning: false });
  const convexQueryClient = new ConvexQueryClient(convex);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { queryKeyHashFn: convexQueryClient.hashFn(), queryFn: convexQueryClient.queryFn() } },
  });
  convexQueryClient.connect(queryClient);
  const Wrap = ({ children }: { children: ReactNode }) => (
    <ConvexProviderWithAuth client={convex} useAuth={() => signedOut}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </ConvexProviderWithAuth>
  );
  return { convex, queryClient, Wrap };
}
