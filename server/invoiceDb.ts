// Invoices. A person makes every invoice (self-pay services, a copay, a high-deductible patient's part
// of a visit, a receipt for insurance or an HSA, or a DexaFit Katy sale): nothing is made automatically
// and nothing is read from Master Billing. A draft can be changed freely; issuing gives it a number and
// locks it; after that only payments are recorded on it, and a mistake is fixed by voiding it and
// making a new one. The patient's link opens a page that asks them to confirm who they are first, and
// the text / email that carries the link says nothing about the amount or the visit.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { and, asc, desc, eq, gte, inArray, isNull, like, lte, notInArray, or, sql, type SQL } from "drizzle-orm";
import { getDb } from "./db";
import { ENV } from "./_core/env";
import { appSettings, clinics, fhirPatients, fhirResources, invoiceItems, invoiceLines, invoicePayments, invoices, providers, squarePayments, squareRequests, users } from "../drizzle/schema";
import {
  DEFAULT_INVOICE_SETTINGS, INVOICE_BUSINESSES, MANUAL_PAY_METHODS, MAX_DIAGNOSES, MAX_LINES, STARTER_ITEMS,
  addDaysYmd, canDexafit, canManageInvoiceSetup, canVoidIssued, cleanCode, cleanDiagnoses, cleanTaxId, invoiceLangFrom, invoiceLinkText, invoiceNumber,
  invoiceTotals, isDiagnosisCode, isInvoiceBusiness, isLineKind, isNpi, isPatientShare, isProcedureCode, isTaxId, isYmd, issueProblems, lineProblem, lineTotal,
  payState, paymentProblem, whyCannotRemovePayment,
  type BusinessSettings, type Diagnosis, type InvoiceBusiness, type InvoiceLang, type InvoiceSettings, type InvoiceStatus, type LineInput, type LineKind, type PayMethod, type PayState, type Totals,
} from "../shared/invoices";
import { DEXAFIT, money, type PaymentCategory } from "../shared/payments";
import { formatPhone, normalizePhone } from "../shared/phone";
import { localDateStr } from "../shared/workforce";
import { WorkspaceError, audit, searchSubjects, subjectCare, type WorkspaceActor } from "./workspaceDb";

async function db() {
  const d = await getDb();
  if (!d) throw new Error("Database not available");
  return d;
}

const SETTINGS_KEY = "invoices";
const LINK_DAYS = 60;
const MAX_LINK_TRIES = 5;
const LOCK_MINUTES = 30;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const insertId = (res: unknown) => (res as [{ insertId: number }])[0].insertId;
const affected = (res: unknown) => (res as [{ affectedRows?: number }])[0]?.affectedRows ?? 0;
const tidy = (s: string | null | undefined, max: number) => (s ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const patientIdOf = (key: string | null) => { const m = key?.match(/^p:(\d+)$/); return m ? Number(m[1]) : null; };
type InvoiceRow = typeof invoices.$inferSelect;

// ---------------------------------------------------------------------------
// Settings (admins) and the price list
// ---------------------------------------------------------------------------

export async function getInvoiceSettings(): Promise<InvoiceSettings> {
  const [row] = await (await db()).select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, SETTINGS_KEY)).limit(1);
  const saved = (row?.value ?? {}) as Partial<Record<InvoiceBusiness, Partial<BusinessSettings>>>;
  return {
    mypcp: { ...DEFAULT_INVOICE_SETTINGS.mypcp, ...(saved.mypcp ?? {}) },
    dexafit: { ...DEFAULT_INVOICE_SETTINGS.dexafit, ...(saved.dexafit ?? {}) },
  };
}

function needSetup(actor: WorkspaceActor) {
  if (!canManageInvoiceSetup(actor.role)) throw new WorkspaceError("Only an admin can change the price list and invoice settings.", "FORBIDDEN");
}

export async function saveInvoiceSettings(actor: WorkspaceActor, input: { business: InvoiceBusiness } & Partial<BusinessSettings>) {
  needSetup(actor);
  const all = await getInvoiceSettings();
  const cur = all[input.business];
  const taxId = input.taxId == null ? cur.taxId : cleanTaxId(input.taxId);
  if (taxId && !isTaxId(taxId)) throw new WorkspaceError("A Tax ID has 9 digits, like 12-3456789.");
  const dueDays = input.dueDays == null ? cur.dueDays : Math.round(input.dueDays);
  if (!(dueDays >= 0 && dueDays <= 90)) throw new WorkspaceError("Days until due must be 0 to 90.");
  const next: BusinessSettings = {
    legalName: tidy(input.legalName ?? cur.legalName, 160) || DEFAULT_INVOICE_SETTINGS[input.business].legalName,
    taxId,
    address: tidy(input.address ?? cur.address, 255),
    phone: tidy(input.phone ?? cur.phone, 32),
    email: tidy(input.email ?? cur.email, 255).toLowerCase(),
    dueDays,
    footerEn: tidy(input.footerEn ?? cur.footerEn, 400),
    footerEs: tidy(input.footerEs ?? cur.footerEs, 400),
  };
  const value = { ...all, [input.business]: next };
  await (await db()).insert(appSettings).values({ key: SETTINGS_KEY, value, updatedByUserId: actor.id }).onDuplicateKeyUpdate({ set: { value, updatedByUserId: actor.id } });
  await audit(actor, "manage_payment", { entityType: "invoiceSettings", description: `Invoice settings changed (${INVOICE_BUSINESSES[input.business]})` });
  return { ok: true };
}

/** The first time anyone opens Invoices: the starter price list (admins edit it from there). */
async function ensureStarterItems() {
  const d = await db();
  const [n] = await d.select({ n: sql<number>`count(*)` }).from(invoiceItems);
  if (Number(n?.n ?? 0) > 0) return;
  await d.insert(invoiceItems).values(STARTER_ITEMS.map((x, i) => ({ business: x.business, kind: x.kind, name: x.name, nameEs: x.nameEs, code: x.code, unitCents: x.unitCents, active: true, sortOrder: (i + 1) * 10 })));
}

const itemView = (x: typeof invoiceItems.$inferSelect) => ({
  id: x.id, business: x.business as InvoiceBusiness, kind: (isLineKind(x.kind) ? x.kind : "other") as LineKind, name: x.name, nameEs: x.nameEs ?? "", code: x.code ?? "",
  unitCents: x.unitCents, active: x.active, sortOrder: x.sortOrder,
});

async function itemsFor(actor: WorkspaceActor, includeInactive: boolean) {
  await ensureStarterItems();
  const rows = await (await db()).select().from(invoiceItems).orderBy(asc(invoiceItems.business), asc(invoiceItems.sortOrder), asc(invoiceItems.id));
  return rows.filter((x) => (includeInactive || x.active) && (x.business !== "dexafit" || canDexafit(actor.role))).map(itemView);
}

