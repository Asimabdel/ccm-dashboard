import { describe, expect, it } from "vitest";
import {
  STARTER_ITEMS, addDaysYmd, cleanDiagnosisCode, cleanDiagnoses, cleanTaxId, documentTitle, invoiceLinkText, invoiceNumber, invoiceTotals, isDiagnosisCode, isNpi,
  isProcedureCode, isTaxId, isYmd, issueProblems, lineProblem, lineTotal, longDate, parseDiscount, payState, paymentProblem, usDate, whyCannotRemovePayment,
  type IssueCheck, type LineInput,
} from "../shared/invoices";
import { WORKSPACE_CAPS, can } from "../shared/workspace";

const line = (over: Partial<LineInput> = {}): LineInput => ({ kind: "service", description: "Office visit", qty: 1, unitCents: 12_000, ...over });
const ready = (over: Partial<IssueCheck> = {}): IssueCheck => ({
  customerName: "Pat Example", customerDob: "1960-02-03", serviceDate: "2026-12-29", superbill: false,
  lines: [{ description: "Office visit", code: null, qty: 1, unitCents: 12_000, discountCents: 0 }], diagnoses: [], providerName: null, providerNpi: null, taxId: null, ...over,
});

describe("invoice numbers and states", () => {
  it("numbers per business and year", () => {
    expect(invoiceNumber("mypcp", 2026, 1)).toBe("INV-2026-0001");
    expect(invoiceNumber("dexafit", 2027, 42)).toBe("DX-2027-0042");
    expect(invoiceNumber("mypcp", 2026, 12345)).toBe("INV-2026-12345");
  });
  it("says where an invoice stands", () => {
    expect(payState({ status: "draft", totalCents: 100, paidCents: 0 })).toBe("draft");
    expect(payState({ status: "issued", totalCents: 100, paidCents: 0 })).toBe("unpaid");
    expect(payState({ status: "issued", totalCents: 100, paidCents: 40 })).toBe("partial");
    expect(payState({ status: "issued", totalCents: 100, paidCents: 100 })).toBe("paid");
    expect(payState({ status: "void", totalCents: 100, paidCents: 100 })).toBe("void");
  });
  it("prints as a receipt once paid, and keeps the insurance receipt's own name", () => {
    expect(documentTitle({ status: "issued", totalCents: 100, paidCents: 0, superbill: false }, "en")).toBe("INVOICE");
    expect(documentTitle({ status: "issued", totalCents: 100, paidCents: 100, superbill: false }, "en")).toBe("RECEIPT");
    expect(documentTitle({ status: "issued", totalCents: 100, paidCents: 100, superbill: false }, "es")).toBe("RECIBO");
    expect(documentTitle({ status: "issued", totalCents: 100, paidCents: 0, superbill: true }, "en")).toBe("ITEMIZED RECEIPT");
  });
});

describe("lines and totals (whole cents)", () => {
  it("adds up lines, discounts and payments", () => {
    const t = invoiceTotals([{ qty: 2, unitCents: 9_900, discountCents: 1_000 }, { qty: 1, unitCents: 2_500 }], 5_000);
    expect(t).toEqual({ subtotalCents: 22_300, discountCents: 1_000, totalCents: 21_300, paidCents: 5_000, balanceCents: 16_300 });
  });
  it("never goes below zero", () => {
    expect(lineTotal({ qty: 1, unitCents: 500, discountCents: 900 })).toBe(0);
    expect(invoiceTotals([{ qty: 1, unitCents: 500 }], 900).balanceCents).toBe(0);
  });
  it("reads a discount as dollars or percent", () => {
    expect(parseDiscount("", 10_000)).toBe(0);
    expect(parseDiscount("10", 10_000)).toBe(1_000);
    expect(parseDiscount("$12.50", 10_000)).toBe(1_250);
    expect(parseDiscount("15%", 9_900)).toBe(1_485);
    expect(parseDiscount("100%", 9_900)).toBe(9_900);
    expect(parseDiscount("101%", 9_900)).toBeNull();
    expect(parseDiscount("200", 10_000)).toBeNull();
    expect(parseDiscount("abc", 10_000)).toBeNull();
  });
  it("refuses lines that aren't usable", () => {
    expect(lineProblem(line(), 1)).toBeNull();
    expect(lineProblem(line({ description: " " }), 1)).toMatch(/description/);
    expect(lineProblem(line({ qty: 0 }), 2)).toMatch(/Line 2.*quantity/);
    expect(lineProblem(line({ qty: 1.5 }), 1)).toMatch(/quantity/);
    expect(lineProblem(line({ unitCents: -1 }), 1)).toMatch(/price/);
    expect(lineProblem(line({ unitCents: 99.5 }), 1)).toMatch(/price/);
    expect(lineProblem(line({ discountCents: 12_001 }), 1)).toMatch(/discount/);
    expect(lineProblem(line({ code: "9921" }), 1)).toMatch(/procedure code/);
    expect(lineProblem(line({ code: "99213-25" }), 1)).toBeNull();
  });
});

