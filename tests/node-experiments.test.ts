// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient } from "../src/node";
import { MAX_IDENTITIES, PAUSE_MS, REPORT_AGAIN_MS, STALE_MS } from "../src/node-experiments";
import { accepted, experimentCalls, experimentsAnswer, failure, gate, mockExperiments, mockFetch } from "./helpers";

const options = { workspace: "acme", key: "ins_secret" };
const anna = { user: "anna", company: "c1" };
const on = (...flags: string[]) => experimentsAnswer({ flags });
const checkout = (measure = true) => experimentsAnswer({ variants: { checkout: "one-page" }, measure: measure ? ["checkout"] : [] });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-03-01T10:00:00.000Z"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("asking", () => {
  it("sends the key in the header and the identity in the body", async () => {
    mockFetch();
    mockExperiments(() => on("dark-mode"));
    const client = createClient(options);
    expect(await client.isEnabled("dark-mode", anna)).toBe(true);
    expect(await client.isEnabled("other", anna)).toBe(false);
    expect(experimentCalls).toHaveLength(1);
    expect(experimentCalls[0]!.url).toBe("https://acme.loookin.com/api/sdk/experiments");
    expect(experimentCalls[0]!.init.headers).toMatchObject({ Authorization: "Bearer ins_secret" });
    expect(experimentCalls[0]!.body).toEqual({ identity: anna });
  });

  it("shares one request between calls at once and asks again after the ttl", async () => {
    mockFetch();
    mockExperiments((_, n) => (n === 1 ? on("a") : on("b")));
    const client = createClient(options);
    expect(await Promise.all([client.isEnabled("a", anna), client.isEnabled("a", { ...anna }), client.getVariant("x", anna)])).toEqual([true, true, undefined]);
    vi.advanceTimersByTime(59_999);
    expect(await client.isEnabled("a", anna)).toBe(true);
    expect(experimentCalls).toHaveLength(1);
    vi.advanceTimersByTime(1);
    // Past the ttl the last answer serves at once; the new one is for the next call.
    expect(await client.isEnabled("a", anna)).toBe(true);
    expect(experimentCalls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(0);
    expect([await client.isEnabled("a", anna), await client.isEnabled("b", anna)]).toEqual([false, true]);
    expect(experimentCalls).toHaveLength(2);
  });

  it("an answer too old to serve waits for the new one", async () => {
    mockFetch();
    mockExperiments((_, n) => (n === 1 ? on("a") : on("b")));
    const client = createClient(options);
    await client.isEnabled("a", anna);
    vi.advanceTimersByTime(STALE_MS);
    expect([await client.isEnabled("a", anna), await client.isEnabled("b", anna)]).toEqual([false, true]);
    expect(experimentCalls).toHaveLength(2);
  });

  it("never gives one person the answer of another", async () => {
    mockFetch();
    mockExperiments((call) => (call.body.identity.user === "anna" ? on("a") : on()));
    const client = createClient(options);
    expect(await Promise.all([client.isEnabled("a", anna), client.isEnabled("a", { user: "ben", company: "c1" }), client.isEnabled("a", { company: "anna" })])).toEqual([true, false, false]);
    expect(experimentCalls).toHaveLength(3);
  });

  it("without a usable identity, key or workspace: today's version, no request", async () => {
    mockFetch();
    const client = createClient(options);
    for (const who of [undefined, null, {}, { user: "  " }, "anna"]) {
      expect(await client.isEnabled("a", who as never)).toBe(false);
      expect(await client.getVariant("a", who as never)).toBeUndefined();
    }
    expect(await createClient(undefined as never).isEnabled("a", anna)).toBe(false);
    expect(experimentCalls).toHaveLength(0);
  });

  it("forgets the oldest identity above the limit", async () => {
    mockFetch();
    const client = createClient(options);
    for (let i = 0; i <= MAX_IDENTITIES; i++) await client.isEnabled("a", { user: `u${i}` });
    await client.isEnabled("a", { user: "u1" });
    expect(experimentCalls).toHaveLength(MAX_IDENTITIES + 1);
    await client.isEnabled("a", { user: "u0" });
    expect(experimentCalls).toHaveLength(MAX_IDENTITIES + 2);
  });
});