export async function saveInvoiceItem(actor: WorkspaceActor, input: { id?: number | null; business: InvoiceBusiness; kind: LineKind; name: string; nameEs?: string | null; code?: string | null; unitCents: number | null; active: boolean; sortOrder?: number | null }) {
  needSetup(actor);
  const name = tidy(input.name, 160);
  if (!name) throw new WorkspaceError("Give the item a name.");
  const code = input.code ? cleanCode(input.code) : "";
  if (code && !isProcedureCode(code)) throw new WorkspaceError(`"${input.code}" isn't a procedure code (for example 99213 or G0439).`);
  if (input.unitCents != null && !(Number.isInteger(input.unitCents) && input.unitCents >= 0 && input.unitCents <= 5_000_000)) throw new WorkspaceError("That price isn't a usable amount.");
  const d = await db();
  const values = { business: input.business, kind: input.kind, name, nameEs: tidy(input.nameEs, 160) || null, code: code || null, unitCents: input.unitCents, active: input.active, updatedByUserId: actor.id };
  let id = input.id ?? null;
  if (id) {
    const [cur] = await d.select().from(invoiceItems).where(eq(invoiceItems.id, id)).limit(1);
    if (!cur) throw new WorkspaceError("That item wasn't found.", "NOT_FOUND");
    await d.update(invoiceItems).set({ ...values, business: cur.business, sortOrder: input.sortOrder ?? cur.sortOrder }).where(eq(invoiceItems.id, id));
  } else {
    const [m] = await d.select({ n: sql<number>`COALESCE(MAX(${invoiceItems.sortOrder}), 0)` }).from(invoiceItems).where(eq(invoiceItems.business, input.business));
    id = insertId(await d.insert(invoiceItems).values({ ...values, sortOrder: input.sortOrder ?? Number(m?.n ?? 0) + 10 }));
  }
  await audit(actor, "manage_payment", { entityType: "invoiceItem", entityId: id, description: `Price list: "${name}" ${input.unitCents == null ? "(amount typed each time)" : money(input.unitCents)}${input.active ? "" : " (switched off)"}` });
  return { id };
}

export async function setProviderNpi(actor: WorkspaceActor, input: { providerId: number; npi: string }) {
  needSetup(actor);
  const npi = input.npi.replace(/\D/g, "");
  if (npi && !isNpi(npi)) throw new WorkspaceError("An NPI has 10 digits.");
  const d = await db();
  const [p] = await d.select({ id: providers.id, name: providers.name }).from(providers).where(eq(providers.id, input.providerId)).limit(1);
  if (!p) throw new WorkspaceError("That provider wasn't found.", "NOT_FOUND");
  await d.update(providers).set({ npi: npi || null }).where(eq(providers.id, p.id));
  await audit(actor, "manage_access", { entityType: "provider", entityId: p.id, description: `NPI ${npi ? "set" : "cleared"} for ${p.name}` });
  return { ok: true };
}

const providerPrintName = (p: { name: string; title: string | null; letterName: string | null }) => p.letterName?.trim() || [p.name, p.title].filter(Boolean).join(", ");

async function clinicsInScope(actor: WorkspaceActor) {
  const all = await (await db()).select({ id: clinics.id, name: clinics.name, address: clinics.address, phone: clinics.phone }).from(clinics).orderBy(asc(clinics.name));
  return actor.clinicIds === null ? all : all.filter((c) => actor.clinicIds!.includes(c.id));
}

/** Everything the Invoices pages need to start: who can do what, the offices, the providers, the price list. */
export async function invoiceSetup(actor: WorkspaceActor) {
  const d = await db();
  const admin = canManageInvoiceSetup(actor.role);
  const settings = await getInvoiceSettings();
  const provs = await d.select({ id: providers.id, name: providers.name, title: providers.title, letterName: providers.letterName, npi: providers.npi, clinicId: providers.clinicId }).from(providers).orderBy(asc(providers.name));
  const { squareStatus } = await import("./squareDb");
  const sq = await squareStatus(actor).catch(() => null);
  const { practiceMailSender } = await import("./gmailSync");
  const canEmail = (await practiceMailSender().catch(() => ({ canSend: false }))).canSend;
  return {
    today: localDateStr(),
    businesses: (canDexafit(actor.role) ? ["mypcp", "dexafit"] : ["mypcp"]) as InvoiceBusiness[],
    isAdmin: admin,
    canVoidIssued: canVoidIssued(actor.role),
    clinics: (await clinicsInScope(actor)).map((c) => ({ id: c.id, name: c.name, address: c.address ?? "", phone: c.phone ? formatPhone(c.phone) : "" })),
    providers: provs.map((p) => ({ id: p.id, name: providerPrintName(p), clinicId: p.clinicId, hasNpi: !!p.npi && isNpi(p.npi), npi: admin ? p.npi ?? "" : null })),
    items: await itemsFor(actor, admin),
    // The Tax ID prints on receipts for insurance; only admins see and change it here.
    settings: admin ? settings : null,
    taxIdSet: { mypcp: isTaxId(settings.mypcp.taxId), dexafit: isTaxId(settings.dexafit.taxId) },
    dueDays: { mypcp: settings.mypcp.dueDays, dexafit: settings.dexafit.dueDays },
    square: { configured: !!sq?.configured, env: sq?.env ?? "sandbox" },
    canEmail,
  };
}

// ---------------------------------------------------------------------------
// Who may see an invoice
// ---------------------------------------------------------------------------

function inScope(actor: WorkspaceActor, inv: { business: string; clinicId: number | null }) {
  if (inv.business === "dexafit") return canDexafit(actor.role);
  return !actor.clinicIds || (inv.clinicId != null && actor.clinicIds.includes(inv.clinicId));
}

async function load(actor: WorkspaceActor, id: number): Promise<InvoiceRow> {
  const [inv] = await (await db()).select().from(invoices).where(eq(invoices.id, id)).limit(1);
  if (!inv || !inScope(actor, inv)) throw new WorkspaceError("That invoice isn't available.", "NOT_FOUND");
  return inv;
}

function checkClinic(actor: WorkspaceActor, business: InvoiceBusiness, clinicId: number | null) {
  if (business === "dexafit") return null;
  if (clinicId != null && actor.clinicIds && !actor.clinicIds.includes(clinicId)) throw new WorkspaceError("You can only make invoices for your office.", "FORBIDDEN");
  return clinicId;
}

/** The patient as MyPCP knows them (name, date of birth, contact, language, office), for a new invoice. */
async function customerOf(actor: WorkspaceActor, subjectKey: string) {
  const care = await subjectCare(subjectKey);
  if (!care) throw new WorkspaceError("That patient wasn't found.", "NOT_FOUND");
  if (actor.clinicIds && (care.clinicId == null || !actor.clinicIds.includes(care.clinicId))) throw new WorkspaceError("That patient isn't at your office.", "FORBIDDEN");
  const { intakeContact } = await import("./intakeDb");
  const c = await intakeContact(actor, subjectKey).catch(() => null);
  const pid = care.patientId ?? null;
  const [f] = await (await db()).select({ address: fhirPatients.address }).from(fhirPatients)
    .where(pid ? eq(fhirPatients.patientId, pid) : eq(fhirPatients.subjectKey, subjectKey)).limit(1);
  return {
    subjectKey, patientId: pid, name: care.name, dob: c?.dob && isYmd(c.dob) ? c.dob : null, phone: c?.phone ? formatPhone(c.phone) : "", email: c?.email ?? "",
    address: f?.address ?? "", language: invoiceLangFrom(c?.language), clinicId: care.clinicId ?? null,
  };
}

export async function invoiceCustomer(actor: WorkspaceActor, subjectKey: string) {
  const c = await customerOf(actor, subjectKey);
  await audit(actor, "view_patient", { entityType: "invoice", description: `Patient picked for an invoice (${c.name})` });
  return c;
}

export async function invoicePatientSearch(actor: WorkspaceActor, q: string) {
  return searchSubjects(q, 15, actor.clinicIds);
}

// ---------------------------------------------------------------------------
// The header an invoice prints under
// ---------------------------------------------------------------------------

export interface InvoiceHeader { name: string; legalName: string; office: string; address: string; phone: string; email: string; taxId: string; footerEn: string; footerEs: string }

