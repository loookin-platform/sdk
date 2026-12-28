import type { Rejection, SendResult, Throttled } from "./types";

const list = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);

/** A server that accepts the request and never answers must not block the queue. */
export const TIMEOUT_MS = 15_000;
/** No answer may put events on hold for longer than this. */
export const MAX_WAIT_SECONDS = 3600;

/** A delay the server asked for, capped; undefined when it is not a positive number. */
export function waitSeconds(value: unknown): number | undefined {
  const seconds = Number(value);
  return seconds > 0 ? Math.min(seconds, MAX_WAIT_SECONDS) : undefined;
}

/**
 * One POST with the key, or without any header of its own when `key` is not
 * given (a request the browser sends without a preflight). Never throws: a
 * network error, a refused redirect and a timeout (also while reading the
 * body) resolve to `undefined`; a body that is not JSON is `null`. Shared by events, surveys and experiments.
 */
export async function post(url: string, key: string | undefined, body: string, keepalive: boolean, timeout = TIMEOUT_MS): Promise<{ res: Response; json: any } | undefined> {
  try {
    const res = await fetch(url, {
      method: "POST",
      keepalive,
      credentials: "omit",
      // The key and the body must not follow a redirect, for example to a login page.
      redirect: "error",
      signal: AbortSignal.timeout?.(timeout),
      headers: key ? { Authorization: `Bearer ${key}`, "Content-Type": "application/json" } : undefined,
      body,
    });
    return { res, json: await res.json().catch(() => null) };
  } catch {
    return undefined;
  }
}

/**
 * Sends one batch and reduces the answer to what the queue has to do next.
 * Never throws: a failed request, one that timed out, a 2xx answer that is
 * not the ingest's own and a 401 or 403 that is not (a firewall's page) are
 * `retry` results.
 */
export async function send(url: string, key: string, body: string, keepalive: boolean): Promise<SendResult> {
  const answer = await post(url, key, body, keepalive);
  if (!answer) return { kind: "retry", status: 0 };
  const { res, json } = answer;
  const status = res.status;
  if (res.ok) {
    // A dry run answers 200 with the preview under `data.would`.
    const data = json?.data;
    const result = data?.would ?? data;
    // A login wall or a proxy page answers 2xx too: only the ingest's own shape counts.
    if (typeof result?.accepted !== "number") return { kind: "retry", status };
    return {
      kind: "ok",
      accepted: result.accepted,
      errors: list<Rejection>(result.errors),
      throttled: list<Throttled>(result.throttled),
      dryRun: data.dryRun === true,
    };
  }

  const own = typeof json?.error === "string";
  const error = own ? json.error : String(status);
  const retryAfter = waitSeconds(res.headers.get("Retry-After"));
  // A used-up quota is a 429 too, but waiting a few seconds will not help.
  if (error === "quota_exceeded") return { kind: "disable", status, error, retryAfter };
  if (status === 401 || status === 403) {
    // A firewall or a proxy refuses with a page of its own: that says nothing about the key.
    return own ? { kind: "disable", status, error } : { kind: "retry", status };
  }
  if (status === 429 || status >= 500) return { kind: "retry", status, retryAfter };
  return { kind: "drop", status, error };
}
