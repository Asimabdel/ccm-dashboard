// Invoices: pure rules shared by the server, the Invoices pages and the patient's invoice page.
// A person starts every invoice (nothing is made automatically, nothing is read from Master
// Billing). Money is whole cents everywhere. No database or browser APIs here, so it is unit-tested
// directly (server/invoices.test.ts).
import { money } from "./payments";

// ---------------------------------------------------------------------------
// The two businesses
// ---------------------------------------------------------------------------

export const INVOICE_BUSINESSES = { mypcp: "MyPCP Dr", dexafit: "DexaFit Katy" } as const;
export type InvoiceBusiness = keyof typeof INVOICE_BUSINESSES;
export const isInvoiceBusiness = (v: unknown): v is InvoiceBusiness => v === "mypcp" || v === "dexafit";

/** Invoice numbers: INV-2026-0001 for the clinics, DX-2026-0001 for DexaFit Katy. Given when the invoice is issued. */
export const NUMBER_PREFIX: Record<InvoiceBusiness, string> = { mypcp: "INV", dexafit: "DX" };
export const invoiceNumber = (business: InvoiceBusiness, year: number, seq: number) => `${NUMBER_PREFIX[business]}-${year}-${String(seq).padStart(4, "0")}`;

export const INVOICE_LANGS = ["en", "es"] as const;
export type InvoiceLang = (typeof INVOICE_LANGS)[number];
export const INVOICE_LANG_LABELS: Record<InvoiceLang, string> = { en: "English", es: "Spanish" };
export const invoiceLangFrom = (v: unknown): InvoiceLang => (v === "es" ? "es" : "en");

// ---------------------------------------------------------------------------
// Where an invoice stands
// ---------------------------------------------------------------------------

export const INVOICE_STATUSES = ["draft", "issued", "void"] as const;
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

/** What staff see: a draft, or (once issued) how much of it is paid. */
export type PayState = "draft" | "unpaid" | "partial" | "paid" | "void";
export const PAY_STATE_LABELS: Record<PayState, string> = { draft: "Draft", unpaid: "Unpaid", partial: "Partly paid", paid: "Paid", void: "Void" };
export const PAY_STATE_LIST = Object.keys(PAY_STATE_LABELS) as PayState[];

export function payState(inv: { status: string; totalCents: number; paidCents: number }): PayState {
  if (inv.status === "void") return "void";
  if (inv.status !== "issued") return "draft";
  if (inv.paidCents >= inv.totalCents) return "paid";
  return inv.paidCents > 0 ? "partial" : "unpaid";
}

// ---------------------------------------------------------------------------
// Lines and totals
// ---------------------------------------------------------------------------

/** What a line is. The patient's share lines (copay, deductible, coinsurance) are typed in by staff, never looked up. */
export const LINE_KINDS = {
  service: "Service",
  copay: "Copay",
  deductible: "Deductible",
  coinsurance: "Coinsurance",
  other: "Other",
} as const;
export type LineKind = keyof typeof LINE_KINDS;
export const LINE_KIND_LIST = Object.keys(LINE_KINDS) as LineKind[];
export const isLineKind = (v: unknown): v is LineKind => typeof v === "string" && v in LINE_KINDS;
/** The patient's part of an insured visit. */
export const isPatientShare = (kind: string) => kind === "copay" || kind === "deductible" || kind === "coinsurance";

export const MAX_LINES = 40;
export const MAX_QTY = 99;
export const MAX_UNIT_CENTS = 5_000_000; // $50,000
export const MAX_TOTAL_CENTS = 10_000_000; // $100,000

export interface LineInput {
  itemId?: number | null;
  kind: LineKind;
  description: string;
  /** Procedure code (CPT / HCPCS), as typed or picked by the person making the invoice. */
  code?: string | null;
  qty: number;
  unitCents: number;
  /** The price-list price when the line came from the list (so a changed price shows). */
  listCents?: number | null;
  /** Money off this line. */
  discountCents?: number;
}

