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
 *
 * A browser sends the key in the body, so it needs no preflight request; a
 * server key is accepted in the header only (`fromServer`). A server asks for
 * many people, so an identity Loookin cannot take is an answer (nothing), not
 * an outage that would stop the questions for everyone else.
 */
export async function askExperiments(origin: string, key: string, identity: { user?: string; company?: string }, fromServer = false): Promise<Answer | null | undefined> {
  const answer = await post(`${origin}/api/sdk/experiments`, fromServer ? key : undefined, JSON.stringify({ key: fromServer ? undefined : key, identity }), false, REQUEST_TIMEOUT_MS);
  const status = answer?.res.status;
  // A firewall's or a proxy's page says nothing about the key: only the API's own refusal counts.
  if ((status === 401 || status === 403) && typeof answer!.json?.error === "string") return null;
  if (fromServer && (status === 400 || status === 413)) return { flags: [], variants: {}, measure: [], ttl: DEFAULT_TTL_SECONDS };
  return answer?.res.ok ? parseAnswer(answer.json?.data) : undefined;
}