async function headerFor(business: InvoiceBusiness, clinicId: number | null, settings: InvoiceSettings): Promise<InvoiceHeader> {
  const s = settings[business];
  const base = { name: INVOICE_BUSINESSES[business], legalName: s.legalName, taxId: s.taxId, footerEn: s.footerEn, footerEs: s.footerEs };
  if (business === "dexafit") return { ...base, office: "", address: s.address, phone: s.phone ? formatPhone(s.phone) : "", email: s.email };
  const [c] = clinicId ? await (await db()).select({ name: clinics.name, address: clinics.address, phone: clinics.phone }).from(clinics).where(eq(clinics.id, clinicId)).limit(1) : [];
  return { ...base, office: c?.name ?? "", address: (c?.address ?? "").replace(/\s*\n\s*/g, ", "), phone: c?.phone ? formatPhone(c.phone) : s.phone ? formatPhone(s.phone) : "", email: s.email };
}

// ---------------------------------------------------------------------------
// Reading an invoice
// ---------------------------------------------------------------------------

export interface InvoiceView {
  id: number; business: InvoiceBusiness; number: string | null; status: InvoiceStatus; state: PayState; superbill: boolean;
  subjectKey: string | null; patientId: number | null;
  customer: { name: string; dob: string | null; address: string; phone: string; email: string };
  clinicId: number | null; providerId: number | null; provider: { name: string; npi: string } | null;
  serviceDate: string | null; issueDate: string | null; dueDate: string | null; language: InvoiceLang;
  diagnoses: Diagnosis[]; notes: string;
  lines: { id: number; itemId: number | null; kind: LineKind; description: string; code: string; qty: number; unitCents: number; listCents: number | null; discountCents: number; totalCents: number }[];
  totals: Totals;
  payments: { id: number; amountCents: number; refundedCents: number; method: PayMethod; reference: string; paidOn: string; note: string; by: string | null; recordedByUserId: number | null }[];
  header: InvoiceHeader;
  voidReason: string | null;
}

async function viewOf(inv: InvoiceRow): Promise<InvoiceView> {
  const d = await db();
  const lines = await d.select().from(invoiceLines).where(eq(invoiceLines.invoiceId, inv.id)).orderBy(asc(invoiceLines.sortOrder), asc(invoiceLines.id));
  const pays = await d.select({ p: invoicePayments, by: users.name }).from(invoicePayments).leftJoin(users, eq(users.id, invoicePayments.recordedByUserId))
    .where(and(eq(invoicePayments.invoiceId, inv.id), isNull(invoicePayments.removedAt))).orderBy(asc(invoicePayments.paidOn), asc(invoicePayments.id));
  const business = (isInvoiceBusiness(inv.business) ? inv.business : "mypcp") as InvoiceBusiness;
  let provider: InvoiceView["provider"] = null;
  if (inv.status !== "draft") provider = inv.providerName ? { name: inv.providerName, npi: inv.providerNpi ?? "" } : null;
  else if (inv.providerId) {
    const [p] = await d.select({ name: providers.name, title: providers.title, letterName: providers.letterName, npi: providers.npi }).from(providers).where(eq(providers.id, inv.providerId)).limit(1);
    if (p) provider = { name: providerPrintName(p), npi: p.npi ?? "" };
  }
  // An issued invoice keeps the header it was issued with; a draft shows today's.
  const header = inv.status !== "draft" && inv.header ? (inv.header as InvoiceHeader) : await headerFor(business, inv.clinicId, await getInvoiceSettings());
  const status = inv.status as InvoiceStatus;
  return {
    id: inv.id, business, number: inv.number, status, state: payState(inv), superbill: inv.superbill,
    subjectKey: inv.subjectKey, patientId: inv.patientId,
    customer: { name: inv.customerName, dob: inv.customerDob, address: inv.customerAddress ?? "", phone: inv.customerPhone ?? "", email: inv.customerEmail ?? "" },
    clinicId: inv.clinicId, providerId: inv.providerId, provider,
    serviceDate: inv.serviceDate, issueDate: inv.issueDate, dueDate: inv.dueDate, language: invoiceLangFrom(inv.language),
    diagnoses: ((inv.diagnoses as Diagnosis[] | null) ?? []), notes: inv.notes ?? "",
    lines: lines.map((l) => ({ id: l.id, itemId: l.itemId, kind: (isLineKind(l.kind) ? l.kind : "other") as LineKind, description: l.description, code: l.code ?? "", qty: l.qty, unitCents: l.unitCents, listCents: l.listCents, discountCents: l.discountCents, totalCents: l.totalCents })),
    totals: invoiceTotals(lines, inv.paidCents),
    payments: pays.map(({ p, by }) => ({ id: p.id, amountCents: p.amountCents, refundedCents: p.refundedCents, method: p.method as PayMethod, reference: p.reference ?? "", paidOn: p.paidOn, note: p.note ?? "", by, recordedByUserId: p.recordedByUserId })),
    header,
    voidReason: inv.voidReason,
  };
}

/** What still has to be filled in before a draft can be issued. */
async function problemsOf(v: InvoiceView): Promise<string[]> {
  const out = issueProblems({
    customerName: v.customer.name, customerDob: v.customer.dob, serviceDate: v.serviceDate, superbill: v.superbill,
    lines: v.lines, diagnoses: v.diagnoses, providerName: v.provider?.name ?? null, providerNpi: v.provider?.npi ?? null, taxId: v.header.taxId,
  });
  if (v.business === "mypcp" && !v.clinicId) out.push("Pick the office.");
  if (v.business === "mypcp" && v.clinicId && !v.header.address) out.push("This office has no address on file. An admin can add it under Clinics.");
  if (v.business === "dexafit" && !v.header.address) out.push("DexaFit Katy's address isn't set. Add it under Price list & settings.");
  return out;
}

/** The open Square payment link on an invoice, if there is one. */
async function payLinkOf(inv: InvoiceRow) {
  if (!inv.payRequestId) return null;
  const [r] = await (await db()).select({ id: squareRequests.id, status: squareRequests.status, url: squareRequests.url, amountCents: squareRequests.amountCents }).from(squareRequests).where(eq(squareRequests.id, inv.payRequestId)).limit(1);
  return r ? { id: r.id, status: r.status, url: r.url, amountCents: r.amountCents } : null;
}

export async function getInvoice(actor: WorkspaceActor, id: number) {
  let inv = await load(actor, id);
  if (inv.status === "issued") { if (await syncSquarePayment(inv.id, { ask: true }).catch(() => false)) inv = await load(actor, id); }
  const v = await viewOf(inv);
  const today = localDateStr();
  const pay = await payLinkOf(inv);
  const issuedByMeToday = inv.issuedByUserId === actor.id && inv.issueDate === today;
  return {
    ...v,
    problems: inv.status === "draft" ? await problemsOf(v) : [],
    payments: v.payments.map((p) => ({ ...p, cannotRemove: whyCannotRemovePayment(p, actor, today) })),
    payLink: pay && pay.status === "open" && pay.url ? { url: pay.url, amountCents: pay.amountCents } : null,
    overpaidCents: Math.max(0, inv.paidCents - inv.totalCents),
    sent: inv.sentAt ? { via: inv.sentVia, to: inv.sentTo, at: inv.sentAt.toISOString(), viewedAt: inv.viewedAt?.toISOString() ?? null } : null,
    canVoid: inv.status === "issued" && (canVoidIssued(actor.role) || issuedByMeToday),
    canConfirm: !!(inv.customerDob || normalizePhone(inv.customerPhone)),
    createdAt: inv.createdAt.toISOString(),
  };
}

export interface ListInput { business?: InvoiceBusiness | null; state?: PayState | "open" | "all" | null; clinicId?: number | null; q?: string | null; from?: string | null; to?: string | null }

