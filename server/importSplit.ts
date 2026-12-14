// Share a just-imported batch of CCM roster patients between care coordinators (2026-12-14, the practice's ask:
// "the CCM roster pts I just imported, split between Mai and Fatima Ali"). Only patients created in the given
// time window who are active in CCM and still have no coordinator are touched. Each gets a coordinator on the
// roster (next months' worklists follow it) and this month's open CCM / APCM worklist tasks go with them
// (not started → assigned), the same way an import with a coordinator picked would have left them.
// IAM-only job "split-import"; a dry run (counts only) unless apply is true; apply returns ids for an undo.
import { and, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import { getDb } from "./db";
import { ccmTasks, patients, providers, users } from "../drizzle/schema";
import { DONE_STATUSES } from "./coordinatorTransfer";

const CLOSED_STATUSES = ["cancelled", "inactive"];

/**
 * Who gets whom. Equal shares (the first coordinators take the odd ones). A provider with a preferred coordinator
 * sends its patients there first (up to her share); everyone else is dealt out provider by provider in proportion
 * to what each coordinator still has room for, so no one ends up with all of one provider's patients by accident.
 */
export function planSplit(batch: { id: number; providerId: number | null }[], coordinatorIds: number[], prefer: Map<number, number> = new Map()): Map<number, number> {
  const plan = new Map<number, number>();
  const k = coordinatorIds.length;
  if (!k) return plan;
  const share = new Map(coordinatorIds.map((c, i) => [c, Math.floor(batch.length / k) + (i < batch.length % k ? 1 : 0)]));
  const have = new Map(coordinatorIds.map((c) => [c, 0]));
  const give = (patientId: number, c: number) => { plan.set(patientId, c); have.set(c, have.get(c)! + 1); };
  const sorted = batch.slice().sort((a, b) => (a.providerId ?? 0) - (b.providerId ?? 0) || a.id - b.id);
  const rest: typeof sorted = [];
  for (const p of sorted) {
    const want = p.providerId != null ? prefer.get(p.providerId) : undefined;
    if (want != null && share.has(want) && have.get(want)! < share.get(want)!) give(p.id, want);
    else rest.push(p);
  }
  // What each still has room for once the preferred ones are placed: the rest is dealt out in that proportion.
  const room = new Map(coordinatorIds.map((c) => [c, share.get(c)! - have.get(c)!]));
  const dealt = new Map(coordinatorIds.map((c) => [c, 0]));
  for (const p of rest) {
    // The coordinator furthest behind her own pace (ties: the earlier name).
    let best = coordinatorIds[0]!, bestGap = -Infinity;
    for (const c of coordinatorIds) {
      const r = room.get(c)!;
      if (dealt.get(c)! >= r) continue;
      const gap = 1 - dealt.get(c)! / r;
      if (gap > bestGap + 1e-12) { best = c; bestGap = gap; }
    }
    dealt.set(best, dealt.get(best)! + 1);
    give(p.id, best);
  }
  return plan;
}

export async function splitImport(input: { from: string; to?: string; names: string[]; prefer?: Record<string, string>; month: string; apply?: boolean }) {
  const d = await getDb();
  if (!d) throw new Error("Database not available");
  const from = new Date(input.from), to = input.to ? new Date(input.to) : new Date();
  if (isNaN(+from) || isNaN(+to) || to <= from) return { problem: "from / to are not a valid time window" };
  if (+to - +from > 24 * 3600_000) return { problem: "the window is longer than a day: narrow it to the import" };
  const people = await d.select({ id: users.id, name: users.name, role: users.role }).from(users);
  const find = (name: string) => people.filter((u) => (u.name ?? "").toLowerCase() === name.trim().toLowerCase());
  const coordinators: { id: number; name: string }[] = [];
  for (const name of input.names) {
    const hit = find(name);
    if (hit.length !== 1) return { problem: `coordinator "${name}": ${hit.length} accounts with that exact name` };
    if (hit[0]!.role !== "staff") return { problem: `${hit[0]!.name} is ${hit[0]!.role}, not a care coordinator` };
    coordinators.push({ id: hit[0]!.id, name: hit[0]!.name ?? name });
  }
  if (coordinators.length < 2 || new Set(coordinators.map((c) => c.id)).size !== coordinators.length) return { problem: "name two or more different coordinators" };
  const provs = await d.select({ id: providers.id, name: providers.name }).from(providers);
  const prefer = new Map<number, number>();
  for (const [provName, coordName] of Object.entries(input.prefer ?? {})) {
    const ps = provs.filter((p) => p.name.toLowerCase().includes(provName.trim().toLowerCase()));
    if (ps.length !== 1) return { problem: `provider "${provName}": ${ps.length ? `matches ${ps.map((p) => p.name).join(", ")}` : "none"}` };
    const c = coordinators.find((x) => x.name.toLowerCase() === coordName.trim().toLowerCase());
    if (!c) return { problem: `"${coordName}" (preferred for ${ps[0]!.name}) is not one of the coordinators named` };
    prefer.set(ps[0]!.id, c.id);
  }

  const inWindow = and(gte(patients.createdAt, from), lte(patients.createdAt, to), eq(patients.ccmEnrollmentStatus, "active"), sql`${patients.name} NOT LIKE '%(merged into #%'`);
  const created = await d.select({ id: patients.id, providerId: patients.providerId, staffId: patients.assignedStaffId }).from(patients).where(inWindow);
  const batch = created.filter((p) => p.staffId == null);
  const plan = planSplit(batch, coordinators.map((c) => c.id), prefer);
  const ids = batch.map((p) => p.id);
  const tasks = ids.length ? await d.select({ id: ccmTasks.id, patientId: ccmTasks.patientId, program: ccmTasks.program, status: ccmTasks.status })
    .from(ccmTasks).where(and(inArray(ccmTasks.patientId, ids), eq(ccmTasks.month, input.month), inArray(ccmTasks.program, ["ccm", "apcm"]), isNull(ccmTasks.assignedStaffId))) : [];
  const moveTasks = tasks.filter((t) => !DONE_STATUSES.includes(t.status as string) && !CLOSED_STATUSES.includes(t.status as string));

  const provName = (id: number | null) => provs.find((p) => p.id === id)?.name ?? "(no provider)";
  const tally = <T,>(rows: T[], key: (r: T) => string) => rows.reduce<Record<string, number>>((m, r) => { const k = key(r); m[k] = (m[k] ?? 0) + 1; return m; }, {});
  const summary = {
    window: { from: from.toISOString(), to: to.toISOString() }, month: input.month,
    createdInWindow: created.length, alreadyHaveACoordinator: created.length - batch.length, toShare: batch.length,
    byProvider: tally(batch, (p) => provName(p.providerId)),
    plan: coordinators.map((c) => ({ coordinator: c.name, patients: batch.filter((p) => plan.get(p.id) === c.id).length, byProvider: tally(batch.filter((p) => plan.get(p.id) === c.id), (p) => provName(p.providerId)) })),
    tasksMoving: { total: moveTasks.length, byProgram: tally(moveTasks, (t) => t.program), byStatus: tally(moveTasks, (t) => t.status as string) },
  };
  if (!input.apply) return { dryRun: true, ...summary };

  const now = new Date();
  const changed = { patients: 0, tasks: 0 };
  for (const c of coordinators) {
    const mine = ids.filter((id) => plan.get(id) === c.id);
    for (let i = 0; i < mine.length; i += 200) {
      // Still-unassigned only: someone may have picked a coordinator by hand in the meantime.
      const res = await d.update(patients).set({ assignedStaffId: c.id, updatedAt: now }).where(and(inArray(patients.id, mine.slice(i, i + 200)), isNull(patients.assignedStaffId)));
      changed.patients += Number((res as unknown as [{ affectedRows?: number }])[0]?.affectedRows ?? 0);
    }
    const myTasks = moveTasks.filter((t) => plan.get(t.patientId) === c.id).map((t) => t.id);
    for (let i = 0; i < myTasks.length; i += 200) {
      const chunk = myTasks.slice(i, i + 200);
      const res = await d.update(ccmTasks).set({ assignedStaffId: c.id, updatedAt: now }).where(and(inArray(ccmTasks.id, chunk), isNull(ccmTasks.assignedStaffId)));
      changed.tasks += Number((res as unknown as [{ affectedRows?: number }])[0]?.affectedRows ?? 0);
      await d.update(ccmTasks).set({ status: "assigned" }).where(and(inArray(ccmTasks.id, chunk), eq(ccmTasks.assignedStaffId, c.id), eq(ccmTasks.status, "not_started")));
    }
  }
  return {
    applied: true, ...summary, changed,
    // Every row had no coordinator before; tasks keep the status they had so an undo can put it back.
    undo: { patients: ids.map((id) => [id, plan.get(id)]), tasks: moveTasks.map((t) => [t.id, plan.get(t.patientId), t.status]) },
  };
}