describe("when Loookin does not answer", () => {
  it("waits 500 ms or experimentsTimeout, leaves no timer and uses the late answer next time", async () => {
    for (const [timeout, wait] of [[undefined, 500], [50, 50]] as const) {
      mockFetch();
      const late = gate();
      mockExperiments(() => late.answer);
      const client = createClient({ ...options, experimentsTimeout: timeout });
      const timers = vi.getTimerCount();
      let result: boolean | undefined;
      void client.isEnabled("a", anna).then((r) => (result = r));
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(result).toBe(false);
      expect(vi.getTimerCount()).toBe(timers);
      late.open(on("a"));
      await vi.advanceTimersByTimeAsync(0);
      expect(await client.isEnabled("a", anna)).toBe(true);
      expect(experimentCalls).toHaveLength(1);
    }
  });

  it("a hanging connection holds up one wait, not every call, and the late answer ends the pause", async () => {
    mockFetch();
    const late = gate();
    mockExperiments((_, n) => (n === 1 ? on("a") : n === 2 ? late.answer : on("b")));
    const client = createClient(options);
    await client.isEnabled("a", anna);
    vi.advanceTimersByTime(STALE_MS);
    const slow = client.isEnabled("a", anna);
    await vi.advanceTimersByTimeAsync(500);
    expect(await slow).toBe(true);
    // The clock stands still: these return without waiting.
    expect(await client.isEnabled("a", anna)).toBe(true);
    expect(await client.isEnabled("b", { user: "ben" })).toBe(false);
    expect(experimentCalls).toHaveLength(2);
    late.open(on());
    await vi.advanceTimersByTimeAsync(0);
    expect(await client.isEnabled("a", anna)).toBe(false);
    expect(await client.isEnabled("b", { user: "ben" })).toBe(true);
  });

  it("a refresh that does not answer in time pauses everyone, though nobody waited for it", async () => {
    mockFetch();
    mockExperiments((_, n) => (n === 1 ? on("a") : gate().answer));
    const client = createClient(options);
    await client.isEnabled("a", anna);
    vi.advanceTimersByTime(60_000);
    expect(await client.isEnabled("a", anna)).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(await client.isEnabled("a", { user: "new" })).toBe(false);
    expect(experimentCalls).toHaveLength(2);
  });

  it("flush() waits for flags on their way, for the timeout at most", async () => {
    mockFetch();
    const late = gate();
    mockExperiments((_, n) => (n === 1 ? on("a") : late.answer));
    const client = createClient(options);
    await client.isEnabled("a", anna);
    vi.advanceTimersByTime(60_000);
    await client.isEnabled("a", anna);
    let flushed = false;
    void client.flush().then(() => (flushed = true));
    await vi.advanceTimersByTimeAsync(100);
    expect(flushed).toBe(false);
    late.open(on());
    await vi.advanceTimersByTimeAsync(0);
    expect(flushed).toBe(true);
    expect(vi.getTimerCount()).toBe(1); // the queue's own interval
  });

  it("a hanging refresh of a known answer holds up nobody", async () => {
    mockFetch();
    const late = gate();
    mockExperiments((call, n) => (n === 1 ? on("a") : call.body.identity.user === "anna" ? late.answer : on("b")));
    const client = createClient(options);
    await client.isEnabled("a", anna);
    vi.advanceTimersByTime(60_000);
    // The clock stands still: nothing here waits for the request on its way.
    expect(await client.isEnabled("a", anna)).toBe(true);
    expect(await client.isEnabled("a", anna)).toBe(true);
    expect(await client.isEnabled("b", { user: "ben" })).toBe(true);
    expect(experimentCalls).toHaveLength(3);
    late.open(on());
    await vi.advanceTimersByTimeAsync(0);
    expect(await client.isEnabled("a", anna)).toBe(false);
  });

  it.each([
    ["a network error", () => Promise.reject(new Error("offline"))],
    ["503", () => failure(503, "unavailable")],
    ["429", () => failure(429, "rate_limited")],
    ["a login page", () => new Response("<html>", { status: 200 })],
  ])("%s keeps the last answer and asks nobody for a while", async (_, down) => {
    mockFetch();
    mockExperiments((__, n) => (n === 1 ? on("a") : n === 2 ? down() : on()));
    const client = createClient(options);
    await client.isEnabled("a", anna);
    vi.advanceTimersByTime(60_000);
    expect(await client.isEnabled("a", anna)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(await client.isEnabled("a", { user: "new" })).toBe(false);
    expect(await client.isEnabled("a", anna)).toBe(true);
    expect(experimentCalls).toHaveLength(2);
    vi.advanceTimersByTime(PAUSE_MS);
    expect(await client.isEnabled("a", anna)).toBe(true); // asks again; the answer is for the next call
    expect(experimentCalls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(0);
    expect(await client.isEnabled("a", anna)).toBe(false);
  });

  it("a refused key switches everyone to today's version", async () => {
    mockFetch();
    mockExperiments((_, n) => (n <= 2 ? on("a") : failure(n === 3 ? 401 : 403, "refused")));
    const client = createClient(options);
    await client.isEnabled("a", { user: "ben" });
    vi.advanceTimersByTime(30_000);
    await client.isEnabled("a", anna);
    vi.advanceTimersByTime(30_000);
    await client.isEnabled("a", { user: "ben" }); // his last answer, once more; the refusal comes behind it
    await vi.advanceTimersByTimeAsync(0);
    expect(await client.isEnabled("a", { user: "ben" })).toBe(false);
    expect(await client.isEnabled("a", anna)).toBe(false); // hers was still fresh
    expect(experimentCalls).toHaveLength(3);
  });

  it("an identity the server cannot take does not switch flags off for others", async () => {
    mockFetch();
    mockExperiments((call) => (call.body.identity.user === "bad" ? failure(400, "invalid_body") : on("a")));
    const client = createClient(options);
    expect(await client.isEnabled("a", { user: "bad" })).toBe(false);
    expect(await client.isEnabled("a", anna)).toBe(true);
    await client.isEnabled("a", { user: "bad" });
    expect(experimentCalls).toHaveLength(2);
  });
});

describe("getVariant", () => {
  it("reports the view once per person, also after a refresh", async () => {
    const events = mockFetch();
    mockExperiments(() => checkout());
    const client = createClient(options);
    for (let i = 0; i < 3; i++) {
      expect(await client.getVariant("checkout", anna)).toBe("one-page");
      vi.advanceTimersByTime(60_000);
    }
    await client.getVariant("checkout", { user: "ben" });
    await client.flush();
    const sent = events.flatMap((c) => c.events);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({ event: "experiment_viewed", ...anna, context: { platform: "server" }, properties: { experiment: "checkout", variant: "one-page" } });
    expect(sent[1]).toMatchObject({ user: "ben" });
    expect(sent[1]).not.toHaveProperty("company");
  });

  it("reports the view again when it could not be sent: sending was off, or went off with the view in the queue", async () => {
    const events = mockFetch((_, n) => (n === 1 ? failure(429, "quota_exceeded", { "Retry-After": "120" }) : accepted()));
    mockExperiments(() => checkout());
    const client = createClient(options);
    await client.getVariant("checkout", anna); // queued, then dropped with the queue
    await client.flush();
    await client.getVariant("checkout", { user: "ben" }); // sending is off: not queued at all
    await vi.advanceTimersByTimeAsync(120_000);
    await client.getVariant("checkout", { user: "ben" });
    await client.getVariant("checkout", anna); // hers counts as on its way for a while
    await client.flush();
    expect(events[1]!.events.map((e) => e.user)).toEqual(["ben"]);
    await vi.advanceTimersByTimeAsync(REPORT_AGAIN_MS);
    await client.getVariant("checkout", anna);
    await client.getVariant("checkout", { user: "ben" }); // the server has his: never again
    await client.flush();
    expect(events[2]!.events.map((e) => e.user)).toEqual(["anna"]);
  });

  it("does not report what the server does not measure, flags or unknown codes", async () => {
    const events = mockFetch();
    mockExperiments(() => checkout(false));
    const client = createClient(options);
    expect(await client.getVariant("checkout", anna)).toBe("one-page");
    expect(await client.getVariant("constructor", anna)).toBeUndefined();
    await client.isEnabled("checkout", anna);
    await client.flush();
    expect(events).toHaveLength(0);
  });
});

it("after shutdown answers from memory and makes no request", async () => {
  mockFetch();
  mockExperiments(() => on("a"));
  const client = createClient(options);
  await client.isEnabled("a", anna);
  await client.shutdown();
  vi.advanceTimersByTime(3_600_000);
  expect(await client.isEnabled("a", anna)).toBe(true);
  expect(await client.isEnabled("a", { user: "new" })).toBe(false);
  expect(experimentCalls).toHaveLength(1);
});
