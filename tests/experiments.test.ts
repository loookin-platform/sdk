// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { accepted, experimentCalls, experimentsAnswer, failure, gate, json, mockExperiments, mockFetch, silentServer } from "./helpers";
import { hidePage, loadSdk, setupPage, showPage } from "./page";
import { MAX_AGE_MS } from "../src/experiments";

const options = { workspace: "acme", key: "pub_abc", experiments: true };
const STORE = "loookin_experiments";
const on = (...flags: string[]) => experimentsAnswer({ flags });
const checkout = (measure = true) => experimentsAnswer({ variants: { checkout: "one-page" }, measure: measure ? ["checkout"] : [] });

setupPage();

/** A page load of an app that signs the user in right away. */
async function open(user = "u1", company?: string, extra = {}) {
  const loookin = await loadSdk();
  loookin.init({ ...options, ...extra });
  loookin.identify(user, { company });
  return loookin;
}

/** Runs the promise with the fake clock and says how long it took (ms). */
async function took(promise: Promise<unknown>) {
  const start = Date.now();
  let end: number | undefined;
  void promise.then(() => (end = Date.now()));
  for (let i = 0; i < 1000 && end === undefined; i++) await vi.advanceTimersByTimeAsync(i ? 10 : 0);
  return end! - start;
}

