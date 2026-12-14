import { useRef, useState } from "react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { awayNote, clockLocationHelp, locateForClock, type ClockPosition, type ClockPositionProblem } from "@/lib/clockPosition";
import { localMinutes, timeToMinutes } from "@shared/workforce";
import { clockNudge, dayWork, type ClockNudge, type PunchLike } from "@shared/attendance";

/**
 * The time clock for the signed-in person: today's data, what they should do now (shared/attendance
 * clockNudge, the same rule the reminder job uses), and clock in / out / lunch actions with friendly toasts.
 */
export function useClock(enabled = true) {
  const utils = trpc.useUtils();
  const day = trpc.workforce.me.today.useQuery(undefined, { enabled, refetchInterval: 60_000, refetchIntervalInBackground: true, staleTime: 20_000 });
  const refresh = () => { void utils.workforce.me.today.invalidate(); void utils.workforce.me.attendance.invalidate(); };
  const [locating, setLocating] = useState(false);
  // A clock-in the server refused for want of a location stays on the page (with what to do) until it works:
  // a toast alone was easy to miss, and people believed they were on the clock (2026-12-14).
  const lastProblem = useRef<ClockPositionProblem | null>(null);
  const [refused, setRefused] = useState<ClockPositionProblem | "unknown" | null>(null);
  const locationError = (e: { message: string }) => {
    const needsLocation = e.message.startsWith("Turn on location");
    if (needsLocation) setRefused(lastProblem.current ?? "unknown");
    toast.error(needsLocation ? "You're not clocked in yet: MyPCP couldn't get this device's location. See the steps on the page." : e.message, { duration: needsLocation ? 12_000 : 5_000 });
  };
  const clockIn = trpc.workforce.me.clockIn.useMutation({
    onSuccess: (r) => {
      refresh();
      setRefused(null);
      r.minutesLate > 0 ? toast.warning(`Clocked in, ${r.minutesLate} min after your shift start`) : toast.success("Clocked in. Have a great shift!");
      const note = awayNote(r);
      if (note) toast.info(note, { duration: 8_000 });
    },
    onError: locationError,
  });
  const clockOut = trpc.workforce.me.clockOut.useMutation({ onSuccess: () => { refresh(); toast.success("Clocked out. See you next time!"); }, onError: (e) => toast.error(e.message) });
  const startLunch = trpc.workforce.me.startLunch.useMutation({ onSuccess: () => { refresh(); toast.success("Enjoy your lunch. Tap End lunch when you're back."); }, onError: (e) => toast.error(e.message) });
  const endLunch = trpc.workforce.me.endLunch.useMutation({ onSuccess: () => { refresh(); setRefused(null); toast.success("Welcome back. You're on the clock."); }, onError: locationError });
  // Every clock in / out first asks the device where it is (only at that moment).
  const withPosition = (run: (where: { position: ClockPosition | null; problem: ClockPositionProblem | null }) => void) => async () => {
    setLocating(true);
    setRefused(null);
    const where = await locateForClock();
    lastProblem.current = where.problem;
    setLocating(false);
    run(where);
  };

  const d = day.data;
  const punches = (d?.punches ?? []) as PunchLike[];
  const work = dayWork(punches);
  const nowMin = localMinutes();
  const scheduled = (d?.shifts ?? []).filter((s) => s.status === "scheduled");
  // The shift that matters now: the one under way, else the next one today, else the last one.
  const shift = scheduled.find((s) => timeToMinutes(s.endTime) > nowMin) ?? scheduled.at(-1) ?? null;
  const nudge: ClockNudge = d && (d.clockEnabled || d.openPunch) ? clockNudge({ shift, punches, nowMinutes: nowMin }) : null;
  return {
    day: d,
    loading: day.isLoading,
    enabled: !!d && (d.clockEnabled || !!d.openPunch),
    open: d?.openPunch ?? null,
    onLunchSince: work.onLunchSince,
    workedMinutes: work.workedMinutes,
    shift,
    nudge,
    busy: locating || clockIn.isPending || clockOut.isPending || startLunch.isPending || endLunch.isPending,
    locating,
    /** Set while a clock-in was refused for want of a location: what to tell the person to do. */
    locationHelp: refused ? clockLocationHelp(refused === "unknown" ? null : refused) : null,
    clockIn: withPosition((where) => clockIn.mutate(where)),
    clockOut: withPosition((where) => clockOut.mutate(where)),
    startLunch: withPosition((where) => startLunch.mutate(where)),
    endLunch: withPosition((where) => endLunch.mutate(where)),
  };
}