export async function listInvoices(actor: WorkspaceActor, input: ListInput) {
  const d = await db();
  const business: InvoiceBusiness = input.business === "dexafit" && canDexafit(actor.role) ? "dexafit" : "mypcp";
  const day = sql<string>`COALESCE(${invoices.issueDate}, ${invoices.serviceDate}, DATE_FORMAT(${invoices.createdAt}, '%Y-%m-%d'))`;
  const conds: SQL[] = [eq(invoices.business, business)];
  if (business === "mypcp" && actor.clinicIds) conds.push(actor.clinicIds.length ? inArray(invoices.clinicId, actor.clinicIds) : sql`false`);
  if (business === "mypcp" && input.clinicId) conds.push(eq(invoices.clinicId, input.clinicId));
  const q = tidy(input.q, 100);
  if (q) conds.push(or(like(invoices.number, `%${q}%`), like(invoices.customerName, `%${q}%`))!);
  else {
    if (isYmd(input.from)) conds.push(gte(day, input.from));
    if (isYmd(input.to)) conds.push(lte(day, input.to));
  }
  const rows = await d.select({
    id: invoices.id, number: invoices.number, status: invoices.status, superbill: invoices.superbill, customerName: invoices.customerName, clinicId: invoices.clinicId,
    serviceDate: invoices.serviceDate, issueDate: invoices.issueDate, dueDate: invoices.dueDate, totalCents: invoices.totalCents, paidCents: invoices.paidCents,
    sentVia: invoices.sentVia, viewedAt: invoices.viewedAt, createdAt: invoices.createdAt, by: users.name,
  }).from(invoices).leftJoin(users, eq(users.id, invoices.createdByUserId)).where(and(...conds)).orderBy(desc(invoices.createdAt)).limit(1000);
  const all = rows.map((r) => ({ ...r, state: payState(r), balanceCents: r.status === "issued" ? Math.max(0, r.totalCents - r.paidCents) : 0, createdAt: r.createdAt.toISOString(), viewedAt: r.viewedAt?.toISOString() ?? null }));
  const counts: Record<PayState, number> = { draft: 0, unpaid: 0, partial: 0, paid: 0, void: 0 };
  for (const r of all) counts[r.state]++;
  const want = input.state ?? "all";
  const shown = all.filter((r) => want === "all" ? true : want === "open" ? r.state === "unpaid" || r.state === "partial" : r.state === want);
  const issued = all.filter((r) => r.status === "issued");
  return {
    business,
    rows: shown.slice(0, 300),
    more: shown.length > 300,
    counts,
    totals: { billedCents: issued.reduce((s, r) => s + r.totalCents, 0), paidCents: issued.reduce((s, r) => s + Math.min(r.paidCents, r.totalCents), 0), openCents: issued.reduce((s, r) => s + r.balanceCents, 0) },
  };
}

/** A patient's invoices (their page and their folder). */
export async function subjectInvoices(actor: WorkspaceActor, subjectKey: string) {
  const care = await subjectCare(subjectKey);
  if (!care) throw new WorkspaceError("That patient wasn't found.", "NOT_FOUND");
  const pid = patientIdOf(subjectKey) ?? care.patientId ?? null;
  const rows = await (await db()).select({
    id: invoices.id, number: invoices.number, status: invoices.status, superbill: invoices.superbill, clinicId: invoices.clinicId, business: invoices.business,
    serviceDate: invoices.serviceDate, issueDate: invoices.issueDate, totalCents: invoices.totalCents, paidCents: invoices.paidCents, createdAt: invoices.createdAt,
  }).from(invoices).where(and(eq(invoices.business, "mypcp"), pid ? or(eq(invoices.patientId, pid), eq(invoices.subjectKey, subjectKey))! : eq(invoices.subjectKey, subjectKey)))
    .orderBy(desc(invoices.createdAt)).limit(100);
  return rows.filter((r) => inScope(actor, r)).map((r) => ({ ...r, state: payState(r), balanceCents: r.status === "issued" ? Math.max(0, r.totalCents - r.paidCents) : 0, createdAt: r.createdAt.toISOString() }));
}

// ---------------------------------------------------------------------------
// Drafts
// ---------------------------------------------------------------------------

export async function createInvoice(actor: WorkspaceActor, input: { business: InvoiceBusiness; subjectKey?: string | null; clinicId?: number | null }) {
  if (input.business === "dexafit" && !canDexafit(actor.role)) throw new WorkspaceError("Only an admin can make DexaFit Katy invoices.", "FORBIDDEN");
  const c = input.business === "mypcp" && input.subjectKey ? await customerOf(actor, input.subjectKey) : null;
  const mine = actor.clinicIds?.length === 1 ? actor.clinicIds[0]! : null;
  const clinicId = checkClinic(actor, input.business, input.clinicId ?? c?.clinicId ?? mine ?? null);
  const id = insertId(await (await db()).insert(invoices).values({
    business: input.business, status: "draft", superbill: false,
    subjectKey: c?.subjectKey ?? null, patientId: c?.patientId ?? null,
    customerName: c?.name ?? "", customerDob: c?.dob ?? null, customerAddress: c?.address || null, customerPhone: c?.phone || null, customerEmail: c?.email || null,
    clinicId, serviceDate: localDateStr(), language: c?.language ?? "en", diagnoses: [], createdByUserId: actor.id,
  }));
  await audit(actor, "manage_payment", { entityType: "invoice", entityId: id, description: `Invoice started${c ? ` (${c.name})` : ""}` });
  return { id };
}

export interface DraftInput {
  id: number;
  superbill: boolean;
  subjectKey: string | null;
  customerName: string; customerDob: string | null; customerAddress: string; customerPhone: string; customerEmail: string;
  clinicId: number | null; providerId: number | null;
  serviceDate: string | null; dueDate: string | null;
  language: InvoiceLang;
  diagnoses: { code: string; text?: string | null }[];
  notes: string;
  lines: LineInput[];
}