export const lineGross = (l: { qty: number; unitCents: number }) => l.qty * l.unitCents;
export const lineTotal = (l: { qty: number; unitCents: number; discountCents?: number | null }) => Math.max(0, lineGross(l) - (l.discountCents ?? 0));

export interface Totals { subtotalCents: number; discountCents: number; totalCents: number; paidCents: number; balanceCents: number }
export function invoiceTotals(lines: { qty: number; unitCents: number; discountCents?: number | null }[], paidCents = 0): Totals {
  const subtotalCents = lines.reduce((s, l) => s + lineGross(l), 0);
  const totalCents = lines.reduce((s, l) => s + lineTotal(l), 0);
  return { subtotalCents, discountCents: subtotalCents - totalCents, totalCents, paidCents, balanceCents: Math.max(0, totalCents - paidCents) };
}

/** "10" → $10 off, "15%" → 15% of the line (rounded to the cent). Null when it isn't a usable discount. */
export function parseDiscount(raw: string, grossCents: number): number | null {
  const s = raw.replace(/[$,\s]/g, "");
  if (!s) return 0;
  const pct = s.match(/^(\d{1,3}(?:\.\d{1,2})?)%$/);
  if (pct) {
    const p = Number(pct[1]);
    return p > 100 ? null : Math.round((grossCents * p) / 100);
  }
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const cents = Math.round(Number(s) * 100);
  return cents <= grossCents ? cents : null;
}

/** Why a line can't be saved (null = fine). */
export function lineProblem(l: LineInput, n: number): string | null {
  const at = `Line ${n}`;
  if (!isLineKind(l.kind)) return `${at}: pick what it is.`;
  if (!l.description.trim()) return `${at}: add a description.`;
  if (l.description.length > 255) return `${at}: the description is too long.`;
  if (!Number.isInteger(l.qty) || l.qty < 1 || l.qty > MAX_QTY) return `${at}: the quantity must be 1 to ${MAX_QTY}.`;
  if (!Number.isInteger(l.unitCents) || l.unitCents < 0 || l.unitCents > MAX_UNIT_CENTS) return `${at}: the price isn't a usable amount.`;
  const off = l.discountCents ?? 0;
  if (!Number.isInteger(off) || off < 0 || off > lineGross(l)) return `${at}: the discount can't be more than the line.`;
  if (l.code && !isProcedureCode(cleanCode(l.code))) return `${at}: "${l.code}" isn't a procedure code (for example 99213 or G0439).`;
  return null;
}

// ---------------------------------------------------------------------------
// Codes (typed or picked by a person; MyPCP never chooses them)
// ---------------------------------------------------------------------------

export const cleanCode = (s: string) => s.trim().toUpperCase().replace(/\s+/g, "");
/** CPT (5 digits, or 4 digits + a letter) or HCPCS (a letter + 4 digits), with up to two modifiers: 99213, 99213-25, G0439. */
export const isProcedureCode = (s: string) => /^(\d{4}[0-9A-Z]|[A-Z]\d{4})(-[0-9A-Z]{2}){0,2}$/.test(s);
/** ICD-10-CM shape: E11.9, I10, Z00.00. A code typed without its dot (E119) gets one. */
export function cleanDiagnosisCode(s: string): string {
  const c = cleanCode(s);
  return /^[A-Z]\d[0-9A-Z][0-9A-Z]{1,4}$/.test(c) ? `${c.slice(0, 3)}.${c.slice(3)}` : c;
}
export const isDiagnosisCode = (s: string) => /^[A-Z]\d[0-9A-Z](\.[0-9A-Z]{1,4})?$/.test(s);
export const MAX_DIAGNOSES = 12;
export interface Diagnosis { code: string; text: string }

