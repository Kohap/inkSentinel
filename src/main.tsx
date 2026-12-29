import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "@fontsource/geist/400.css";
import "@fontsource/geist/500.css";
import "@fontsource/geist/600.css";
import "@fontsource/jetbrains-mono/500.css";
import "@fontsource/sora/600.css";
import "./theme.css";

const queryClient = new QueryClient({
  defaultOptions: {
    // Emergency stabilization: default 3 retries multiplied a slow
    // board into a minute of "Updating" then failure. One bounded
    // retry; every loading state then resolves or errors actionably.
    queries: { retry: 1, retryDelay: 700 },
    mutations: { retry: 0 },
  },
});

const rootEl = document.querySelector<HTMLElement>("[data-generated-space-root]");
if (!rootEl) {
  throw new Error("missing generated space root element");
}

createRoot(rootEl).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <div className="hatch-space-root" data-hatch-space-root>
        <App />
      </div>
    </QueryClientProvider>
  </StrictMode>,
);
