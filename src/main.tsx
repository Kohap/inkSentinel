import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { PrivyProvider } from "@privy-io/react-auth";
import "@fontsource/geist/400.css";
import "@fontsource/geist/500.css";
import "@fontsource/geist/600.css";
import "@fontsource/jetbrains-mono/500.css";
import "@fontsource/sora/600.css";
import "./theme.css";

const queryClient = new QueryClient();

const rootEl = document.querySelector<HTMLElement>("[data-generated-space-root]");
if (!rootEl) {
  throw new Error("missing generated space root element");
}

createRoot(rootEl).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <div className="hatch-space-root" data-hatch-space-root>
        <PrivyProvider appId="cmy2swlfr00wy0gjs0oxfizzs" config={{loginMethods:["wallet","email"],embeddedWallets:{ethereum:{createOnLogin:"off"}}}}><App /></PrivyProvider>
      </div>
    </QueryClientProvider>
  </StrictMode>,
);