describe("codes are checked for shape only (a person types or picks them)", () => {
  it("procedure codes", () => {
    for (const ok of ["99213", "99213-25", "G0439", "0001F", "99214-25-59"]) expect(isProcedureCode(ok)).toBe(true);
    for (const bad of ["9921", "992133", "G43", "99213-2", "E11.9", ""]) expect(isProcedureCode(bad)).toBe(false);
  });
  it("diagnosis codes, with the dot put back", () => {
    expect(cleanDiagnosisCode(" e119 ")).toBe("E11.9");
    expect(cleanDiagnosisCode("I10")).toBe("I10");
    expect(cleanDiagnosisCode("z00.00")).toBe("Z00.00");
    for (const ok of ["E11.9", "I10", "Z00.00", "U07.1", "S72.001A"]) expect(isDiagnosisCode(ok)).toBe(true);
    for (const bad of ["11.9", "E1", "E11.", "44054006", "E11.99999"]) expect(isDiagnosisCode(bad)).toBe(false);
  });
  it("tidies a diagnosis list", () => {
    expect(cleanDiagnoses([{ code: "e119", text: " Type 2  diabetes " }, { code: "E11.9" }, { code: " " }, { code: "i10", text: null }])).toEqual([
      { code: "E11.9", text: "Type 2 diabetes" }, { code: "I10", text: "" },
    ]);
  });
  it("NPI and Tax ID shapes", () => {
    expect(isNpi("1234567890")).toBe(true);
    expect(isNpi("123456789")).toBe(false);
    expect(cleanTaxId("123456789")).toBe("12-3456789");
    expect(isTaxId("12-3456789")).toBe(true);
    expect(isTaxId("123456789")).toBe(false);
  });
});

describe("ready to issue", () => {
  it("a plain invoice needs a name, a line, a total and a date of service", () => {
    expect(issueProblems(ready())).toEqual([]);
    expect(issueProblems(ready({ customerName: "" }))[0]).toMatch(/Pick the patient/);
    expect(issueProblems(ready({ lines: [] }))[0]).toMatch(/at least one line/);
    expect(issueProblems(ready({ serviceDate: null }))[0]).toMatch(/date of service/);
    expect(issueProblems(ready({ lines: [{ description: "x", code: null, qty: 1, unitCents: 500, discountCents: 500 }] }))[0]).toMatch(/\$0\.00/);
  });
  it("a receipt for insurance also needs the codes, the NPI, the Tax ID and the date of birth", () => {
    const all = issueProblems(ready({ superbill: true, customerDob: null }));
    expect(all.join(" ")).toMatch(/date of birth/);
    expect(all.join(" ")).toMatch(/needs the provider/);
    expect(all.join(" ")).toMatch(/Tax ID/);
    expect(all.join(" ")).toMatch(/diagnosis code/);
    expect(all.join(" ")).toMatch(/procedure code on every line/);
    expect(issueProblems(ready({ superbill: true, providerName: "Dr. Example", providerNpi: null })).join(" ")).toMatch(/no NPI/);
    expect(issueProblems(ready({
      superbill: true, providerName: "Dr. Example", providerNpi: "1234567890", taxId: "12-3456789", diagnoses: [{ code: "E11.9", text: "" }],
      lines: [{ description: "Office visit", code: "99213", qty: 1, unitCents: 12_000, discountCents: 0 }],
    }))).toEqual([]);
  });
});