/** Tidy a diagnosis list: codes cleaned, blanks and repeats dropped. */
export function cleanDiagnoses(list: { code: string; text?: string | null }[]): Diagnosis[] {
  const seen = new Set<string>();
  const out: Diagnosis[] = [];
  for (const d of list) {
    const code = cleanDiagnosisCode(d.code ?? "");
    if (!code || seen.has(code)) continue;
    seen.add(code);
    out.push({ code, text: (d.text ?? "").replace(/\s+/g, " ").trim().slice(0, 160) });
  }
  return out;
}

export const isNpi = (s: string) => /^\d{10}$/.test(s);
/** A federal Tax ID (EIN): 12-3456789. */
export const cleanTaxId = (s: string) => { const d = s.replace(/\D/g, ""); return d.length === 9 ? `${d.slice(0, 2)}-${d.slice(2)}` : s.trim(); };
export const isTaxId = (s: string) => /^\d{2}-\d{7}$/.test(s);

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

export const isYmd = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
const MONTHS: Record<InvoiceLang, string[]> = {
  en: ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
  es: ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"],
};
/** "2026-12-29" → "December 29, 2026" / "29 de diciembre de 2026". */
export function longDate(ymd: string | null | undefined, lang: InvoiceLang = "en"): string {
  if (!isYmd(ymd)) return "";
  const y = Number(ymd.slice(0, 4)), m = Number(ymd.slice(5, 7)), d = Number(ymd.slice(8, 10));
  return lang === "es" ? `${d} de ${MONTHS.es[m - 1]} de ${y}` : `${MONTHS.en[m - 1]} ${d}, ${y}`;
}
/** "2026-12-29" → "12/29/2026". */
export const usDate = (ymd: string | null | undefined) => (isYmd(ymd) ? `${ymd.slice(5, 7)}/${ymd.slice(8, 10)}/${ymd.slice(0, 4)}` : "");
export function addDaysYmd(ymd: string, days: number): string {
  const t = new Date(`${ymd}T12:00:00Z`);
  t.setUTCDate(t.getUTCDate() + days);
  return t.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Payments recorded on an invoice
// ---------------------------------------------------------------------------

export const PAY_METHODS = { cash: "Cash", card: "Card", check: "Check", square: "Online (Square)", other: "Other" } as const;
export type PayMethod = keyof typeof PAY_METHODS;
/** What staff can pick: an online Square payment is recorded by MyPCP itself when Square says it's paid. */
export const MANUAL_PAY_METHODS = ["cash", "card", "check", "other"] as const satisfies readonly PayMethod[];
export const PAY_METHODS_ES: Record<PayMethod, string> = { cash: "Efectivo", card: "Tarjeta", check: "Cheque", square: "En línea (Square)", other: "Otro" };

/** Why a payment can't be recorded (null = fine). */
export function paymentProblem(inv: { status: string; totalCents: number; paidCents: number }, amountCents: number): string | null {
  if (inv.status === "draft") return "Issue the invoice before recording a payment.";
  if (inv.status === "void") return "This invoice is void.";
  if (!Number.isInteger(amountCents) || amountCents <= 0) return "Enter the amount that was paid.";
  const due = inv.totalCents - inv.paidCents;
  if (due <= 0) return "This invoice is already paid.";
  if (amountCents > due) return `That's more than the balance (${money(due)}).`;
  return null;
}

/**
 * Who can take a recorded payment back off an invoice: the person who recorded it, the same day, or an
 * admin / office manager. An online Square payment is never removed here (refunds happen in Square).
 */
export function whyCannotRemovePayment(p: { method: string; recordedByUserId: number | null; paidOn: string }, actor: { id: number; role: string }, today: string): string | null {
  if (p.method === "square") return "This was paid online through Square. Refund it in Square.";
  if (actor.role === "admin" || actor.role === "office_manager") return null;
  if (p.recordedByUserId !== actor.id) return "Only the person who recorded this payment, an office manager or an admin can remove it.";
  if (p.paidOn !== today) return "A payment from an earlier day can only be removed by an office manager or an admin.";
  return null;
}

// ---------------------------------------------------------------------------
// Ready to issue?
// ---------------------------------------------------------------------------

export interface IssueCheck {
  customerName: string;
  customerDob: string | null;
  serviceDate: string | null;
  /** "Receipt for insurance or HSA": needs the codes, the provider's NPI and the practice's Tax ID. */
  superbill: boolean;
  lines: { description: string; code: string | null; qty: number; unitCents: number; discountCents: number }[];
  diagnoses: Diagnosis[];
  providerName: string | null;
  providerNpi: string | null;
  taxId: string | null;
}

/** Everything that still has to be filled in before the invoice can be issued (empty = ready). */
export function issueProblems(inv: IssueCheck): string[] {
  const out: string[] = [];
  if (!inv.customerName.trim()) out.push("Pick the patient (or type who it's for).");
  if (!inv.lines.length) out.push("Add at least one line.");
  if (inv.lines.length > MAX_LINES) out.push(`An invoice can have up to ${MAX_LINES} lines.`);
  const t = invoiceTotals(inv.lines);
  if (inv.lines.length && t.totalCents <= 0) out.push("The total is $0.00. Check the prices and discounts.");
  if (t.totalCents > MAX_TOTAL_CENTS) out.push(`The total can't be more than ${money(MAX_TOTAL_CENTS)}.`);
  if (!isYmd(inv.serviceDate)) out.push("Add the date of service.");
  if (inv.superbill) {
    if (!isYmd(inv.customerDob)) out.push("A receipt for insurance needs the patient's date of birth.");
    if (!inv.providerName?.trim()) out.push("A receipt for insurance needs the provider.");
    else if (!inv.providerNpi || !isNpi(inv.providerNpi)) out.push("This provider has no NPI on file. An admin can add it under Price list & settings.");
    if (!inv.taxId || !isTaxId(inv.taxId)) out.push("The practice's Tax ID isn't set. An admin can add it under Price list & settings.");
    if (!inv.diagnoses.length) out.push("A receipt for insurance needs at least one diagnosis code.");
    for (const d of inv.diagnoses) if (!isDiagnosisCode(d.code)) out.push(`"${d.code}" isn't a diagnosis code (for example E11.9).`);
    inv.lines.forEach((l, i) => { if (!l.code) out.push(`Line ${i + 1}: a receipt for insurance needs a procedure code on every line.`); });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Wording on the invoice, the patient's page and the messages (English / Spanish)
// ---------------------------------------------------------------------------

export const INVOICE_TEXT = {
  en: {
    invoice: "INVOICE", receipt: "RECEIPT", superbill: "ITEMIZED RECEIPT", superbillSub: "For insurance or HSA / FSA reimbursement",
    number: "Invoice no.", issued: "Date issued", due: "Due", dueOnReceipt: "Due on receipt", serviceDate: "Date of service", status: "Status",
    billTo: "Bill to", patient: "Patient", dob: "Date of birth", provider: "Provider", npi: "NPI", taxId: "Tax ID", placeOfService: "Place of service", office: "Office (11)",
    diagnoses: "Diagnosis codes (ICD-10)", description: "Description", code: "Code", qty: "Qty", price: "Price", discount: "Discount", amount: "Amount",
    subtotal: "Subtotal", discounts: "Discounts", total: "Total", payments: "Payments received", paid: "Paid", refunded: "Refunded", balance: "Balance due", paidInFull: "PAID IN FULL",
    draft: "DRAFT", void: "VOID", notes: "Notes", listPrice: "list price",
    thanks: "Thank you for choosing us for your care.", thanksDexafit: "Thank you for choosing DexaFit Katy.", questions: (phone: string | null) => (phone ? `Questions about this invoice? Call ${phone}.` : "Questions about this invoice? Call our office."),
    superbillNote: "This receipt lists the services you paid for. You may send it to your insurance plan or HSA / FSA to ask for reimbursement. Reimbursement is decided by your plan and is not guaranteed.",
    page: (i: number, n: number) => `Page ${i} of ${n}`,
    states: { draft: "Draft", unpaid: "Unpaid", partial: "Partly paid", paid: "Paid", void: "Void" } as Record<PayState, string>,
    // The patient's page
    pageTitle: "Your invoice", confirm: "To keep your information private, please confirm it's you.", dobAsk: "Your date of birth", phoneAsk: "Last 4 digits of your phone number",
    open: "View my invoice", wrong: "That doesn't match our records. Please try again.", locked: "Too many tries. Please try again in 30 minutes, or call our office.",
    gone: "This link is no longer active. Please call our office.", download: "Download PDF", payNow: "Pay now", paySafe: "Payments are processed securely by Square.", from: "From",
  },
  es: {
    invoice: "FACTURA", receipt: "RECIBO", superbill: "RECIBO DETALLADO", superbillSub: "Para reembolso del seguro o de su cuenta HSA / FSA",
    number: "Factura n.º", issued: "Fecha de emisión", due: "Vence", dueOnReceipt: "Pago al recibirla", serviceDate: "Fecha del servicio", status: "Estado",
    billTo: "Facturar a", patient: "Paciente", dob: "Fecha de nacimiento", provider: "Proveedor", npi: "NPI", taxId: "Núm. de identificación fiscal", placeOfService: "Lugar del servicio", office: "Consultorio (11)",
    diagnoses: "Códigos de diagnóstico (ICD-10)", description: "Descripción", code: "Código", qty: "Cant.", price: "Precio", discount: "Descuento", amount: "Importe",
    subtotal: "Subtotal", discounts: "Descuentos", total: "Total", payments: "Pagos recibidos", paid: "Pagado", refunded: "Reembolsado", balance: "Saldo pendiente", paidInFull: "PAGADO EN SU TOTALIDAD",
    draft: "BORRADOR", void: "ANULADA", notes: "Notas", listPrice: "precio de lista",
    thanks: "Gracias por confiarnos su cuidado.", thanksDexafit: "Gracias por elegir DexaFit Katy.", questions: (phone: string | null) => (phone ? `¿Preguntas sobre esta factura? Llame al ${phone}.` : "¿Preguntas sobre esta factura? Llame a nuestro consultorio."),
    superbillNote: "Este recibo detalla los servicios que usted pagó. Puede enviarlo a su plan de seguro o a su cuenta HSA / FSA para pedir un reembolso. El reembolso lo decide su plan y no está garantizado.",
    page: (i: number, n: number) => `Página ${i} de ${n}`,
    states: { draft: "Borrador", unpaid: "Sin pagar", partial: "Pago parcial", paid: "Pagada", void: "Anulada" } as Record<PayState, string>,
    pageTitle: "Su factura", confirm: "Para proteger su información, confirme que es usted.", dobAsk: "Su fecha de nacimiento", phoneAsk: "Últimos 4 dígitos de su número de teléfono",
    open: "Ver mi factura", wrong: "Eso no coincide con nuestros registros. Inténtelo de nuevo.", locked: "Demasiados intentos. Inténtelo de nuevo en 30 minutos o llame a nuestro consultorio.",
    gone: "Este enlace ya no está activo. Llame a nuestro consultorio.", download: "Descargar PDF", payNow: "Pagar ahora", paySafe: "Los pagos se procesan de forma segura con Square.", from: "De",
  },
} as const;

/** The heading an invoice prints under: a receipt once it's fully paid; the insurance receipt keeps its own name. */
export function documentTitle(inv: { status: string; totalCents: number; paidCents: number; superbill: boolean }, lang: InvoiceLang): string {
  const t = INVOICE_TEXT[lang];
  if (inv.superbill) return t.superbill;
  return payState(inv) === "paid" ? t.receipt : t.invoice;
}

/**
 * The text / email that carries the link to the patient's invoice page. No amount and nothing about
 * the visit: those are on the page, after the patient confirms who they are.
 */
export function invoiceLinkText(lang: InvoiceLang, business: InvoiceBusiness, url: string, phone: string | null): string {
  const from = INVOICE_BUSINESSES[business];
  return lang === "es"
    ? `${from}: su factura está lista. Véala de forma segura aquí: ${url}${phone ? ` ¿Preguntas? Llame al ${phone}.` : ""}`
    : `${from}: your invoice is ready. View it securely here: ${url}${phone ? ` Questions? Call ${phone}.` : ""}`;
}

// ---------------------------------------------------------------------------
// Settings and the starter price list
// ---------------------------------------------------------------------------

export interface BusinessSettings {
  /** The name on the invoice (the business's legal name, if different). */
  legalName: string;
  /** Federal Tax ID (EIN), printed on receipts for insurance. Typed by an admin. */
  taxId: string;
  /** DexaFit's own address / phone / email (the clinics print the address of the invoice's office). */
  address: string;
  phone: string;
  email: string;
  /** Days until due (0 = due on receipt). */
  dueDays: number;
  /** A line at the bottom of every invoice (how to pay, thanks). */
  footerEn: string;
  footerEs: string;
}
export type InvoiceSettings = Record<InvoiceBusiness, BusinessSettings>;
export const DEFAULT_INVOICE_SETTINGS: InvoiceSettings = {
  mypcp: { legalName: "MyPCP Dr", taxId: "", address: "", phone: "", email: "", dueDays: 0, footerEn: "", footerEs: "" },
  dexafit: { legalName: "DexaFit Katy", taxId: "", address: "", phone: "", email: "", dueDays: 0, footerEn: "", footerEs: "" },
};

export interface StarterItem { business: InvoiceBusiness; kind: LineKind; name: string; nameEs: string; code: string | null; unitCents: number | null }
/**
 * The price list an admin starts from and edits. Only prices the practice already tells patients are
 * filled in (self-pay visits: $120 first visit, $99 follow-up); everything else is "type the amount".
 */
export const STARTER_ITEMS: StarterItem[] = [
  { business: "mypcp", kind: "service", name: "Self-pay office visit, new patient", nameEs: "Consulta sin seguro, paciente nuevo", code: null, unitCents: 12_000 },
  { business: "mypcp", kind: "service", name: "Self-pay office visit, follow-up", nameEs: "Consulta sin seguro, seguimiento", code: null, unitCents: 9_900 },
  { business: "mypcp", kind: "copay", name: "Copay", nameEs: "Copago", code: null, unitCents: null },
  { business: "mypcp", kind: "deductible", name: "Deductible (patient's part of the visit)", nameEs: "Deducible (la parte del paciente por la consulta)", code: null, unitCents: null },
  { business: "mypcp", kind: "coinsurance", name: "Coinsurance", nameEs: "Coaseguro", code: null, unitCents: null },
  { business: "dexafit", kind: "service", name: "DEXA body composition scan", nameEs: "Escaneo DEXA de composición corporal", code: null, unitCents: null },
  { business: "dexafit", kind: "service", name: "Resting metabolic rate (RMR) test", nameEs: "Prueba de metabolismo en reposo (RMR)", code: null, unitCents: null },
  { business: "dexafit", kind: "service", name: "VO2 max test", nameEs: "Prueba de VO2 máx", code: null, unitCents: null },
];

/** Who can make DexaFit Katy invoices and change the price list and settings. */
export const canDexafit = (role: string | null | undefined) => role === "admin";
export const canManageInvoiceSetup = (role: string | null | undefined) => role === "admin";
/** Voiding an issued invoice: an admin or an office manager (for their office). */
export const canVoidIssued = (role: string | null | undefined) => role === "admin" || role === "office_manager";