export async function saveDraft(actor: WorkspaceActor, input: DraftInput) {
  const inv = await load(actor, input.id);
  if (inv.status !== "draft") throw new WorkspaceError("This invoice has been issued and can't be changed. To fix a mistake, void it and make a new one.");
  const business = inv.business as InvoiceBusiness;
  const d = await db();

  // Who it's for: a picked patient keeps the name and date of birth MyPCP has; a typed customer is as typed.
  let subjectKey: string | null = null, patientId: number | null = null;
  let name = tidy(input.customerName, 255), dob = isYmd(input.customerDob) ? input.customerDob : null;
  if (business === "mypcp" && input.subjectKey) {
    const c = await customerOf(actor, input.subjectKey);
    subjectKey = c.subjectKey; patientId = c.patientId; name = c.name; dob = c.dob ?? dob;
  }
  if (dob && dob > localDateStr()) throw new WorkspaceError("The date of birth can't be in the future.");
  const email = tidy(input.customerEmail, 255).toLowerCase();
  if (email && !/^[^\s@<>",]+@[^\s@<>",]+\.[^\s@<>",]+$/.test(email)) throw new WorkspaceError("That email address doesn't look right.");
  const clinicId = checkClinic(actor, business, input.clinicId);
  if (clinicId != null) {
    const [c] = await d.select({ id: clinics.id }).from(clinics).where(eq(clinics.id, clinicId)).limit(1);
    if (!c) throw new WorkspaceError("That office wasn't found.");
  }
  if (input.providerId != null) {
    const [p] = await d.select({ id: providers.id }).from(providers).where(eq(providers.id, input.providerId)).limit(1);
    if (!p) throw new WorkspaceError("That provider wasn't found.");
  }
  if (input.serviceDate && !isYmd(input.serviceDate)) throw new WorkspaceError("The date of service isn't a date.");
  if (isYmd(input.serviceDate) && input.serviceDate > addDaysYmd(localDateStr(), 1)) throw new WorkspaceError("The date of service can't be in the future.");
  if (input.dueDate && !isYmd(input.dueDate)) throw new WorkspaceError("The due date isn't a date.");

  // Diagnosis codes: as typed or picked by the person making the invoice.
  const diagnoses = cleanDiagnoses(input.diagnoses);
  if (diagnoses.length > MAX_DIAGNOSES) throw new WorkspaceError(`An invoice can list up to ${MAX_DIAGNOSES} diagnosis codes.`);
  for (const x of diagnoses) if (!isDiagnosisCode(x.code)) throw new WorkspaceError(`"${x.code}" isn't a diagnosis code (for example E11.9).`);

  // Lines: the list price comes from the price list itself, so a changed price always shows against it.
  if (input.lines.length > MAX_LINES) throw new WorkspaceError(`An invoice can have up to ${MAX_LINES} lines.`);
  const itemIds = Array.from(new Set(input.lines.map((l) => l.itemId).filter((x): x is number => !!x)));
  const items = new Map(itemIds.length ? (await d.select().from(invoiceItems).where(inArray(invoiceItems.id, itemIds))).map((x) => [x.id, x]) : []);
  const rows = input.lines.map((l, i) => {
    const why = lineProblem(l, i + 1);
    if (why) throw new WorkspaceError(why);
    const item = l.itemId ? items.get(l.itemId) : null;
    if (l.itemId && (!item || item.business !== business)) throw new WorkspaceError(`Line ${i + 1}: that price-list item wasn't found.`);
    const code = l.code ? cleanCode(l.code) : "";
    const discountCents = l.discountCents ?? 0;
    return {
      invoiceId: inv.id, sortOrder: i, itemId: item?.id ?? null, kind: l.kind, description: tidy(l.description, 255), code: code || null, qty: l.qty,
      unitCents: l.unitCents, listCents: item?.unitCents ?? null, discountCents, totalCents: lineTotal({ qty: l.qty, unitCents: l.unitCents, discountCents }),
    };
  });
  const t = invoiceTotals(rows);

  await d.transaction(async (tx) => {
    const res = await tx.update(invoices).set({
      superbill: business === "mypcp" && input.superbill, subjectKey, patientId,
      customerName: name, customerDob: dob, customerAddress: tidy(input.customerAddress, 255) || null, customerPhone: tidy(input.customerPhone, 32) || null, customerEmail: email || null,
      clinicId, providerId: input.providerId ?? null, serviceDate: input.serviceDate || null, dueDate: input.dueDate || null, language: invoiceLangFrom(input.language),
      diagnoses, notes: (input.notes ?? "").replace(/\r/g, "").trim().slice(0, 1000) || null,
      subtotalCents: t.subtotalCents, discountCents: t.discountCents, totalCents: t.totalCents,
    }).where(and(eq(invoices.id, inv.id), eq(invoices.status, "draft")));
    if (!affected(res)) throw new WorkspaceError("This invoice was issued a moment ago and can't be changed.");
    await tx.delete(invoiceLines).where(eq(invoiceLines.invoiceId, inv.id));
    if (rows.length) await tx.insert(invoiceLines).values(rows);
  });
  return { ok: true };
}

/** A draft that was never issued can simply be thrown away. */
export async function discardDraft(actor: WorkspaceActor, id: number) {
  const inv = await load(actor, id);
  if (inv.status !== "draft") throw new WorkspaceError("Only a draft can be thrown away. An issued invoice is voided instead.");
  const d = await db();
  await d.transaction(async (tx) => {
    await tx.delete(invoiceLines).where(eq(invoiceLines.invoiceId, id));
    const res = await tx.delete(invoices).where(and(eq(invoices.id, id), eq(invoices.status, "draft")));
    // Issued by someone else a moment ago: undo, so its lines stay.
    if (!affected(res)) throw new WorkspaceError("This invoice was just issued, so it can't be thrown away.");
  });
  await audit(actor, "manage_payment", { entityType: "invoice", entityId: id, description: `Draft invoice thrown away${inv.customerName ? ` (${inv.customerName})` : ""}` });
  return { ok: true };
}

/** A new draft with the same patient and lines (to fix a voided invoice, or to bill the same thing again). */
export async function copyInvoice(actor: WorkspaceActor, id: number) {
  const inv = await load(actor, id);
  const d = await db();
  const lines = await d.select().from(invoiceLines).where(eq(invoiceLines.invoiceId, id)).orderBy(asc(invoiceLines.sortOrder));
  const newId = insertId(await d.insert(invoices).values({
    business: inv.business, status: "draft", superbill: inv.superbill, subjectKey: inv.subjectKey, patientId: inv.patientId,
    customerName: inv.customerName, customerDob: inv.customerDob, customerAddress: inv.customerAddress, customerPhone: inv.customerPhone, customerEmail: inv.customerEmail,
    clinicId: inv.clinicId, providerId: inv.providerId, serviceDate: inv.serviceDate, language: inv.language, diagnoses: inv.diagnoses ?? [], notes: inv.notes,
    subtotalCents: inv.subtotalCents, discountCents: inv.discountCents, totalCents: inv.totalCents, createdByUserId: actor.id,
  }));
  if (lines.length) await d.insert(invoiceLines).values(lines.map(({ id: _id, invoiceId: _inv, ...l }) => ({ ...l, invoiceId: newId })));
  await audit(actor, "manage_payment", { entityType: "invoice", entityId: newId, description: `Invoice copied from ${inv.number ?? `draft ${inv.id}`}` });
  return { id: newId };
}

/** The diagnoses on the patient's chart that carry an ICD-10 code, for the person to pick from (never applied on their own). */
export async function chartDiagnoses(actor: WorkspaceActor, id: number) {
  const inv = await load(actor, id);
  if (inv.status !== "draft" || !inv.superbill || !inv.subjectKey) return [];
  const rows = await (await db()).select({ title: fhirResources.title, code: fhirResources.code, status: fhirResources.status, date: fhirResources.date }).from(fhirResources)
    .where(and(eq(fhirResources.section, "Condition"), eq(fhirResources.subjectKey, inv.subjectKey), notInArray(fhirResources.status, ["resolved", "inactive", "remission", "entered-in-error"])))
    .orderBy(desc(fhirResources.date)).limit(200);
  const out = cleanDiagnoses(rows.filter((r) => r.code && r.title).map((r) => ({ code: r.code!, text: r.title }))).filter((x) => isDiagnosisCode(x.code));
  await audit(actor, "view_patient", { entityType: "invoice", entityId: id, description: "Chart diagnoses listed for a receipt for insurance" });
  return out.slice(0, 40);
}

// ---------------------------------------------------------------------------
// Issue, pay, void
// ---------------------------------------------------------------------------

const isDuplicate = (e: unknown) => /ER_DUP_ENTRY|Duplicate entry/i.test(`${(e as { code?: string })?.code ?? ""} ${(e as Error)?.message ?? ""} ${((e as { cause?: { code?: string; message?: string } })?.cause?.code ?? "")} ${((e as { cause?: { message?: string } })?.cause?.message ?? "")}`);

export async function issueInvoice(actor: WorkspaceActor, id: number) {
  const inv = await load(actor, id);
  if (inv.status !== "draft") throw new WorkspaceError(inv.status === "void" ? "This invoice is void." : "This invoice has already been issued.");
  const v = await viewOf(inv);
  const problems = await problemsOf(v);
  if (problems.length) throw new WorkspaceError(problems[0]!);
  const d = await db();
  const settings = await getInvoiceSettings();
  const today = localDateStr();
  const year = Number(today.slice(0, 4));
  const dueDate = inv.dueDate && inv.dueDate >= today ? inv.dueDate : addDaysYmd(today, settings[v.business].dueDays);
  // The Tax ID prints only on a receipt for insurance.
  const header: InvoiceHeader = { ...v.header, taxId: v.superbill ? v.header.taxId : "" };
  let number = "";
  for (let attempt = 0; ; attempt++) {
    const [m] = await d.select({ n: sql<number>`COALESCE(MAX(${invoices.numberSeq}), 0)` }).from(invoices).where(and(eq(invoices.business, v.business), eq(invoices.numberYear, year)));
    const seq = Number(m?.n ?? 0) + 1;
    number = invoiceNumber(v.business, year, seq);
    try {
      const res = await d.update(invoices).set({
        status: "issued", number, numberYear: year, numberSeq: seq, issueDate: today, dueDate, issuedAt: new Date(), issuedByUserId: actor.id,
        providerName: v.provider?.name ?? null, providerNpi: v.provider?.npi || null, header,
        subtotalCents: v.totals.subtotalCents, discountCents: v.totals.discountCents, totalCents: v.totals.totalCents, paidCents: 0,
      }).where(and(eq(invoices.id, id), eq(invoices.status, "draft")));
      if (!affected(res)) throw new WorkspaceError("This invoice has already been issued.");
      break;
    } catch (e) {
      // Two people issuing at the same moment: take the next number.
      if (isDuplicate(e) && attempt < 6) continue;
      throw e;
    }
  }
  const changed = v.lines.filter((l) => l.listCents != null && l.listCents !== l.unitCents).length;
  const off = v.totals.discountCents;
  await audit(actor, "manage_payment", {
    entityType: "invoice", entityId: id,
    description: `Invoice ${number} issued for ${money(v.totals.totalCents)} (${v.customer.name})${changed ? `; ${changed} price${changed === 1 ? "" : "s"} changed from the list` : ""}${off ? `; ${money(off)} in discounts` : ""}`,
  });
  return { number };
}

export async function recordPayment(actor: WorkspaceActor, input: { id: number; amountCents: number; method: PayMethod; reference?: string | null; paidOn?: string | null; note?: string | null }) {
  const inv = await load(actor, input.id);
  if (!(MANUAL_PAY_METHODS as readonly string[]).includes(input.method)) throw new WorkspaceError("Pick how it was paid.");
  const why = paymentProblem(inv, input.amountCents);
  if (why) throw new WorkspaceError(why);
  const today = localDateStr();
  const paidOn = input.paidOn && isYmd(input.paidOn) ? input.paidOn : today;
  if (paidOn > today) throw new WorkspaceError("The payment date can't be in the future.");
  if (inv.issueDate && paidOn < addDaysYmd(inv.issueDate, -366)) throw new WorkspaceError("Check the payment date.");
  const d = await db();
  const paymentId = await d.transaction(async (tx) => {
    // Never more than the balance, even if two people record at once.
    const res = await tx.update(invoices).set({ paidCents: sql`${invoices.paidCents} + ${input.amountCents}` })
      .where(and(eq(invoices.id, inv.id), eq(invoices.status, "issued"), sql`${invoices.paidCents} + ${input.amountCents} <= ${invoices.totalCents}`));
    if (!affected(res)) throw new WorkspaceError("That's more than the balance now. Refresh and check what's already been paid.");
    return insertId(await tx.insert(invoicePayments).values({
      invoiceId: inv.id, amountCents: input.amountCents, method: input.method, reference: tidy(input.reference, 80) || null, paidOn, note: tidy(input.note, 255) || null, recordedByUserId: actor.id,
    }));
  });
  // A waiting online payment link would now ask for too much: close it.
  if (inv.payRequestId) await closePayLink(actor, inv).catch(() => {});
  await audit(actor, "manage_payment", { entityType: "invoice", entityId: inv.id, description: `Payment of ${money(input.amountCents)} (${input.method}) recorded on ${inv.number}` });
  return { paymentId };
}

export async function removePayment(actor: WorkspaceActor, input: { paymentId: number; reason: string }) {
  const d = await db();
  const [p] = await d.select().from(invoicePayments).where(and(eq(invoicePayments.id, input.paymentId), isNull(invoicePayments.removedAt))).limit(1);
  if (!p) throw new WorkspaceError("That payment wasn't found.", "NOT_FOUND");
  const inv = await load(actor, p.invoiceId);
  if (inv.status === "void") throw new WorkspaceError("This invoice is void.");
  const why = whyCannotRemovePayment(p, actor, localDateStr());
  if (why) throw new WorkspaceError(why, "FORBIDDEN");
  const reason = tidy(input.reason, 255);
  if (reason.length < 3) throw new WorkspaceError("Say why the payment is being removed.");
  await d.transaction(async (tx) => {
    const res = await tx.update(invoicePayments).set({ removedAt: new Date(), removedByUserId: actor.id, removeReason: reason }).where(and(eq(invoicePayments.id, p.id), isNull(invoicePayments.removedAt)));
    if (!affected(res)) throw new WorkspaceError("That payment was already removed.");
    await tx.update(invoices).set({ paidCents: sql`GREATEST(0, ${invoices.paidCents} - ${p.amountCents - p.refundedCents})` }).where(eq(invoices.id, inv.id));
  });
  await audit(actor, "manage_payment", { entityType: "invoice", entityId: inv.id, description: `Payment of ${money(p.amountCents)} removed from ${inv.number}: ${reason}` });
  return { ok: true };
}

export async function voidInvoice(actor: WorkspaceActor, input: { id: number; reason: string }) {
  const inv = await load(actor, input.id);
  if (inv.status === "draft") throw new WorkspaceError("A draft is thrown away, not voided.");
  if (inv.status === "void") throw new WorkspaceError("This invoice is already void.");
  if (!canVoidIssued(actor.role) && !(inv.issuedByUserId === actor.id && inv.issueDate === localDateStr())) {
    throw new WorkspaceError("Only an office manager or an admin can void this invoice (the person who issued it can, the same day).", "FORBIDDEN");
  }
  const reason = tidy(input.reason, 255);
  if (reason.length < 3) throw new WorkspaceError("Say why the invoice is being voided.");
  if (inv.paidCents > 0) throw new WorkspaceError("This invoice has payments on it. Remove the payments first (an online payment is refunded in Square).");
  if (inv.payRequestId) await closePayLink(actor, inv).catch(() => {});
  const again = await load(actor, inv.id);
  if (again.paidCents > 0) throw new WorkspaceError("A payment just came in on this invoice, so it can't be voided.");
  const res = await (await db()).update(invoices).set({ status: "void", voidReason: reason, voidedAt: new Date(), voidedByUserId: actor.id, tokenHash: null, linkNonce: null, linkExpiresAt: null })
    .where(and(eq(invoices.id, inv.id), eq(invoices.status, "issued"), eq(invoices.paidCents, 0)));
  if (!affected(res)) throw new WorkspaceError("This invoice changed a moment ago. Refresh and try again.");
  await audit(actor, "manage_payment", { entityType: "invoice", entityId: inv.id, description: `Invoice ${inv.number} voided: ${reason}` });
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Paying online (Square). Square sees only "MyPCP Dr payment" and a MyPCP reference number.
// ---------------------------------------------------------------------------

function squareCategory(business: InvoiceBusiness, lines: { kind: string }[]): PaymentCategory {
  if (business === "dexafit") return DEXAFIT;
  return lines.some((l) => isPatientShare(l.kind)) ? "copay" : "self_pay";
}

async function closePayLink(actor: WorkspaceActor, inv: InvoiceRow) {
  if (!inv.payRequestId) return;
  const d = await db();
  const [r] = await d.select({ id: squareRequests.id, status: squareRequests.status }).from(squareRequests).where(eq(squareRequests.id, inv.payRequestId)).limit(1);
  if (r?.status === "open") {
    const { cancelRequest } = await import("./squareDb");
    const out = await cancelRequest(actor, r.id).catch(() => null);
    // Square says it was paid in the meantime: keep the link so the payment is recorded.
    if (out && (out as { status?: string }).status === "paid") { await syncSquarePayment(inv.id); return; }
  }
  if (r?.status === "paid") { await syncSquarePayment(inv.id); return; }
  await d.update(invoices).set({ payRequestId: null }).where(eq(invoices.id, inv.id));
}

export async function createPayLink(actor: WorkspaceActor, id: number) {
  let inv = await load(actor, id);
  if (inv.status !== "issued") throw new WorkspaceError(inv.status === "draft" ? "Issue the invoice first." : "This invoice is void.");
  await syncSquarePayment(inv.id, { ask: true }).catch(() => {});
  inv = await load(actor, id);
  const due = inv.totalCents - inv.paidCents;
  if (due <= 0) throw new WorkspaceError("This invoice is already paid.");
  const cur = await payLinkOf(inv);
  if (cur && cur.status === "open" && cur.url && cur.amountCents === due) return { url: cur.url, amountCents: due };
  if (cur && cur.status === "open") await closePayLink(actor, inv);
  const d = await db();
  const lines = await d.select({ kind: invoiceLines.kind }).from(invoiceLines).where(eq(invoiceLines.invoiceId, id));
  const { createPaymentLink } = await import("./squareDb");
  const r = await createPaymentLink(actor, {
    amountCents: due, category: squareCategory(inv.business as InvoiceBusiness, lines), purpose: `Invoice ${inv.number}`,
    subjectKey: inv.business === "dexafit" ? null : inv.subjectKey, clinicId: inv.clinicId,
  });
  await d.update(invoices).set({ payRequestId: r.id }).where(eq(invoices.id, id));
  return { url: r.url, amountCents: due };
}

/** An online payment that Square reports paid goes onto its invoice (once per payment link). */
export async function syncSquarePayment(invoiceId: number, opts: { ask?: boolean } = {}) {
  const d = await db();
  const [inv] = await d.select().from(invoices).where(eq(invoices.id, invoiceId)).limit(1);
  if (!inv || inv.status !== "issued") return false;
  const refunds = await syncSquareRefunds(inv.id).catch((e) => { console.error("[invoices] square refunds:", (e as Error).message); return false; });
  if (!inv.payRequestId) return refunds;
  // Someone is looking at this invoice: ask Square about its link now (it records the payment here if paid).
  if (opts.ask) await (await import("./squareDb")).refreshRequest(inv.payRequestId).catch((e) => console.error("[invoices] square check:", (e as Error).message));
  const [r] = await d.select().from(squareRequests).where(eq(squareRequests.id, inv.payRequestId)).limit(1);
  if (!r || r.status !== "paid") return refunds;
  const [had] = await d.select({ id: invoicePayments.id }).from(invoicePayments).where(eq(invoicePayments.squareRequestId, r.id)).limit(1);
  if (had) return refunds;
  try {
    await d.transaction(async (tx) => {
      await tx.insert(invoicePayments).values({
        invoiceId: inv.id, amountCents: r.amountCents, method: "square", reference: `MyPCP ref R${r.id}`, paidOn: localDateStr(r.paidAt ?? new Date()),
        squareRequestId: r.id, squarePaymentId: r.paymentId, recordedByUserId: null,
      });
      await tx.update(invoices).set({ paidCents: sql`${invoices.paidCents} + ${r.amountCents}` }).where(eq(invoices.id, inv.id));
    });
  } catch (e) {
    if (isDuplicate(e)) return refunds; // recorded by another request at the same moment
    throw e;
  }
  return true;
}

/** A refund made in Square comes off what the invoice counts as paid (online payments only). */
async function syncSquareRefunds(invoiceId: number) {
  const d = await db();
  const rows = await d.select({ id: invoicePayments.id, amountCents: invoicePayments.amountCents, refundedCents: invoicePayments.refundedCents, inSquare: squarePayments.refundedCents })
    .from(invoicePayments).innerJoin(squarePayments, eq(squarePayments.id, invoicePayments.squarePaymentId))
    .where(and(eq(invoicePayments.invoiceId, invoiceId), isNull(invoicePayments.removedAt)));
  let changed = false;
  for (const r of rows) {
    const now = Math.max(0, Math.min(r.amountCents, r.inSquare ?? 0));
    if (now === r.refundedCents) continue;
    await d.transaction(async (tx) => {
      const res = await tx.update(invoicePayments).set({ refundedCents: now }).where(and(eq(invoicePayments.id, r.id), eq(invoicePayments.refundedCents, r.refundedCents)));
      if (!affected(res)) return; // another request got there first
      await tx.update(invoices).set({ paidCents: sql`GREATEST(0, ${invoices.paidCents} - ${now - r.refundedCents})` }).where(eq(invoices.id, invoiceId));
    });
    changed = true;
  }
  return changed;
}

/** Called when Square marks a payment link paid (server/squareDb.ts). */
export async function squareRequestPaid(requestId: number) {
  const [inv] = await (await db()).select({ id: invoices.id }).from(invoices).where(eq(invoices.payRequestId, requestId)).limit(1);
  if (inv) await syncSquarePayment(inv.id);
}

// ---------------------------------------------------------------------------
// The patient's link: /i/<token>. The page asks for the date of birth (or the last 4 digits of the
// phone number) before it shows anything.
// ---------------------------------------------------------------------------

const linkSecret = () => sha256(`invoice-link:${ENV.cookieSecret}`);
const tokenFor = (id: number, nonce: string) => createHmac("sha256", linkSecret()).update(`${id}:${nonce}`).digest("base64url");

function needIssued(inv: InvoiceRow) {
  if (inv.status === "draft") throw new WorkspaceError("Issue the invoice before sending it.");
  if (inv.status === "void") throw new WorkspaceError("This invoice is void.");
}

/** What the patient will be asked to confirm. */
const confirmKind = (inv: { customerDob: string | null; customerPhone: string | null }) => (inv.customerDob ? "dob" : normalizePhone(inv.customerPhone) ? "phone" : null);

async function linkOf(inv: InvoiceRow, origin: string | null | undefined) {
  needIssued(inv);
  if (!confirmKind(inv)) throw new WorkspaceError("This invoice has no date of birth or phone number, so the patient couldn't confirm it's them. Hand them a printed copy instead.");
  const d = await db();
  let nonce = inv.linkNonce;
  if (!nonce) nonce = randomBytes(12).toString("hex");
  const token = tokenFor(inv.id, nonce);
  await d.update(invoices).set({ linkNonce: nonce, tokenHash: sha256(token), linkExpiresAt: new Date(Date.now() + LINK_DAYS * 86_400_000), linkTries: 0, linkLockedUntil: null }).where(eq(invoices.id, inv.id));
  const { publicBase } = await import("./intakeDb");
  return `${publicBase(origin)}/i/${token}`;
}

async function officePhone(inv: InvoiceRow) {
  return ((inv.header as InvoiceHeader | null)?.phone) || null;
}

const maskEmail = (to: string) => { const [u, dom] = to.split("@"); return `${(u ?? "").slice(0, 2)}…@${dom ?? ""}`.slice(0, 64); };

export async function emailInvoice(actor: WorkspaceActor, input: { id: number; to: string; origin?: string | null }) {
  const inv = await load(actor, input.id);
  const url = await linkOf(inv, input.origin);
  const lang = invoiceLangFrom(inv.language);
  const business = inv.business as InvoiceBusiness;
  const from = INVOICE_BUSINESSES[business];
  const phone = await officePhone(inv);
  const text = invoiceLinkText(lang, business, url, phone);
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const copy = lang === "es"
    ? { hi: "Hola,", body: `Su factura de ${from} está lista. Por su privacidad, le pediremos que confirme quién es antes de mostrarla.`, button: "Ver mi factura", call: phone ? `¿Preguntas? Llámenos al ${phone}.` : "", subject: `Su factura de ${from}` }
    : { hi: "Hello,", body: `Your invoice from ${from} is ready. For your privacy, we'll ask you to confirm who you are before showing it.`, button: "View my invoice", call: phone ? `Questions? Call us at ${phone}.` : "", subject: `Your invoice from ${from}` };
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:18px;line-height:1.5;color:#0f172a">
    <p style="margin:0 0 12px">${esc(copy.hi)}</p>
    <p style="margin:0 0 20px">${esc(copy.body)}</p>
    <p style="margin:0 0 20px"><a href="${esc(url)}" style="display:inline-block;background:#0f766e;color:#ffffff;text-decoration:none;font-weight:bold;font-size:20px;padding:16px 28px;border-radius:10px">${esc(copy.button)}</a></p>
    ${copy.call ? `<p style="margin:0;color:#334155">${esc(copy.call)}</p>` : ""}</div>`;
  const to = input.to.trim().toLowerCase();
  const { sendPracticeEmail } = await import("./gmailSync");
  await sendPracticeEmail({ to, fromName: from, subject: copy.subject, text, html });
  await (await db()).update(invoices).set({ sentVia: "email", sentTo: maskEmail(to), sentAt: new Date() }).where(eq(invoices.id, inv.id));
  await audit(actor, "manage_payment", { entityType: "invoice", entityId: inv.id, description: `Invoice ${inv.number} emailed to the patient` });
  return { ok: true };
}

/** The text for the RingCentral phone (staff press Send there), or to copy. */
export async function textInvoice(actor: WorkspaceActor, input: { id: number; phone?: string | null; origin?: string | null }) {
  const inv = await load(actor, input.id);
  const url = await linkOf(inv, input.origin);
  const phone = normalizePhone(input.phone ?? inv.customerPhone);
  const message = invoiceLinkText(invoiceLangFrom(inv.language), inv.business as InvoiceBusiness, url, await officePhone(inv));
  if (phone) await (await db()).update(invoices).set({ sentVia: "text", sentTo: `…${phone.slice(-4)}`, sentAt: new Date() }).where(eq(invoices.id, inv.id));
  await audit(actor, "manage_payment", { entityType: "invoice", entityId: inv.id, description: `Invoice ${inv.number}: text with the link prepared` });
  return { phone, message };
}

export async function invoiceLink(actor: WorkspaceActor, input: { id: number; origin?: string | null }) {
  const inv = await load(actor, input.id);
  const url = await linkOf(inv, input.origin);
  if (!inv.sentVia) await (await db()).update(invoices).set({ sentVia: "copy", sentAt: new Date() }).where(eq(invoices.id, inv.id));
  await audit(actor, "manage_payment", { entityType: "invoice", entityId: inv.id, description: `Invoice ${inv.number}: link copied` });
  return { url };
}

async function byToken(token: string) {
  if (!/^[A-Za-z0-9_-]{20,80}$/.test(token)) return null;
  const [inv] = await (await db()).select().from(invoices).where(eq(invoices.tokenHash, sha256(token))).limit(1);
  if (!inv || inv.status !== "issued" || !inv.linkNonce || !inv.linkExpiresAt || inv.linkExpiresAt.getTime() < Date.now()) return null;
  return inv;
}

/** Before the patient confirms who they are: only which business it's from and what to ask. */
export async function publicInvoiceOpen(token: string) {
  const inv = await byToken(token);
  if (!inv) return { ok: false as const };
  const ask = confirmKind(inv);
  if (!ask) return { ok: false as const };
  return { ok: true as const, business: inv.business as InvoiceBusiness, lang: invoiceLangFrom(inv.language), ask, locked: !!inv.linkLockedUntil && inv.linkLockedUntil.getTime() > Date.now() };
}

const sameText = (a: string, b: string) => { const x = Buffer.from(sha256(a)), y = Buffer.from(sha256(b)); return timingSafeEqual(x, y); };

/** A typed date of birth, as YYYY-MM-DD: the date picker sends that already; a typed 7/4/1970 or 07-04-1970 is read the US way. */
function dobAnswer(answer: string): string {
  const a = answer.trim();
  const us = /^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{4})$/.exec(a);
  return us ? `${us[3]}-${us[1]!.padStart(2, "0")}-${us[2]!.padStart(2, "0")}` : a;
}

async function confirmed(token: string, answer: string): Promise<{ state: "gone" | "locked" | "wrong" } | { state: "ok"; inv: InvoiceRow }> {
  const inv = await byToken(token);
  const ask = inv ? confirmKind(inv) : null;
  if (!inv || !ask) return { state: "gone" };
  if (inv.linkLockedUntil && inv.linkLockedUntil.getTime() > Date.now()) return { state: "locked" };
  const d = await db();
  const given = ask === "dob" ? dobAnswer(answer) : answer.replace(/\D/g, "");
  const want = ask === "dob" ? inv.customerDob! : normalizePhone(inv.customerPhone)!.slice(-4);
  if (!given || !sameText(given, want)) {
    const tries = inv.linkTries + 1;
    const lock = tries >= MAX_LINK_TRIES;
    await d.update(invoices).set({ linkTries: lock ? 0 : tries, linkLockedUntil: lock ? new Date(Date.now() + LOCK_MINUTES * 60_000) : null }).where(eq(invoices.id, inv.id));
    return { state: lock ? "locked" : "wrong" };
  }
  await d.update(invoices).set({ linkTries: 0, linkLockedUntil: null, viewedAt: inv.viewedAt ?? new Date() }).where(eq(invoices.id, inv.id));
  return { state: "ok", inv };
}

/** The invoice, once the patient has confirmed who they are. */
export async function publicInvoiceView(token: string, answer: string) {
  const c = await confirmed(token, answer);
  if (c.state !== "ok") return { state: c.state };
  await syncSquarePayment(c.inv.id, { ask: true }).catch(() => {});
  const [inv] = await (await db()).select().from(invoices).where(eq(invoices.id, c.inv.id)).limit(1);
  const v = await viewOf(inv!);
  const pay = v.totals.balanceCents > 0 ? await payLinkOf(inv!) : null;
  return {
    state: "ok" as const,
    invoice: {
      business: v.business, number: v.number, state: v.state, superbill: v.superbill, language: v.language,
      customerName: v.customer.name, serviceDate: v.serviceDate, issueDate: v.issueDate, dueDate: v.dueDate,
      lines: v.lines.map((l) => ({ description: l.description, code: v.superbill ? l.code : "", qty: l.qty, unitCents: l.unitCents, discountCents: l.discountCents, totalCents: l.totalCents })),
      totals: v.totals,
      payments: v.payments.map((p) => ({ amountCents: p.amountCents, refundedCents: p.refundedCents, method: p.method, paidOn: p.paidOn })),
      header: { name: v.header.name, office: v.header.office, address: v.header.address, phone: v.header.phone },
      payUrl: pay && pay.status === "open" && pay.url && pay.amountCents === v.totals.balanceCents ? pay.url : null,
    },
  };
}

export async function publicInvoicePdf(token: string, answer: string) {
  const c = await confirmed(token, answer);
  if (c.state !== "ok") return { state: c.state };
  const { invoicePdf } = await import("./invoicePdf");
  const made = await invoicePdf(await viewOf(c.inv));
  return { state: "ok" as const, base64: made.bytes.toString("base64"), fileName: made.fileName };
}

/** The invoice as a PDF, for staff (print, download). */
export async function staffInvoicePdf(actor: WorkspaceActor, id: number) {
  const inv = await load(actor, id);
  const { invoicePdf } = await import("./invoicePdf");
  const made = await invoicePdf(await viewOf(inv));
  await audit(actor, "view_payments", { entityType: "invoice", entityId: id, description: `Invoice ${inv.number ?? "draft"} opened as a PDF` });
  return { base64: made.bytes.toString("base64"), fileName: made.fileName };
}
