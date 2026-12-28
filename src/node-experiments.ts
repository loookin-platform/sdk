import type { Logger } from "./core/debug";
import { askExperiments, type Answer } from "./core/experiments";

/** Identities whose answers stay in memory; the one asked about longest ago goes first. */
export const MAX_IDENTITIES = 10_000;
/** How long one call waits for the answer at most, unless told otherwise. */
const WAIT_MS = 500;
/** After a failure or a wait in vain nobody asks or waits for this long, so an outage does not slow every call down. */
export const PAUSE_MS = 10_000;
/**
 * An answer past its ttl but younger than this serves at once while the new
 * one is fetched for the next call. An older one waits for the new answer.
 */
export const STALE_MS = 600_000;
/** An exposure that was queued but not stored (sending went off meanwhile) is reported again after this long. */
export const REPORT_AGAIN_MS = 600_000;

export interface Identity {
  user?: string;
  company?: string;
}

export interface NodeExperimentsConfig {
  origin: string;
  key: string;
  log: Logger;
  timeout?: number;
  /** Queues `experiment_viewed`; false when it could not be queued. `stored` is called once the server has it. */
  report(identity: Identity, experiment: string, variant: string, stored: () => void): boolean;
}

interface Known {
  answer?: Answer;
  /** When the answer came (ms). */
  at: number;
  /** The request on its way. */
  asking?: Promise<void>;
  /** Per experiment, when its exposure may be reported again (ms): never once the server has it. */
  reported: Map<string, number>;
}

/**
 * Feature flags and variants for a server, which answers for many people at
 * once. Answers live in memory only. Nothing here rejects.
 */
export function createExperiments({ origin, key, log, timeout = WAIT_MS, report }: NodeExperimentsConfig) {
  const known = new Map<string, Known>();
  let pausedUntil = 0;
  let stopped = false;
  /** Requests on their way. */
  const flying = new Set<Promise<void>>();
  const pause = () => (pausedUntil = Date.now() + PAUSE_MS);
  /** Resolves after `ms` at the latest; the timer never keeps the process alive and is gone once `work` is done. */
  const within = (work: Promise<unknown>, ms: number, late?: () => void) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<void>((resolve) => {
      timer = setTimeout(() => resolve(void late?.()), ms);
      (timer as { unref?: () => void }).unref?.();
    });
    return Promise.race([work, waited]).then(() => clearTimeout(timer));
  };

  async function ask(who: string, identity: Identity, mine: Known) {
    const answer = await askExperiments(origin, key, identity, true);
    mine.asking = undefined;
    if (answer) {
      mine.answer = answer;
      mine.at = Date.now();
      pausedUntil = 0; // Loookin answers again
      return;
    }
    if (!mine.answer && known.get(who) === mine) known.delete(who);
    pause();
    if (answer === null) {
      // A revoked key must not keep its flags on, for anyone.
      mine.answer = undefined;
      known.clear();
      log("experiments: the server refused the key");
    } else log("experiments: no answer, the last known ones stay");
  }

  /** What is known about the identity, refreshed when it is too old. */
  async function lookup(identity: Identity): Promise<Known | undefined> {
    const who = JSON.stringify([identity.user, identity.company]);
    let mine = known.get(who);
    const now = Date.now();
    const age = mine?.answer ? now - mine.at : NaN;
    // A negative age means the clock moved back.
    if (age >= 0 && age < mine!.answer!.ttl * 1000) return mine;
    if (stopped || now < pausedUntil) return mine;
    if (!mine?.asking) {
      mine ??= { at: 0, reported: new Map() };
      known.delete(who);
      known.set(who, mine); // the newest question goes last
      if (known.size > MAX_IDENTITIES) known.delete(known.keys().next().value!);
      // Nobody may be waiting for it (see below), so it must not end as an unhandled rejection.
      const asked = mine;
      const asking = ask(who, identity, mine).catch(() => void (asked.asking = undefined));
      mine.asking = asking;
      flying.add(asking);
      // An answer that does not come in time pauses everyone, whether or not this call waits for it.
      const waited = within(asking, timeout, pause).then(() => void flying.delete(asking));
      // A request never waits for an answer the process already has.
      if (!(age < STALE_MS)) await waited;
      return mine;
    }
    if (!(age < STALE_MS)) await within(mine.asking, timeout, pause);
    return mine;
  }

  return {
    async isEnabled(flag: string, identity: Identity): Promise<boolean> {
      return !!(await lookup(identity))?.answer?.flags.includes(flag);
    },
    async getVariant(experiment: string, identity: Identity): Promise<string | undefined> {
      const mine = await lookup(identity);
      const variant = mine?.answer?.variants[experiment];
      if (typeof variant !== "string") return undefined; // also for names every object has, such as "constructor"
      const { reported } = mine!;
      if (mine!.answer!.measure.includes(experiment) && !(Date.now() < (reported.get(experiment) ?? 0))) {
        // While sending is off nothing is queued, so the next call reports it.
        if (report(identity, experiment, variant, () => reported.set(experiment, Infinity))) reported.set(experiment, Date.now() + REPORT_AGAIN_MS);
      }
      return variant;
    },
    /** Resolves once no request is on its way, after `timeout` ms at the latest: a function that ends must not leave one behind. */
    settled: (): Promise<void> => within(Promise.all(flying), timeout),
    /** No more requests; what is known keeps answering while the server finishes its work. */
    stop() {
      stopped = true;
    },
  };
}
