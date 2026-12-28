import type { Logger } from "./core/debug";
import { askExperiments, type Answer } from "./core/experiments";

/** Identities whose answers stay in memory; the one asked about longest ago goes first. */
export const MAX_IDENTITIES = 10_000;
/** How long one call waits for the answer at most, unless told otherwise. */
const WAIT_MS = 500;
/** After a failure or a wait in vain nobody asks or waits for this long, so an outage does not slow every call down. */
export const PAUSE_MS = 10_000;

export interface Identity {
  user?: string;
  company?: string;
}

export interface NodeExperimentsConfig {
  origin: string;
  key: string;
  log: Logger;
  timeout?: number;
  /** Queues `experiment_viewed`. */
  report(identity: Identity, experiment: string, variant: string): void;
}

interface Known {
  answer?: Answer;
  /** When the answer came (ms). */
  at: number;
  /** The request on its way. */
  asking?: Promise<void>;
  /** Experiments whose exposure this process has reported. */
  reported: Set<string>;
}

/**
 * Feature flags and variants for a server, which answers for many people at
 * once. Answers live in memory only. Nothing here rejects.
 */
export function createExperiments({ origin, key, log, timeout = WAIT_MS, report }: NodeExperimentsConfig) {
  const known = new Map<string, Known>();
  let pausedUntil = 0;
  let stopped = false;
  const pause = () => (pausedUntil = Date.now() + PAUSE_MS);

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
      mine ??= { at: 0, reported: new Set() };
      known.delete(who);
      known.set(who, mine); // the newest question goes last
      if (known.size > MAX_IDENTITIES) known.delete(known.keys().next().value!);
      mine.asking = ask(who, identity, mine);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([mine.asking, new Promise<void>((resolve) => (timer = setTimeout(() => resolve(void pause()), timeout)))]);
    clearTimeout(timer);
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
      if (mine!.answer!.measure.includes(experiment) && !mine!.reported.has(experiment)) {
        mine!.reported.add(experiment);
        report(identity, experiment, variant);
      }
      return variant;
    },
    /** No more requests; what is known keeps answering while the server finishes its work. */
    stop() {
      stopped = true;
    },
  };
}
