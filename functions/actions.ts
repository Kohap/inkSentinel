// Cloudflare Pages Function: POST /actions
// Same wire contract as the Muse Space: { action, args } in,
// { result } or { error } out. Same-origin only by design — no CORS
// headers are emitted, so other sites cannot call this from a
// browser. Secrets live in Pages environment secrets (see DEPLOY.md).

import { dispatch } from "./_lib/handlers";
import type { Env } from "./_lib/supabase";

interface PagesContext {
  request: Request;
  env: Env;
}

const MAX_BODY_BYTES = 64 * 1024;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

export async function onRequestPost(context: PagesContext): Promise<Response> {
  const { request, env } = context;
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
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) {
      return json({ error: "Request too large." }, 413);
    }
    payload = JSON.parse(text) as { action?: unknown; args?: unknown };
  } catch {
    return json({ error: "Expected a JSON request." }, 400);
  }
  const action = typeof payload.action === "string" ? payload.action : "";
  const args =
    payload.args && typeof payload.args === "object" && !Array.isArray(payload.args)
      ? (payload.args as Record<string, unknown>)
      : {};
  if (!action) return json({ error: "Missing action." }, 400);
  try {
    const result = await dispatch(env, action, args);
    return json({ result });
  } catch (error) {
    // Handler errors are written for users; never leak stack traces
    // or configuration values.
    const message =
      error instanceof Error && error.message
        ? error.message
        : "Something went wrong. Try again.";
    const status = message.startsWith("Unknown action") ? 404 : 400;
    return json({ error: message }, status);
  }
}

export function onRequestGet(): Response {
  return json({ error: "Use POST." }, 405);
}
