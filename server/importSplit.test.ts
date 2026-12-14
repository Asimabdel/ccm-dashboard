import { describe, expect, it } from "vitest";
import { planSplit } from "./importSplit";

// Made-up ids only. Providers 1..5 with the sizes of a real-looking batch; coordinators 100 and 200.
const batchOf = (sizes: Record<number, number>) => {
  const out: { id: number; providerId: number | null }[] = [];
  let id = 1;
  for (const [prov, n] of Object.entries(sizes)) for (let i = 0; i < n; i++) out.push({ id: id++, providerId: Number(prov) });
  return out;
};
const counts = (batch: { id: number; providerId: number | null }[], plan: Map<number, number>) => {
  const by: Record<number, Record<string, number>> = {};
  for (const p of batch) { const c = plan.get(p.id)!; by[c] ??= {}; by[c][String(p.providerId)] = (by[c][String(p.providerId)] ?? 0) + 1; }
  return by;
};
const total = (m: Record<string, number> | undefined) => Object.values(m ?? {}).reduce((a, b) => a + b, 0);

describe("planSplit", () => {
  const batch = batchOf({ 1: 26, 2: 48, 3: 21, 4: 10, 5: 27 }); // 132

  it("gives everyone a coordinator, in equal shares", () => {
    const plan = planSplit(batch, [100, 200]);
    expect(plan.size).toBe(132);
    const by = counts(batch, plan);
    expect(total(by[100])).toBe(66);
    expect(total(by[200])).toBe(66);
  });

  it("with no preference, each provider's patients are shared about half and half", () => {
    const by = counts(batch, planSplit(batch, [100, 200]));
    for (const [prov, n] of [["1", 26], ["2", 48], ["3", 21], ["4", 10], ["5", 27]] as const) {
      expect(Math.abs((by[100]![prov] ?? 0) - n / 2), `provider ${prov}`).toBeLessThanOrEqual(1);
      expect((by[100]![prov] ?? 0) + (by[200]![prov] ?? 0)).toBe(n);
    }
  });

  it("a provider's patients go to her preferred coordinator, and the totals still come out equal", () => {
    const plan = planSplit(batch, [100, 200], new Map([[3, 200]]));
    const by = counts(batch, plan);
    expect(by[200]!["3"]).toBe(21);
    expect(by[100]!["3"]).toBeUndefined();
    expect(total(by[100])).toBe(66);
    expect(total(by[200])).toBe(66);
    // The other providers are shared in proportion to the room left (66 : 45), not dumped on one person.
    for (const [prov, n] of [["1", 26], ["2", 48], ["4", 10], ["5", 27]] as const) {
      const expected = (n * 45) / 111;
      expect(Math.abs((by[200]![prov] ?? 0) - expected), `provider ${prov}`).toBeLessThanOrEqual(1);
    }
  });

  it("a preference larger than her share spills over to the others", () => {
    const b = batchOf({ 3: 10, 1: 2 }); // 12: share 6 each, provider 3 prefers 200
    const by = counts(b, planSplit(b, [100, 200], new Map([[3, 200]])));
    expect(total(by[100])).toBe(6);
    expect(total(by[200])).toBe(6);
    expect(by[200]!["3"]).toBe(6);
    expect(by[100]!["3"]).toBe(4);
  });

  it("an odd number: the first coordinator named takes the extra one", () => {
    const b = batchOf({ 1: 7 });
    const by = counts(b, planSplit(b, [100, 200]));
    expect(total(by[100])).toBe(4);
    expect(total(by[200])).toBe(3);
  });

  it("three coordinators, and patients with no provider", () => {
    const b = [...batchOf({ 1: 8 }), { id: 900, providerId: null }];
    const plan = planSplit(b, [100, 200, 300]);
    const by = counts(b, plan);
    expect([total(by[100]), total(by[200]), total(by[300])]).toEqual([3, 3, 3]);
  });

  it("does not depend on the order the patients arrive in; an empty batch or no coordinators gives nothing", () => {
    const sorted = (m: Map<number, number>) => Array.from(m).sort((x, y) => x[0] - y[0]);
    const a = planSplit(batch, [100, 200], new Map([[3, 200]]));
    const b = planSplit(batch.slice().reverse(), [100, 200], new Map([[3, 200]]));
    expect(sorted(b)).toEqual(sorted(a));
    expect(planSplit([], [100, 200]).size).toBe(0);
    expect(planSplit(batch, []).size).toBe(0);
  });
});
