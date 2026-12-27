// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { mockFetch } from "./helpers";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("can be imported and called where window and document do not exist", async () => {
  expect(typeof window).toBe("undefined");
  expect(typeof document).toBe("undefined");
  vi.useFakeTimers();
  const calls = mockFetch();

  const { loookin } = await import("../src/browser");
  expect(() => {
    loookin.init({ workspace: "acme", key: "pub_abc", anonymous: true, debug: true, experiments: true });
    loookin.identify("u1", { company: "c1" });
    for (let i = 0; i < 40; i++) loookin.track("thing_done", { n: i });
    loookin.mountSurvey("inline", "#feedback")();
    loookin.reset();
  }).not.toThrow();
  await expect(loookin.flush()).resolves.toBeUndefined();
  await expect(loookin.showSurvey("nps")).resolves.toBe(false);
  await expect(loookin.ready()).resolves.toBeUndefined();
  expect(loookin.isEnabled("dark-mode")).toBe(false);
  expect(loookin.getVariant("checkout")).toBeUndefined();
  await vi.advanceTimersByTimeAsync(60_000);

  expect(calls).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0); // nothing keeps a server process busy
});

it("can import the surveys entry where window and document do not exist", async () => {
  expect(typeof window).toBe("undefined");
  const entry = await import("../src/surveys");
  expect(typeof entry.startSurveys).toBe("function");
});

it("can import mountSurveyPreview where window and document do not exist, and it does nothing", async () => {
  const { mountSurveyPreview } = await import("../src/surveys");
  const preview = mountSurveyPreview({} as Element, {} as never);
  expect(() => (preview.update({} as never), preview.destroy())).not.toThrow();
});
