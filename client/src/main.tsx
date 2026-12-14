import { trpc } from "@/lib/trpc";
import { UNAUTHED_ERR_MSG } from '@shared/const';
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { httpBatchLink, httpLink, splitLink, TRPCClientError } from "@trpc/client";
import { createRoot } from "react-dom/client";
import superjson from "superjson";
import App from "./App";
import { getLoginUrl } from "./const";
import "./index.css";

/** A list the server refused to send because it was too large: asking again gives the same answer. */
const isTooLarge = (error: unknown) => error instanceof TRPCClientError && (error.data as { code?: string } | undefined)?.code === "PAYLOAD_TOO_LARGE";

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: (failures, error) => !isTooLarge(error) && failures < 3 } },
});

const redirectToLoginIfUnauthorized = (error: unknown) => {
  if (!(error instanceof TRPCClientError)) return;
  if (typeof window === "undefined") return;

  const isUnauthorized = error.message === UNAUTHED_ERR_MSG;

  if (!isUnauthorized) return;

  const loginUrl = getLoginUrl();
  if (!loginUrl) return; // OAuth unavailable (off-platform) — avoid reload loop

  window.location.href = loginUrl;
};

queryClient.getQueryCache().subscribe(event => {
  if (event.type === "updated" && event.action.type === "error") {
    const error = event.query.state.error;
    redirectToLoginIfUnauthorized(error);
    console.error("[API Query Error]", error);
  }
});

queryClient.getMutationCache().subscribe(event => {
  if (event.type === "updated" && event.action.type === "error") {
    const error = event.mutation.state.error;
    redirectToLoginIfUnauthorized(error);
    console.error("[API Mutation Error]", error);
  }
});

const withCookies: typeof fetch = (input, init) => globalThis.fetch(input, { ...(init ?? {}), credentials: "include" });
/** The time clock's own calls: what it shows on every page, and its buttons. */
const CLOCK_CALLS = new Set(["workforce.me.today", "workforce.me.clockIn", "workforce.me.clockOut", "workforce.me.startLunch", "workforce.me.endLunch"]);

const trpcClient = trpc.createClient({
  links: [
    // The time clock travels on its own: bundled with a page's other requests it had to wait for the slowest
    // one, and failed with them when one of them failed (2026-12-14).
    splitLink({
      condition: (op) => CLOCK_CALLS.has(op.path),
      true: httpLink({ url: "/api/trpc", transformer: superjson, fetch: withCookies }),
      false: httpBatchLink({ url: "/api/trpc", transformer: superjson, fetch: withCookies }),
    }),
  ],
});

createRoot(document.getElementById("root")!).render(
  <trpc.Provider client={trpcClient} queryClient={queryClient}>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </trpc.Provider>
);
