import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clockLocationHelp, locateForClock, type ClockGeo } from "../client/src/lib/clockPosition";

// A pretend device: each of the two requests (precise first, quick second) answers after a delay, or never.
type Answer = { after: number; accuracy?: number; error?: number } | null;
function device(precise: Answer, quick: Answer): ClockGeo & { calls: { enableHighAccuracy?: boolean }[] } {
  const calls: { enableHighAccuracy?: boolean }[] = [];
  return {
    calls,
    getCurrentPosition(ok, fail, options) {
      calls.push({ enableHighAccuracy: options?.enableHighAccuracy });
      const a = options?.enableHighAccuracy ? precise : quick;
      if (!a) return;
      setTimeout(() => (a.error ? fail({ code: a.error }) : ok({ coords: { latitude: 29.7, longitude: -95.4, accuracy: a.accuracy! } })), a.after);
    },
  };
}
const allowed = async () => "granted" as const;

describe("locateForClock", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const run = async (p: Promise<unknown>, ms: number) => { await vi.advanceTimersByTimeAsync(ms); return p; };

  it("asks for the precise and the quick reading together", async () => {
    const d = device({ after: 100, accuracy: 20 }, { after: 100, accuracy: 900 });
    await run(locateForClock(10_000, d, allowed), 200);
    expect(d.calls).toEqual([{ enableHighAccuracy: true }, { enableHighAccuracy: false }]);
  });

  it("a tight reading ends the wait at once", async () => {
    const d = device({ after: 800, accuracy: 18 }, null);
    const r = await run(locateForClock(10_000, d, allowed), 900);
    expect(r).toEqual({ position: { lat: 29.7, lng: -95.4, accuracy: 18 }, problem: null });
  });

  it("indoors, when the precise reading never comes, the quick one is used (this used to fail)", async () => {
    const d = device({ after: 10_000, error: 3 }, { after: 400, accuracy: 65 });
    const r = await run(locateForClock(10_000, d, allowed), 500);
    expect(r).toEqual({ position: { lat: 29.7, lng: -95.4, accuracy: 65 }, problem: null });
  });

  it("a loose reading waits a few seconds for a better one, then is used", async () => {
    const d = device(null, { after: 300, accuracy: 1_400 });
    const p = locateForClock(10_000, d, allowed);
    let settled = false;
    void p.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(settled).toBe(false);
    const r = await run(p, 2_500);
    expect(r).toEqual({ position: { lat: 29.7, lng: -95.4, accuracy: 1_400 }, problem: null });
  });

  it("the better of two readings wins", async () => {
    const d = device({ after: 2_000, accuracy: 30 }, { after: 300, accuracy: 1_400 });
    const r = (await run(locateForClock(10_000, d, allowed), 2_100)) as { position: { accuracy: number } };
    expect(r.position.accuracy).toBe(30);
  });

  it("location blocked: says so straight away, no long wait", async () => {
    const d = device({ after: 5, error: 1 }, { after: 5, error: 1 });
    expect(await run(locateForClock(10_000, d, async () => "denied"), 10)).toEqual({ position: null, problem: "blocked" });
    // Also when the browser can't say in advance and only the request itself reports it.
    const d2 = device({ after: 5, error: 1 }, { after: 5, error: 1 });
    expect(await run(locateForClock(10_000, d2, async () => null), 10)).toEqual({ position: null, problem: "blocked" });
  });

  it("the device can't tell: both requests fail", async () => {
    const d = device({ after: 50, error: 2 }, { after: 60, error: 2 });
    expect(await run(locateForClock(10_000, d, allowed), 100)).toEqual({ position: null, problem: "no_fix" });
  });

  it("while the browser is still asking the person, the wait goes on, and Allow then works (this used to fail)", async () => {
    // The person answers the browser's question after 20 seconds; the reading comes right after.
    const d = device({ after: 20_500, accuracy: 25 }, { after: 20_400, accuracy: 80 });
    const p = locateForClock(10_000, d, async () => "prompt");
    let settled = false;
    void p.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(settled).toBe(false);
    const r = (await run(p, 6_000)) as { position: { accuracy: number } | null };
    expect(r.position?.accuracy).toBe(80);
  });

  it("a question nobody answers still ends", async () => {
    const d = device(null, null);
    expect(await run(locateForClock(10_000, d, async () => "prompt"), 46_000)).toEqual({ position: null, problem: "no_fix" });
  });

  it("allowed but silent: ends soon after the usual wait", async () => {
    const d = device(null, null);
    expect(await run(locateForClock(10_000, d, allowed), 11_600)).toEqual({ position: null, problem: "no_fix" });
  });

  it("no location support at all", async () => {
    expect(await locateForClock(10_000, null, allowed)).toEqual({ position: null, problem: "unsupported" });
  });
});

describe("clockLocationHelp", () => {
  it("says plainly that they are not clocked in, with steps that fit the reason", () => {
    for (const why of ["blocked", "no_fix", "unsupported", null] as const) {
      const h = clockLocationHelp(why);
      expect(h.title).toContain("not clocked in yet");
      expect(h.steps.length).toBeGreaterThan(0);
    }
    expect(clockLocationHelp("blocked").steps.join(" ")).toContain("Allow");
    expect(clockLocationHelp("unsupported").steps.join(" ")).toContain("Chrome");
  });
});