describe("payments on an invoice", () => {
  const inv = { status: "issued", totalCents: 10_000, paidCents: 4_000 };
  it("never more than the balance, never on a draft or a void", () => {
    expect(paymentProblem(inv, 6_000)).toBeNull();
    expect(paymentProblem(inv, 6_001)).toMatch(/more than the balance/);
    expect(paymentProblem(inv, 0)).toMatch(/amount/);
    expect(paymentProblem({ ...inv, status: "draft" }, 100)).toMatch(/Issue/);
    expect(paymentProblem({ ...inv, status: "void" }, 100)).toMatch(/void/);
    expect(paymentProblem({ ...inv, paidCents: 10_000 }, 100)).toMatch(/already paid/);
  });
  it("who can take a payment back off", () => {
    const p = { method: "cash", recordedByUserId: 7, paidOn: "2026-12-29" };
    expect(whyCannotRemovePayment(p, { id: 7, role: "front_desk" }, "2026-12-29")).toBeNull();
    expect(whyCannotRemovePayment(p, { id: 7, role: "front_desk" }, "2026-12-30")).toMatch(/earlier day/);
    expect(whyCannotRemovePayment(p, { id: 8, role: "front_desk" }, "2026-12-29")).toMatch(/Only the person/);
    expect(whyCannotRemovePayment(p, { id: 8, role: "office_manager" }, "2026-12-30")).toBeNull();
    expect(whyCannotRemovePayment(p, { id: 1, role: "admin" }, "2027-01-15")).toBeNull();
    expect(whyCannotRemovePayment({ ...p, method: "square" }, { id: 1, role: "admin" }, "2026-12-29")).toMatch(/Square/);
  });
});

describe("dates, wording and who may use it", () => {
  it("dates", () => {
    expect(isYmd("2026-12-29")).toBe(true);
    expect(isYmd("12/29/2026")).toBe(false);
    expect(longDate("2026-12-29", "en")).toBe("December 29, 2026");
    expect(longDate("2026-12-29", "es")).toBe("29 de diciembre de 2026");
    expect(usDate("2026-01-05")).toBe("01/05/2026");
    expect(addDaysYmd("2026-12-29", 30)).toBe("2027-01-28");
  });
  it("the message that carries the link says nothing about the amount or the visit", () => {
    for (const lang of ["en", "es"] as const) {
      const m = invoiceLinkText(lang, "mypcp", "https://mypcpcare.com/i/abc", "(281) 555-0100");
      expect(m).toContain("https://mypcpcare.com/i/abc");
      expect(m).not.toMatch(/\$|\d+\.\d\d/);
    }
  });
  it("the starter price list only carries prices the practice already quotes", () => {
    const priced = STARTER_ITEMS.filter((x) => x.unitCents != null);
    expect(priced.map((x) => x.unitCents)).toEqual([12_000, 9_900]);
    expect(STARTER_ITEMS.filter((x) => x.business === "dexafit").every((x) => x.unitCents == null)).toBe(true);
    expect(STARTER_ITEMS.every((x) => x.code == null)).toBe(true);
  });
  it("front desk (and MAs, who mirror the front desk), office managers and admins make invoices; nobody else", () => {
    expect([...WORKSPACE_CAPS.invoices].sort()).toEqual(["admin", "front_desk", "medical_assistant", "office_manager"]);
    for (const role of ["staff", "provider", "billing", "user"]) expect(can(role, "invoices")).toBe(false);
  });
});
