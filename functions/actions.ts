// Cloudflare Pages Function: POST /actions
// Same wire contract as the Muse Space: { action, args } in,
// { result } or { error } out. No CORS headers are emitted and a
// present Origin must match the request host, so other sites
// cannot call this from a browser. Secrets live in Pages
// environment secrets (see DEPLOY.md).

import { dispatch } from "./_lib/handlers";
import type { Env } from "./_lib/supabase";

interface PagesContext {
  request: Request;
  env: Env;
}

const MAX_BODY_BYTES = 64 * 1024;

// Handler errors written for users. Anything else (database,
// config, runtime TypeErrors) is replaced with a generic message
// so internals never reach unauthenticated callers.
const SAFE_ERROR_PREFIXES = [
  "Unknown action",
  "Too many requests",
  "Sign in to use",
  "Not authorized",
  "Enter a valid EVM contract address",
  "Enter a valid EVM wallet address",
  "Eligibility check unavailable",
  "Invalid sign-in",
  "Account setup failed",
  "Account deletion failed",
  "That launch is not in the current snapshot",
  "That rule no longer exists",
  "Choose at least one condition",
  "Watchlist limit reached",
  "Alert rule limit reached",
  "Unknown token action",
  "Token utility is disabled",
  "Token registry is not available",
  "Token registry revision conflict",
  "Inactive or invalid token policy",
  "Database request failed",
  // Wallet-link, Pro workspace and launch-admin user errors: exact
  // safe messages written for the account holder, never internals.
  "Link request expired",
  "Signature did not match that wallet",
  "That wallet is already linked to another account",
  "Unknown Pro action",
  "InkSentinel Pro is not active for this account",
  "Pro check unavailable",
  "Name must be 1 to 48 characters",
  "Risk floor must be a whole number",
  "Liquidity drop must be a whole number",
  "Unknown item",
  "That name is already used here",
  "Preset limit reached",
  "Pick a signal filter",
  "Unknown preset",
  "Alert limit reached",
  "Watchlist limit reached",
  "Unknown watchlist",
  "Watchlist is full",
  "Fresh admin confirmation required",
  "Sign in again to confirm",
  "Burns are not approved to open",
  "Monthly fallback is not approved to open",
  "Contract change is not approved",
  "Unknown launch action",
  "Launch configuration change rejected",
  "That launch is not in the current Hookit snapshot",
];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "strict-transport-security": "max-age=31536000; includeSubDomains",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
      "cross-origin-resource-policy": "same-origin",
    },
  });
}

export async function onRequestPost(context: PagesContext): Promise<Response> {
  const { request, env } = context;
  // Browser calls must be same-origin. Non-browser clients send no
  // Origin and use the public actions as before; private actions
  // still require the session token in the body.
  const origin = request.headers.get("origin");
  if (origin) {
    let originHost = "";
    try { originHost = new URL(origin).host; } catch { /* reject below */ }
    if (!originHost || originHost !== new URL(request.url).host) {
      return json({ error: "Cross-origin requests are not allowed." }, 403);
    }
  }
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return json({ error: "Expected a JSON request." }, 415);
  }
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > MAX_BODY_BYTES) {
    return json({ error: "Request too large." }, 413);
  }
  let payload: { action?: unknown; args?: unknown };
  try {
    // Stream with a hard cap: request.text() buffered the whole
    // body before measuring, so chunked bodies without a declared
    // length were bounded only by the platform limit.
    const reader = request.body?.getReader();
    if (!reader) return json({ error: "Expected a JSON request." }, 400);
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => { /* already closed */ });
        return json({ error: "Request too large." }, 413);
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    payload = JSON.parse(new TextDecoder().decode(bytes)) as
      { action?: unknown; args?: unknown };
  } catch {
    return json({ error: "Expected a JSON request." }, 400);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    return json({ error: "Expected a JSON request." }, 400);
  const action = typeof payload.action === "string" ? payload.action : "";
  const args =
    payload.args && typeof payload.args === "object" && !Array.isArray(payload.args)
      ? (payload.args as Record<string, unknown>)
      : {};
  if (!action || action.length > 64) return json({ error: "Missing action." }, 400);
  // Cloudflare sets cf-connecting-ip at the edge; it cannot be
  // spoofed through the CDN. Absent (local dev) = shared bucket.
  const clientIp = request.headers.get("cf-connecting-ip") ?? undefined;
  try {
    const result = await dispatch(env, action, args, { clientIp });
    return json({ result });
  } catch (error) {
    const raw = error instanceof Error ? error.message : "";
    // Structured server log: action name and error class only.
    // Never args, session tokens or upstream bodies.
    console.error(JSON.stringify({
      event: "action_error", action,
      error: error instanceof Error ? error.name : "unknown",
      safe: SAFE_ERROR_PREFIXES.some((prefix) => raw.startsWith(prefix)),
    }));
    const safe = SAFE_ERROR_PREFIXES.some((prefix) => raw.startsWith(prefix));
    const message = safe ? raw : "Something went wrong. Try again.";
    const status = message.startsWith("Unknown action") ? 404
      : message.startsWith("Too many requests") ? 429
      : message.startsWith("Not authorized") ? 403
      : safe ? 400 : 500;
    return json({ error: message }, status);
  }
}

export function onRequestGet(): Response {
  return json({ error: "Use POST." }, 405);
}
