import type { Logger } from "./core/debug";
import { askExperiments, parseAnswer, type Answer } from "./core/experiments";

/** The last answer, so that a page can use it before (or without) a new one. */
export const EXPERIMENTS_KEY = "loookin_experiments";
/** How long `ready()` waits at most, unless told otherwise. */
const READY_MS = 500;
/**
 * An answer older than this is not used: a browser that cannot reach Loookin
 * (a blocker, a network that filters it) must not keep a flag on forever.
 */
export const MAX_AGE_MS = 7 * 24 * 3600 * 1000;

/** `ready()`'s options; a number is the timeout. */
export type ReadyOptions = number | { timeout?: number; fresh?: boolean };

export interface ExperimentsConfig {
  origin: string;
  key: string;
  log: Logger;
  /** Queues `experiment_viewed`; calls `accepted` once the server stored it. */
  report(experiment: string, variant: string, accepted: () => void): void;
}

interface Known {
  /** The identity the answer belongs to; no other one may use it. */
  who: string;
  answer: Answer;
  /** When the answer came (ms). */
  at: number;
  /** Experiments whose exposure the server has accepted. */
  seen: string[];
}

function read(who: string): Known | undefined {
  try {
    const stored = JSON.parse(localStorage.getItem(EXPERIMENTS_KEY)!);
    const answer = parseAnswer(stored?.answer);
    const at = Number(stored.at);
    if (answer && stored.who === who && Math.abs(Date.now() - at) < MAX_AGE_MS) return { who, answer, at, seen: Array.isArray(stored.seen) ? stored.seen : [] };
  } catch {
    // storage is blocked or holds something else: nothing is known yet
  }
  return undefined;
}

/** Without storage the answer lasts as long as the page. */
function write(known: Known) {
  try {
    localStorage.setItem(EXPERIMENTS_KEY, JSON.stringify(known));
  } catch {
    // storage is blocked or full
  }
}

export function forgetExperiments() {
  try {
    localStorage.removeItem(EXPERIMENTS_KEY);
  } catch {
    // storage is blocked: there was nothing to remove
  }
}

export type Experiments = ReturnType<typeof startExperiments>;

/**
 * Feature flags and A/B test variants of the identified user. Reading is
 * instant, from the last known answer; the network only refreshes it.
 */
export function startExperiments({ origin, key, log, report }: ExperimentsConfig) {
  let identity: { user?: string; company?: string } | undefined;
  let known: Known | undefined;
  /** The request on its way for the current identity. */
  let asking: Promise<void> | undefined;
  /** Exposures reported on this page, so that repeated renders send one event. */
  const reported = new Set<string>();
  /** The answer, while it is not too old to use (a page can stay open for weeks). A clock that was ahead when it came does not make it last longer. */
  const current = () => (known && Math.abs(Date.now() - known.at) < MAX_AGE_MS ? known : undefined);

  function ask(who: string) {
    const mine: Promise<void> = askExperiments(origin, key, identity!).then((answer) => {
      if (asking !== mine) return; // the identity has changed meanwhile
      asking = undefined;
      if (answer) {
        known = { who, answer, at: Date.now(), seen: (known?.seen ?? []).filter((code) => answer.measure.includes(code)) };
        write(known);
        log("experiments", answer);
      } else if (answer === null) {
        known = undefined;
        forgetExperiments();
        log("experiments: the server refused the key or this page's origin");
      } else log("experiments: no answer, the last known one stays");
    });
    asking = mine;
  }

  /** Asks again when the answer is older than the server allows. */
  function refresh() {
    if (!identity || asking) return;
    const age = known ? Date.now() - known.at : NaN;
    // A negative age means the clock moved back.
    if (!(age >= 0 && age < known!.answer.ttl * 1000)) ask(JSON.stringify(identity));
  }

  return {
    refresh,
    identify(user?: string, company?: string) {
      identity = { user, company };
      known = read(JSON.stringify(identity));
      asking = undefined;
      reported.clear();
      refresh();
    },
    /** Logout and opt-out: today's version from now on. */
    forget() {
      identity = known = asking = undefined;
      forgetExperiments();
    },
    /**
     * With a stored answer there is nothing to wait for: it is used at once
     * and the new one, already asked for, serves from the next page load.
     * `fresh` waits for the request on its way anyway (there is none while
     * the stored answer is within the time the server gave it).
     */
    async ready(wait?: ReadyOptions): Promise<void> {
      const { timeout = READY_MS, fresh = false } = typeof wait === "number" ? { timeout: wait } : wait || {};
      if (!fresh && current()) return;
      const answered = async () => {
        while (asking) await asking; // a new identity asks anew
      };
      await Promise.race([answered(), new Promise((resolve) => setTimeout(resolve, timeout))]);
    },
    isEnabled: (flag: string): boolean => !!current()?.answer.flags.includes(flag),
    getVariant(experiment: string): string | undefined {
      const mine = current();
      const variant = mine?.answer.variants[experiment];
      if (typeof variant !== "string") return undefined; // also for names every object has, such as "constructor"
      if (mine!.answer.measure.includes(experiment) && !mine!.seen.includes(experiment) && !reported.has(experiment)) {
        reported.add(experiment);
        const { who } = mine!;
        report(experiment, variant, () => {
          if (known?.who !== who || known.seen.includes(experiment)) return;
          known.seen.push(experiment);
          write(known);
        });
      }
      return variant;
    },
  };
}