describe("asking", () => {
  it("asks once after identify, without anything that would cause a preflight", async () => {
    mockFetch();
    mockExperiments(() => on("dark-mode"));
    const loookin = await open("u1", "c1");
    expect(loookin.isEnabled("dark-mode")).toBe(false); // nothing is known yet
    expect(await took(loookin.ready())).toBe(0);

    expect(loookin.isEnabled("dark-mode")).toBe(true);
    expect(loookin.isEnabled("other")).toBe(false);
    expect(experimentCalls).toHaveLength(1);
    expect(experimentCalls[0]!.url).toBe("https://acme.loookin.com/api/sdk/experiments");
    expect(experimentCalls[0]!.body).toEqual({ key: "pub_abc", identity: { user: "u1", company: "c1" } });
    expect(experimentCalls[0]!.init.headers).toBeUndefined(); // the browser then sends text/plain
  });

  it("asks also when identify came before init", async () => {
    mockFetch();
    mockExperiments(() => on("dark-mode"));
    const loookin = await loadSdk();
    loookin.identify("u1");
    loookin.init(options);
    await took(loookin.ready());
    expect(loookin.isEnabled("dark-mode")).toBe(true);
  });

  it("does not ask or touch the storage unless it is turned on", async () => {
    mockFetch();
    const loookin = await open("u1", undefined, { experiments: undefined });
    expect(await took(loookin.ready())).toBe(0);
    expect(loookin.isEnabled("dark-mode")).toBe(false);
    expect(loookin.getVariant("checkout")).toBeUndefined();
    expect(experimentCalls).toHaveLength(0);
    expect(localStorage).toHaveLength(0);
  });

  it.each([false, true])("does not ask or wait before identify (anonymous: %s)", async (anonymous) => {
    mockFetch();
    const loookin = await loadSdk();
    loookin.init({ ...options, anonymous });
    expect(await took(loookin.ready())).toBe(0);
    expect(experimentCalls).toHaveLength(0);
  });

  it("asks again when the tab comes back, but only after the ttl", async () => {
    mockFetch();
    mockExperiments((_, n) => (n === 1 ? on("dark-mode") : on()));
    const loookin = await open();
    await vi.advanceTimersByTimeAsync(59_000);
    hidePage();
    showPage();
    expect(experimentCalls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    hidePage();
    showPage();
    await vi.advanceTimersByTimeAsync(0);
    expect(experimentCalls).toHaveLength(2);
    expect(loookin.isEnabled("dark-mode")).toBe(false); // an answer replaces the last one
  });

  it("keeps working when the event quota is used up", async () => {
    mockFetch(() => failure(429, "quota_exceeded"));
    mockExperiments((_, n) => (n === 1 ? on() : on("dark-mode")));
    const loookin = await open();
    loookin.track("draft_saved");
    await loookin.flush();
    await vi.advanceTimersByTimeAsync(60_000);
    showPage();
    await vi.advanceTimersByTimeAsync(0);
    expect(loookin.isEnabled("dark-mode")).toBe(true);
  });
});

describe("ready", () => {
  it("gives up after 500 ms, or after the time the app chose", async () => {
    silentServer();
    const loookin = await open();
    expect(await took(loookin.ready())).toBe(500);
    const other = await open();
    expect(await took(other.ready(200))).toBe(200);
    expect(other.isEnabled("dark-mode")).toBe(false);
  });

  it("waits for the user who is signed in now, not for the previous one", async () => {
    mockFetch();
    const first = gate();
    const second = gate();
    mockExperiments((_, n) => (n === 1 ? first.answer : second.answer));
    const loookin = await open("u1");
    const ready = loookin.ready();
    loookin.identify("u2");
    second.open(on("for-u2"));
    await vi.advanceTimersByTimeAsync(0);
    first.open(on("for-u1"));
    await took(ready);
    expect(loookin.isEnabled("for-u1")).toBe(false);
    expect(loookin.isEnabled("for-u2")).toBe(true);
  });
});

describe("the last known answer", () => {
  /** A visit that got `dark-mode`, then `wait` ms until the next one. */
  async function visited(wait = 0) {
    mockFetch();
    mockExperiments(() => on("dark-mode"));
    await took((await open("u1", "c1")).ready());
    await vi.advanceTimersByTimeAsync(wait);
  }

  it("ready() does not wait for the network when an answer is stored, unless asked for a fresh one", async () => {
    await visited(120_000);
    mockFetch();
    const late = gate();
    mockExperiments(() => late.answer);
    const loookin = await open("u1", "c1");
    expect(await took(loookin.ready())).toBe(0);
    expect(loookin.isEnabled("dark-mode")).toBe(true);
    expect(experimentCalls).toHaveLength(1); // the new answer is on its way
    await expect(loookin.ready(null as never)).resolves.toBeUndefined();
    expect(await took(loookin.ready({ fresh: true, timeout: 200 }))).toBe(200);
    late.open(on());
    await took(loookin.ready({ fresh: true }));
    expect(loookin.isEnabled("dark-mode")).toBe(false);
  });

  it("is not used once it is a week old, on the next page or on one left open", async () => {
    await visited(MAX_AGE_MS);
    silentServer();
    const next = await open("u1", "c1");
    expect(next.isEnabled("dark-mode")).toBe(false);
    expect(await took(next.ready())).toBe(500);

    localStorage.clear();
    mockFetch();
    mockExperiments((_, n) => (n === 1 ? on("dark-mode") : failure(503, "unavailable")));
    const open7 = await open("u1", "c1");
    await took(open7.ready());
    await vi.advanceTimersByTimeAsync(MAX_AGE_MS - 1);
    expect(open7.isEnabled("dark-mode")).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(open7.isEnabled("dark-mode")).toBe(false);
  });

  it("is not kept longer by a clock that was ahead, and survives a firewall's 403 page", async () => {
    await visited(60_000);
    mockFetch();
    mockExperiments(() => new Response("<html>Access denied</html>", { status: 403 }));
    const loookin = await open("u1", "c1");
    await vi.advanceTimersByTimeAsync(0);
    expect(loookin.isEnabled("dark-mode")).toBe(true); // not the API's own refusal

    const stored = JSON.parse(localStorage.getItem(STORE)!);
    localStorage.setItem(STORE, JSON.stringify({ ...stored, at: Date.now() + MAX_AGE_MS }));
    expect((await open("u1", "c1")).isEnabled("dark-mode")).toBe(false);
  });

  it("applies at once on the next page, with no request within the ttl", async () => {
    await visited(30_000);
    mockFetch();
    const loookin = await open("u1", "c1");
    expect(loookin.isEnabled("dark-mode")).toBe(true);
    expect(await took(loookin.ready())).toBe(0);
    expect(experimentCalls).toHaveLength(0);
  });

  it.each([
    ["a network error", () => Promise.reject(new TypeError("offline"))],
    ["429", () => failure(429, "rate_limited")],
    ["503", () => failure(503, "unavailable")],
    ["400", () => failure(400, "invalid_body")],
    ["a login page", () => new Response("<html>", { status: 200 })],
    ["another service's JSON", () => json(200, { data: { flags: "dark-mode" } })],
  ])("stays after %s, and nothing throws", async (_, answer) => {
    await visited(60_000);
    mockFetch();
    mockExperiments(answer);
    const loookin = await open("u1", "c1");
    await took(loookin.ready());
    expect(experimentCalls).toHaveLength(1);
    expect(loookin.isEnabled("dark-mode")).toBe(true);
    expect(localStorage.getItem(STORE)).toContain("dark-mode");
  });

  it.each([401, 403])("is forgotten after %i: a revoked key must not keep flags on", async (status) => {
    await visited(60_000);
    mockFetch();
    mockExperiments(() => failure(status, "refused"));
    const loookin = await open("u1", "c1");
    await took(loookin.ready());
    expect(loookin.isEnabled("dark-mode")).toBe(false);
    expect(localStorage.getItem(STORE)).toBeNull();
  });

  it.each([["u2", "c1"], ["u1", "c2"], ["u1", undefined]])("does not apply to another identity (%s, %s)", async (user, company) => {
    await visited();
    silentServer();
    const loookin = await open(user, company);
    expect(loookin.isEnabled("dark-mode")).toBe(false);
  });

  it.each(["reset", "stop"] as const)("is gone after %s, and a late answer does not bring it back", async (call) => {
    await visited(60_000);
    mockFetch();
    const late = gate();
    mockExperiments(() => late.answer);
    const loookin = await open("u1", "c1");
    loookin[call]();
    late.open(on("dark-mode"));
    await vi.advanceTimersByTimeAsync(0);
    expect(loookin.isEnabled("dark-mode")).toBe(false);
    expect(localStorage.getItem(STORE)).toBeNull();
    expect(await took(loookin.ready())).toBe(0);
  });

  it("is removed by stop also when this page never turned experiments on", async () => {
    await visited();
    (await loadSdk()).stop();
    expect(localStorage.getItem(STORE)).toBeNull();
  });

  it.each(["not json", "null", "[]", '{"who":1}', '{"who":"{\\"user\\":\\"u1\\"}","answer":{"flags":[1]}}'])("is ignored when the storage holds %s", async (text) => {
    localStorage.setItem(STORE, text);
    mockFetch();
    mockExperiments(() => on("dark-mode"));
    const loookin = await open();
    await took(loookin.ready());
    expect(loookin.isEnabled("dark-mode")).toBe(true);
  });

  it("lasts as long as the page when storage is blocked", async () => {
    for (const method of ["getItem", "setItem", "removeItem"] as const)
      vi.spyOn(Storage.prototype, method).mockImplementation(() => {
        throw new DOMException("blocked", "SecurityError");
      });
    mockFetch();
    mockExperiments(() => on("dark-mode"));
    const loookin = await open();
    await took(loookin.ready());
    expect(loookin.isEnabled("dark-mode")).toBe(true);
    loookin.stop();
    expect(loookin.isEnabled("dark-mode")).toBe(false);
  });
});

describe("getVariant", () => {
  it("returns the assigned variant and nothing for what the user does not have", async () => {
    mockFetch();
    mockExperiments(() => checkout());
    const loookin = await open();
    expect(loookin.getVariant("checkout")).toBeUndefined();
    await took(loookin.ready());
    expect(loookin.getVariant("checkout")).toBe("one-page");
    expect(loookin.getVariant("other")).toBeUndefined();
    expect(loookin.getVariant("constructor")).toBeUndefined();
    expect(loookin.getVariant("__proto__")).toBeUndefined();
  });

  it("reports the exposure once, however often the app renders", async () => {
    const calls = mockFetch();
    mockExperiments(() => checkout());
    const loookin = await open("u1", "c1");
    await took(loookin.ready());
    for (let i = 0; i < 50; i++) loookin.getVariant("checkout");
    await loookin.flush();
    const events = calls.flatMap((c) => c.events);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event: "experiment_viewed", user: "u1", company: "c1", properties: { experiment: "checkout", variant: "one-page" } });

    // The next page knows that the server has it, also after a new answer.
    await vi.advanceTimersByTimeAsync(60_000);
    const next = await open("u1", "c1");
    await took(next.ready());
    expect(next.getVariant("checkout")).toBe("one-page");
    await next.flush();
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["refused", () => accepted({ errors: [{ index: 0, reason: "unknown_event" }] })],
    ["only checked in a dry run", () => json(200, { data: { dryRun: true, would: { accepted: 1, errors: [], throttled: [] } } })],
  ])("reports it again on the next page when it was %s", async (_, answer) => {
    const calls = mockFetch(answer);
    mockExperiments(() => checkout());
    for (let page = 1; page <= 2; page++) {
      const loookin = await open();
      await took(loookin.ready());
      loookin.getVariant("checkout");
      await loookin.flush();
      expect(calls).toHaveLength(page);
    }
  });

  it("reports each user who signs in on the page", async () => {
    const calls = mockFetch();
    mockExperiments(() => checkout());
    const loookin = await open("u1");
    for (const user of ["u1", "u2"]) {
      loookin.identify(user);
      await took(loookin.ready());
      loookin.getVariant("checkout");
    }
    await loookin.flush();
    expect(calls.flatMap((c) => c.events).map((e) => e.user)).toEqual(["u1", "u2"]);
  });

  it("does not report what the server does not measure, nor flags", async () => {
    const calls = mockFetch();
    mockExperiments(() => checkout(false));
    const loookin = await open();
    await took(loookin.ready());
    expect(loookin.getVariant("checkout")).toBe("one-page");
    loookin.isEnabled("dark-mode");
    await loookin.flush();
    expect(calls).toHaveLength(0);
  });
});
