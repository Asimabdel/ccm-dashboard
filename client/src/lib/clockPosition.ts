// The device's location for a clock in / out (2026-10-14): asked only at that moment, sent once, never stored by
// MyPCP (the server keeps only "at the clinic / away" and the distance). No location when the person says no,
// the device can't tell, or it takes too long; clocking in then works only on the clinic's internet.
//
// 2026-12-14: staff reported "I clicked Clock in and it didn't work". Three traps are closed here:
//   - Only the precise (GPS) reading was asked for, which often never arrives indoors: the quick Wi-Fi / cell
//     reading is now asked for at the same moment and used when the precise one doesn't come.
//   - The wait ended after 11 seconds even while the browser was still showing its "Allow location?" question,
//     so answering Allow a moment later did nothing. The wait now lasts while that question is open.
//   - The reason there was no location (blocked / couldn't tell) is kept, so the page can say what to do.

export interface ClockPosition { lat: number; lng: number; accuracy: number }
/** Why there's no location: the person or the device's settings said no, it couldn't tell in time, or the browser can't. */
export type ClockPositionProblem = "blocked" | "no_fix" | "unsupported";
export interface ClockPositionResult { position: ClockPosition | null; problem: ClockPositionProblem | null }

/** A reading this tight is used straight away (the clinic check gives up to 200 m of slack). */
const GOOD_ENOUGH_M = 150;
/** With a loose reading in hand, how long to keep waiting for a better one. */
const WAIT_FOR_BETTER_MS = 3_500;
/** How long the browser's own "Allow location?" question may stay open before we stop waiting. */
const ASKING_MS = 45_000;

type Reading = { coords: { latitude: number; longitude: number; accuracy: number } };
export interface ClockGeo {
  getCurrentPosition(ok: (p: Reading) => void, fail: (e: { code?: number } | null) => void, options?: { enableHighAccuracy?: boolean; timeout?: number; maximumAge?: number }): void;
}
export type ClockPermissionReader = () => Promise<"granted" | "denied" | "prompt" | null>;

const browserGeo = (): ClockGeo | null => (typeof navigator !== "undefined" && "geolocation" in navigator ? (navigator.geolocation as unknown as ClockGeo) : null);
const browserPermission: ClockPermissionReader = async () => {
  try {
    const p = await navigator.permissions?.query({ name: "geolocation" as PermissionName });
    return p ? (p.state as "granted" | "denied" | "prompt") : null;
  } catch { return null; }
};

/**
 * Where the device is, with the reason when it can't say. Asks for the precise and the quick reading together and
 * takes the tighter one: a tight one ends the wait at once, a loose one waits a few seconds for a better one.
 */
export function locateForClock(maxMs = 10_000, geo: ClockGeo | null = browserGeo(), permission: ClockPermissionReader = browserPermission): Promise<ClockPositionResult> {
  if (!geo) return Promise.resolve({ position: null, problem: "unsupported" });
  return new Promise((resolve) => {
    let done = false, best: ClockPosition | null = null, pending = 2, blocked = false;
    let cap: ReturnType<typeof setTimeout> | undefined, settle: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(cap); clearTimeout(settle);
      resolve(best ? { position: best, problem: null } : { position: null, problem: blocked ? "blocked" : "no_fix" });
    };
    const got = (p: Reading) => {
      const reading = { lat: p.coords.latitude, lng: p.coords.longitude, accuracy: Math.round(p.coords.accuracy) };
      if (!best || reading.accuracy < best.accuracy) best = reading;
      pending--;
      if (best.accuracy <= GOOD_ENOUGH_M || pending <= 0) finish();
      else if (!settle) settle = setTimeout(finish, WAIT_FOR_BETTER_MS);
    };
    const failed = (e: { code?: number } | null) => {
      if (e?.code === 1) blocked = true;
      pending--;
      if (pending <= 0 || (blocked && !best)) finish();
    };
    const arm = (ms: number) => { if (!done) { clearTimeout(cap); cap = setTimeout(finish, ms); } };
    // Until we know whether the browser is asking the person, give it the long wait (some browsers never answer
    // when the question is ignored, so there is always an end).
    arm(ASKING_MS);
    void permission().then((state) => {
      if (state === "denied") { blocked = true; if (!best) finish(); }
      else if (state === "granted") arm(maxMs + 1_500);
    }, () => undefined);
    try {
      geo.getCurrentPosition(got, failed, { enableHighAccuracy: true, timeout: maxMs, maximumAge: 60_000 });
      geo.getCurrentPosition(got, failed, { enableHighAccuracy: false, timeout: maxMs, maximumAge: 120_000 });
    } catch { finish(); }
  });
}

/** The location alone (null when there is none). */
export function getClockPosition(timeoutMs = 10_000): Promise<ClockPosition | null> {
  return locateForClock(timeoutMs).then((r) => r.position);
}

/** What to do when clocking in was refused for want of a location, by reason. */
export function clockLocationHelp(problem: ClockPositionProblem | null | undefined): { title: string; steps: string[] } {
  if (problem === "blocked") {
    return {
      title: "Location is turned off for MyPCP on this device, so you're not clocked in yet.",
      steps: [
        "At the top of the browser, click the lock or settings icon left of mypcpcare.com, set Location to Allow, then press Clock in again.",
        "On a clinic computer, Windows may have location off too: Start → Settings → Privacy & security → Location → On.",
        "On a phone: Settings → your browser → Location → While using the app.",
      ],
    };
  }
  if (problem === "unsupported") {
    return {
      title: "This browser can't share a location, so you're not clocked in yet.",
      steps: ["Open mypcpcare.com in Chrome, Edge or Safari, or clock in from your phone."],
    };
  }
  return {
    title: "This device couldn't tell where it is, so you're not clocked in yet.",
    steps: [
      "Check that location is turned on for this device and that Wi-Fi is on, then press Clock in again.",
      "If your browser asks to use your location, choose Allow.",
    ],
  };
}

/** A friendly note after a clock in that wasn't at the clinic (allowed; the manager sees it). */
export function awayNote(r: { check?: string; clinicName?: string | null }): string | null {
  if (r.check === "away") return `You don't seem to be at ${r.clinicName ?? "your clinic"}, so your manager will see this clock-in.`;
  if (r.check === "other_clinic") return `You're at a different clinic than you're scheduled for${r.clinicName ? ` (${r.clinicName})` : ""}, so your manager will see this clock-in.`;
  return null;
}
