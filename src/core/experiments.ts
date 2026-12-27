import { post } from "./transport";

/** What one identity gets right now. Whatever is not in it is today's version. */
export interface Answer {
  /** Codes of the flags that are on. */
  flags: string[];
  /** Assigned variant by experiment code. */
  variants: Record<string, string>;
  /** Codes of the experiments whose exposure the server wants reported. */
  measure: string[];
  /** For how many seconds the answer needs no refresh. */
  ttl: number;
}

const REQUEST_TIMEOUT_MS = 5000;
const DEFAULT_TTL_SECONDS = 60;

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((v) => typeof v === "string");

/** The answer when it has the endpoint's own shape: a login page or a proxy answers 200 too. */
export function parseAnswer(data: any): Answer | undefined {
  if (!strings(data?.flags) || !strings(data.measure)) return undefined;
  const { flags, variants, measure, ttl } = data;
  if (!variants || typeof variants !== "object" || !strings(Object.values(variants))) return undefined;
  return { flags, variants, measure, ttl: ttl > 0 ? ttl : DEFAULT_TTL_SECONDS };
}

/**
 * Asks what the identity gets. `undefined`: Loookin did not answer, keep the
 * last known answer. `null`: the key or the origin is refused, forget it, or
 * a revoked key would keep its flags on forever. Never rejects.
 */
export async function askExperiments(origin: string, key: string, identity: { user?: string; company?: string }): Promise<Answer | null | undefined> {
  // The key travels in the body, so the browser needs no preflight request.
  const answer = await post(`${origin}/api/sdk/experiments`, undefined, JSON.stringify({ key, identity }), false, REQUEST_TIMEOUT_MS);
  const status = answer?.res.status;
  if (status === 401 || status === 403) return null;
  return answer?.res.ok ? parseAnswer(answer.json?.data) : undefined;
}
