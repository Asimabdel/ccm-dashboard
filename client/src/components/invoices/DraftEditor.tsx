import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation } from "wouter";
import { toast } from "sonner";
import { CheckCircle2, CircleAlert, Eye, FileCheck2, ListPlus, Loader2, Plus, Save, Stethoscope, Trash2, UserRound, X } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FileViewer, type ViewerFile } from "@/components/folder/FileViewer";
import { Btn, Panel, inputCls } from "@/components/workspace/ui";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { money, parseDollars } from "@shared/payments";
import {
  INVOICE_BUSINESSES, INVOICE_LANG_LABELS, LINE_KINDS, LINE_KIND_LIST, MAX_DIAGNOSES, MAX_LINES, cleanCode, cleanDiagnosisCode, invoiceTotals, isDiagnosisCode, isProcedureCode, issueProblems, parseDiscount, usDate,
  type Diagnosis, type InvoiceLang, type LineKind,
} from "@shared/invoices";
import { PatientSearch, Segmented, labelCls } from "./shared";

type Invoice = RouterOutputs["workspace"]["invoices"]["get"];
type Setup = RouterOutputs["workspace"]["invoices"]["setup"];
type Item = Setup["items"][number];

interface LineDraft { uid: number; itemId: number | null; kind: LineKind; description: string; code: string; qty: string; price: string; discount: string; listCents: number | null }
interface Form {
  superbill: boolean; subjectKey: string | null;
  customerName: string; customerDob: string; customerAddress: string; customerPhone: string; customerEmail: string;
  clinicId: number | null; providerId: number | null; serviceDate: string; dueDate: string; language: InvoiceLang;
  diagnoses: Diagnosis[]; notes: string; lines: LineDraft[];
}
let uidSeq = 1;
const dollars = (cents: number) => (cents / 100).toFixed(2);
/** "45", "45.5", "0" → cents (null when it isn't an amount). */
const parsePrice = (raw: string): number | null => { const s = raw.replace(/[$,\s]/g, ""); return /^0+(\.0{1,2})?$/.test(s) ? 0 : parseDollars(s); };

function fromInvoice(inv: Invoice): Form {
  return {
    superbill: inv.superbill, subjectKey: inv.subjectKey,
    customerName: inv.customer.name, customerDob: inv.customer.dob ?? "", customerAddress: inv.customer.address, customerPhone: inv.customer.phone, customerEmail: inv.customer.email,
    clinicId: inv.clinicId, providerId: inv.providerId, serviceDate: inv.serviceDate ?? "", dueDate: inv.dueDate ?? "", language: inv.language,
    diagnoses: inv.diagnoses, notes: inv.notes,
    lines: inv.lines.map((l) => ({ uid: uidSeq++, itemId: l.itemId, kind: l.kind, description: l.description, code: l.code, qty: String(l.qty), price: dollars(l.unitCents), discount: l.discountCents ? dollars(l.discountCents) : "", listCents: l.listCents })),
  };
}

/** A draft invoice: everything can still be changed. Issuing gives it a number and locks it. */
export function DraftEditor({ inv, setup }: { inv: Invoice; setup: Setup }) {
  const [, navigate] = useLocation();
  const utils = trpc.useUtils();
  const [form, setForm] = useState<Form>(() => fromInvoice(inv));
  const [dirty, setDirty] = useState(false);
  const [finding, setFinding] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [viewing, setViewing] = useState<ViewerFile | null>(null);
  const [chart, setChart] = useState<Diagnosis[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const focusLine = useRef<number | null>(null);
  useEffect(() => { setForm(fromInvoice(inv)); setDirty(false); }, [inv.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const patch = (p: Partial<Form>) => { setForm((f) => ({ ...f, ...p })); setDirty(true); };
  const patchLine = (uid: number, p: Partial<LineDraft>) => { setForm((f) => ({ ...f, lines: f.lines.map((l) => (l.uid === uid ? { ...l, ...p } : l)) })); setDirty(true); };
  const dexa = inv.business === "dexafit";
  const items = setup.items.filter((x) => x.business === inv.business && x.active);
  const itemById = useMemo(() => new Map(setup.items.map((x) => [x.id, x])), [setup.items]);
  const provider = setup.providers.find((p) => p.id === form.providerId) ?? null;

  // Each line as numbers, with what's wrong with it (if anything).
  const parsed = form.lines.map((l) => {
    const qty = /^\d{1,2}$/.test(l.qty.trim()) ? Number(l.qty) : NaN;
    const unit = parsePrice(l.price);
    const gross = Number.isFinite(qty) && unit != null ? qty * unit : 0;
    const off = parseDiscount(l.discount, gross);
    const code = l.code.trim() ? cleanCode(l.code) : "";
    const error = !l.description.trim() ? "Add a description." : !(qty >= 1) ? "Quantity must be 1 to 99." : unit == null ? "Type the price." : off == null ? "The discount can't be more than the line." : code && !isProcedureCode(code) ? "That isn't a procedure code (for example 99213)." : null;
    return { l, qty, unitCents: unit ?? 0, discountCents: off ?? 0, code, error, totalCents: Math.max(0, gross - (off ?? 0)) };
  });
  const totals = invoiceTotals(parsed.filter((p) => !p.error).map((p) => ({ qty: p.qty, unitCents: p.unitCents, discountCents: p.discountCents })));
  const dxClean = form.diagnoses.map((d) => ({ code: cleanDiagnosisCode(d.code), text: d.text })).filter((d) => d.code);
  const lineErrors = parsed.map((p, i) => (p.error ? `Line ${i + 1}: ${p.error}` : null)).filter((x): x is string => !!x);
  const problems = [
    ...lineErrors,
    ...issueProblems({
      customerName: form.customerName, customerDob: form.customerDob || null, serviceDate: form.serviceDate || null, superbill: form.superbill,
      lines: parsed.filter((p) => !p.error).map((p) => ({ description: p.l.description, code: p.code || null, qty: p.qty, unitCents: p.unitCents, discountCents: p.discountCents })),
      diagnoses: dxClean, providerName: provider?.name ?? null, providerNpi: provider?.hasNpi ? "0000000000" : null, taxId: setup.taxIdSet[inv.business] ? "00-0000000" : null,
    }),
    ...(!dexa && !form.clinicId ? ["Pick the office."] : []),
    // Things only the server knows (an office with no address on file).
    ...(!dirty ? inv.problems.filter((p) => /address/i.test(p)) : []),
  ];
  const showCodes = form.superbill || form.lines.some((l) => l.code.trim());

  const save = trpc.workspace.invoices.save.useMutation();
  const issue = trpc.workspace.invoices.issue.useMutation();
  const pdf = trpc.workspace.invoices.pdf.useMutation();
  const discard = trpc.workspace.invoices.discard.useMutation();
  const customer = trpc.workspace.invoices.customer.useMutation();
  const chartDx = trpc.workspace.invoices.chartDiagnoses.useMutation();
  const busy = save.isPending || issue.isPending || pdf.isPending || discard.isPending;

  const doSave = async (quiet = false): Promise<boolean> => {
    if (lineErrors.length) { toast.error(lineErrors[0]!); return false; }
    const bad = dxClean.find((d) => !isDiagnosisCode(d.code));
    if (bad) { toast.error(`"${bad.code}" isn't a diagnosis code (for example E11.9).`); return false; }
    try {
      await save.mutateAsync({
        id: inv.id, superbill: form.superbill, subjectKey: form.subjectKey,
        customerName: form.customerName, customerDob: form.customerDob || null, customerAddress: form.customerAddress, customerPhone: form.customerPhone, customerEmail: form.customerEmail,
        clinicId: dexa ? null : form.clinicId, providerId: form.providerId, serviceDate: form.serviceDate || null, dueDate: form.dueDate || null, language: form.language,
        diagnoses: dxClean, notes: form.notes,
        lines: parsed.map((p) => ({ itemId: p.l.itemId, kind: p.l.kind, description: p.l.description.trim(), code: p.code || null, qty: p.qty, unitCents: p.unitCents, discountCents: p.discountCents })),
      });
      setDirty(false);
      await utils.workspace.invoices.invalidate();
      if (!quiet) toast.success("Draft saved.");
      return true;
    } catch (e) { toast.error((e as Error).message); return false; }
  };

  const preview = async () => {
    if (dirty && !(await doSave(true))) return;
    try { const r = await pdf.mutateAsync({ id: inv.id }); setViewing({ title: "Preview (draft)", mimeType: "application/pdf", base64: r.base64 }); } catch (e) { toast.error((e as Error).message); }
  };
  const doIssue = async () => {
    if (dirty && !(await doSave(true))) return;
    try {
      const r = await issue.mutateAsync({ id: inv.id });
      setConfirming(false);
      toast.success(`Invoice ${r.number} issued.`);
      await utils.workspace.invoices.invalidate();
    } catch (e) { toast.error((e as Error).message); }
  };

  const pickPatient = async (key: string) => {
    try {
      const c = await customer.mutateAsync({ subjectKey: key });
      patch({ subjectKey: c.subjectKey, customerName: c.name, customerDob: c.dob ?? "", customerAddress: c.address, customerPhone: c.phone, customerEmail: c.email, language: c.language, clinicId: form.clinicId ?? c.clinicId });
      setFinding(false);
    } catch (e) { toast.error((e as Error).message); }
  };

  const nameOf = (x: Item, lang: InvoiceLang) => (lang === "es" && x.nameEs ? x.nameEs : x.name);
  const addItem = (x: Item) => {
    if (form.lines.length >= MAX_LINES) { toast.error(`An invoice can have up to ${MAX_LINES} lines.`); return; }
    const uid = uidSeq++;
    focusLine.current = x.unitCents == null ? uid : null;
    patch({ lines: [...form.lines, { uid, itemId: x.id, kind: x.kind, description: nameOf(x, form.language), code: "", qty: "1", price: x.unitCents == null ? "" : dollars(x.unitCents), discount: "", listCents: x.unitCents }] });
  };
  const addBlank = () => {
    if (form.lines.length >= MAX_LINES) { toast.error(`An invoice can have up to ${MAX_LINES} lines.`); return; }
    patch({ lines: [...form.lines, { uid: uidSeq++, itemId: null, kind: dexa ? "service" : "other", description: "", code: "", qty: "1", price: "", discount: "", listCents: null }] });
  };
  // Switching language: lines still worded as the price list words them follow the language.
  const setLanguage = (language: InvoiceLang) => {
    patch({ language, lines: form.lines.map((l) => { const x = l.itemId ? itemById.get(l.itemId) : null; return x && (l.description === x.name || l.description === x.nameEs) ? { ...l, description: nameOf(x, language) } : l; }) });
  };

  const openChart = async () => {
    if (!(await doSave(true))) return;
    try { const r = await chartDx.mutateAsync({ id: inv.id }); setPicked(new Set()); setChart(r); } catch (e) { toast.error((e as Error).message); }
  };
  const addPicked = () => {
    const have = new Set(dxClean.map((d) => d.code));
    const add = (chart ?? []).filter((d) => picked.has(d.code) && !have.has(d.code));
    patch({ diagnoses: [...form.diagnoses.filter((d) => d.code.trim()), ...add].slice(0, MAX_DIAGNOSES) });
    setChart(null);
  };

  return (
    <div className="grid gap-5 lg:grid-cols-3">
      <div className="space-y-5 lg:col-span-2">
        <Panel title={dexa ? "Customer" : "Who it's for"}>
          {form.subjectKey ? (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <span className="flex h-9 w-9 items-center justify-center rounded-full bg-teal-50 text-teal-700 dark:bg-teal-950 dark:text-teal-300"><UserRound size={18} /></span>
                <div>
                  <p className="font-semibold text-slate-900 dark:text-slate-50">{form.customerName}</p>
                  <p className="text-xs text-slate-500">{form.customerDob ? `Date of birth ${usDate(form.customerDob)}` : "No date of birth on file"} · MyPCP patient</p>
                </div>
              </div>
              <div className="flex gap-2">
                <Btn size="sm" variant="secondary" onClick={() => setFinding(true)}>Change patient</Btn>
                <Btn size="sm" variant="ghost" onClick={() => patch({ subjectKey: null })}>Type a name instead</Btn>
              </div>
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block"><span className={labelCls}>{dexa ? "Customer's name" : "Name"}</span>
                <input className={cn(inputCls, "mt-1")} value={form.customerName} onChange={(e) => patch({ customerName: e.target.value })} /></label>
              <label className="block"><span className={labelCls}>Date of birth{dexa ? " (optional)" : ""}</span>
                <input type="date" className={cn(inputCls, "mt-1")} value={form.customerDob} onChange={(e) => patch({ customerDob: e.target.value })} /></label>
              {!dexa && <div className="sm:col-span-2"><Btn size="sm" variant="secondary" onClick={() => setFinding(true)}><UserRound size={13} /> Find the patient in MyPCP</Btn></div>}
            </div>
          )}
          {finding && (
            <div className="mt-3 rounded-lg border border-slate-200 p-3 dark:border-slate-600">
              <div className="mb-2 flex items-center justify-between"><span className={labelCls}>Find the patient</span><button aria-label="Close" onClick={() => setFinding(false)}><X size={15} className="text-slate-400" /></button></div>
              <PatientSearch autoFocus onPick={(p) => void pickPatient(p.key)} />
            </div>
          )}
          <div className="mt-4 grid gap-3 sm:grid-cols-3">
            <label className="block sm:col-span-3"><span className={labelCls}>Mailing address (optional, prints under the name)</span>
              <input className={cn(inputCls, "mt-1")} value={form.customerAddress} onChange={(e) => patch({ customerAddress: e.target.value })} /></label>
            <label className="block"><span className={labelCls}>Phone</span>
              <input className={cn(inputCls, "mt-1")} value={form.customerPhone} onChange={(e) => patch({ customerPhone: e.target.value })} /></label>
            <label className="block"><span className={labelCls}>Email</span>
              <input type="email" className={cn(inputCls, "mt-1")} value={form.customerEmail} onChange={(e) => patch({ customerEmail: e.target.value })} /></label>
            <div><span className={labelCls}>Invoice language</span>
              <div className="mt-1"><Segmented label="Invoice language" value={form.language} onChange={setLanguage} options={(["en", "es"] as const).map((k) => ({ k, label: INVOICE_LANG_LABELS[k] }))} /></div></div>
          </div>
        </Panel>

        <Panel title={dexa ? "Visit" : "Visit"}>
          <div className="grid gap-3 sm:grid-cols-2">
            {!dexa && (
              <label className="block"><span className={labelCls}>Office</span>
                <select className={cn(inputCls, "mt-1")} value={form.clinicId ?? ""} onChange={(e) => patch({ clinicId: e.target.value ? Number(e.target.value) : null })}>
                  <option value="">Pick the office</option>
                  {setup.clinics.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select></label>
            )}
            {!dexa && (
              <label className="block"><span className={labelCls}>Provider{form.superbill ? "" : " (optional)"}</span>
                <select className={cn(inputCls, "mt-1")} value={form.providerId ?? ""} onChange={(e) => patch({ providerId: e.target.value ? Number(e.target.value) : null })}>
                  <option value="">No provider</option>
                  {setup.providers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select></label>
            )}
            <label className="block"><span className={labelCls}>Date of service</span>
              <input type="date" max={setup.today} className={cn(inputCls, "mt-1")} value={form.serviceDate} onChange={(e) => patch({ serviceDate: e.target.value })} /></label>
            <label className="block"><span className={labelCls}>Due date (leave empty: {setup.dueDays[inv.business] ? `${setup.dueDays[inv.business]} days after it's issued` : "due on receipt"})</span>
              <input type="date" min={setup.today} className={cn(inputCls, "mt-1")} value={form.dueDate} onChange={(e) => patch({ dueDate: e.target.value })} /></label>
          </div>
          {!dexa && (
            <label className="mt-4 flex cursor-pointer items-start gap-3 rounded-lg border border-slate-200 p-3 dark:border-slate-600">
              <input type="checkbox" className="mt-0.5" checked={form.superbill} onChange={(e) => patch({ superbill: e.target.checked })} />
              <span>
                <span className="block text-sm font-semibold text-slate-800 dark:text-slate-100">Receipt for insurance or HSA / FSA</span>
                <span className="block text-xs text-slate-500">Prints the procedure and diagnosis codes, the provider's NPI and the practice's Tax ID, so the patient can ask their plan for reimbursement. You type or pick the codes; MyPCP never chooses them.</span>
              </span>
            </label>
          )}
        </Panel>

        <Panel title="What it's for" subtitle="Pick from the price list or type your own line. You can change a price or add a discount.">
          {items.length > 0 && (
            <div className="mb-4 flex flex-wrap gap-1.5">
              {items.map((x) => (
                <button key={x.id} type="button" onClick={() => addItem(x)}
                  className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:border-teal-300 hover:bg-teal-50 dark:border-slate-600 dark:text-slate-200 dark:hover:bg-teal-950">
                  <Plus size={12} /> {x.name}<span className="font-normal text-slate-500">{x.unitCents == null ? "type amount" : money(x.unitCents)}</span>
                </button>
              ))}
            </div>
          )}
          {form.lines.length === 0 ? (
            <p className="rounded-lg border border-dashed border-slate-300 px-4 py-6 text-center text-sm text-slate-500 dark:border-slate-600">No lines yet. Pick something from the price list above, or type your own line.</p>
          ) : (
            <div className="space-y-2">
              {parsed.map((p, i) => {
                const l = p.l;
                const item = l.itemId ? itemById.get(l.itemId) : null;
                const changed = l.listCents != null && !p.error && p.unitCents !== l.listCents;
                return (
                  <div key={l.uid} className="rounded-lg border border-slate-200 p-3 dark:border-slate-600">
                    <div className="flex flex-wrap items-start gap-2">
                      <span className="mt-2 w-5 text-xs font-semibold text-slate-400">{i + 1}</span>
                      <label className="min-w-[220px] flex-1"><span className="sr-only">Description</span>
                        <input className={inputCls} placeholder="Description" value={l.description} onChange={(e) => patchLine(l.uid, { description: e.target.value })} /></label>
                      {showCodes && (
                        <label className="w-28"><span className="sr-only">Procedure code</span>
                          <input className={cn(inputCls, "font-mono")} placeholder="Code" value={l.code} onChange={(e) => patchLine(l.uid, { code: e.target.value })} /></label>
                      )}
                      <label className="w-16"><span className="sr-only">Quantity</span>
                        <input inputMode="numeric" className={cn(inputCls, "text-right tabular-nums")} aria-label="Quantity" value={l.qty} onChange={(e) => patchLine(l.uid, { qty: e.target.value })} /></label>
                      <label className="relative w-28"><span className="sr-only">Price</span>
                        <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-slate-400">$</span>
                        <input inputMode="decimal" className={cn(inputCls, "pl-6 text-right tabular-nums")} placeholder="0.00" aria-label="Price" value={l.price}
                          ref={(el) => { if (el && focusLine.current === l.uid) { focusLine.current = null; el.focus(); } }}
                          onChange={(e) => patchLine(l.uid, { price: e.target.value })} /></label>
                      <label className="w-24"><span className="sr-only">Discount</span>
                        <input className={cn(inputCls, "text-right tabular-nums")} placeholder="Discount" title="Money off this line: 10 or 15%" aria-label="Discount ($ or %)" value={l.discount} onChange={(e) => patchLine(l.uid, { discount: e.target.value })} /></label>
                      <span className="mt-2 w-24 text-right text-sm font-semibold tabular-nums text-slate-900 dark:text-slate-50">{p.error ? "—" : money(p.totalCents)}</span>
                      <button type="button" aria-label={`Remove line ${i + 1}`} className="mt-1.5 rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600" onClick={() => patch({ lines: form.lines.filter((x) => x.uid !== l.uid) })}><Trash2 size={15} /></button>
                    </div>
                    <div className="ml-7 mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500">
                      <select aria-label="What this line is" className="rounded border border-slate-200 bg-white px-1.5 py-0.5 text-xs dark:border-slate-600" value={l.kind} onChange={(e) => patchLine(l.uid, { kind: e.target.value as LineKind })}>
                        {LINE_KIND_LIST.map((k) => <option key={k} value={k}>{LINE_KINDS[k]}</option>)}
                      </select>
                      {changed && <span className="text-amber-700 dark:text-amber-300">List price {money(l.listCents!)} (changed; this is kept on the record)</span>}
                      {p.discountCents > 0 && !p.error && <span>{money(p.discountCents)} off</span>}
                      {showCodes && !l.code.trim() && item?.code && (
                        <button type="button" className="font-semibold text-brand hover:underline" onClick={() => patchLine(l.uid, { code: item.code })}>Use this item's usual code: {item.code}</button>
                      )}
                      {p.error && <span className="font-medium text-rose-600">{p.error}</span>}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          <Btn className="mt-3" size="sm" variant="secondary" onClick={addBlank}><ListPlus size={13} /> Type your own line</Btn>

          {form.superbill && (
            <div className="mt-6 border-t border-slate-100 pt-4 dark:border-slate-700">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-sm font-semibold text-slate-800 dark:text-slate-100">Diagnosis codes (ICD-10)</p>
                  <p className="text-xs text-slate-500">Use the codes the provider documented for this visit.</p>
                </div>
                {form.subjectKey && <Btn size="sm" variant="secondary" disabled={chartDx.isPending || busy} onClick={() => void openChart()}>{chartDx.isPending ? <Loader2 size={13} className="animate-spin" /> : <Stethoscope size={13} />} Pick from the chart</Btn>}
              </div>
              <div className="space-y-2">
                {form.diagnoses.map((d, i) => (
                  <div key={i} className="flex items-center gap-2">
                    <input aria-label={`Diagnosis code ${i + 1}`} className={cn(inputCls, "w-28 font-mono")} placeholder="E11.9" value={d.code} onChange={(e) => patch({ diagnoses: form.diagnoses.map((x, j) => (j === i ? { ...x, code: e.target.value } : x)) })} />
                    <input aria-label={`Diagnosis ${i + 1} description`} className={inputCls} placeholder="What it is (optional)" value={d.text} onChange={(e) => patch({ diagnoses: form.diagnoses.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)) })} />
                    <button type="button" aria-label={`Remove diagnosis ${i + 1}`} className="rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600" onClick={() => patch({ diagnoses: form.diagnoses.filter((_, j) => j !== i) })}><Trash2 size={15} /></button>
                  </div>
                ))}
              </div>
              {form.diagnoses.length < MAX_DIAGNOSES && <Btn className="mt-2" size="sm" variant="secondary" onClick={() => patch({ diagnoses: [...form.diagnoses, { code: "", text: "" }] })}><Plus size={13} /> Add a code</Btn>}
            </div>
          )}

          <label className="mt-6 block border-t border-slate-100 pt-4 dark:border-slate-700"><span className={labelCls}>Note printed on the invoice (optional)</span>
            <textarea rows={2} maxLength={1000} className={cn(inputCls, "mt-1")} value={form.notes} onChange={(e) => patch({ notes: e.target.value })} /></label>
        </Panel>
      </div>

      <div className="space-y-5">
        <Panel title="Summary" className="lg:sticky lg:top-4">
          <dl className="space-y-1.5 text-sm">
            {totals.discountCents > 0 && (
              <>
                <div className="flex justify-between"><dt className="text-slate-500">Subtotal</dt><dd className="tabular-nums">{money(totals.subtotalCents)}</dd></div>
                <div className="flex justify-between"><dt className="text-slate-500">Discounts</dt><dd className="tabular-nums">−{money(totals.discountCents)}</dd></div>
              </>
            )}
            <div className="flex items-baseline justify-between border-t border-slate-100 pt-2 dark:border-slate-700"><dt className="font-semibold text-slate-800 dark:text-slate-100">Total</dt><dd className="text-2xl font-bold tabular-nums text-slate-900 dark:text-slate-50">{money(totals.totalCents)}</dd></div>
          </dl>
          <p className="mt-1 text-xs text-slate-500">{INVOICE_BUSINESSES[inv.business]} · {INVOICE_LANG_LABELS[form.language]}</p>

          <div className="mt-4 rounded-lg bg-slate-50 p-3 dark:bg-slate-800/60">
            {problems.length === 0 ? (
              <p className="flex items-center gap-2 text-sm font-medium text-emerald-700 dark:text-emerald-300"><CheckCircle2 size={16} /> Ready to issue</p>
            ) : (
              <>
                <p className="mb-1 flex items-center gap-2 text-sm font-semibold text-slate-700 dark:text-slate-200"><CircleAlert size={16} className="text-amber-600" /> Before you can issue it</p>
                <ul className="list-disc space-y-0.5 pl-5 text-xs text-slate-600 dark:text-slate-300">{problems.slice(0, 8).map((p, i) => <li key={i}>{p}</li>)}</ul>
              </>
            )}
          </div>

          <div className="mt-4 space-y-2">
            <Btn className="w-full" disabled={busy || problems.length > 0} onClick={() => setConfirming(true)}><FileCheck2 size={15} /> Issue invoice</Btn>
            <div className="grid grid-cols-2 gap-2">
              <Btn variant="secondary" disabled={busy || !dirty} onClick={() => void doSave()}>{save.isPending ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />} {dirty ? "Save draft" : "Saved"}</Btn>
              <Btn variant="secondary" disabled={busy} onClick={() => void preview()}>{pdf.isPending ? <Loader2 size={14} className="animate-spin" /> : <Eye size={14} />} Preview</Btn>
            </div>
            <Btn className="w-full" variant="ghost" disabled={busy}
              onClick={() => { if (window.confirm("Throw this draft away? It was never issued, so nothing else changes.")) discard.mutate({ id: inv.id }, { onSuccess: () => { void utils.workspace.invoices.invalidate(); navigate("/invoices"); }, onError: (e) => toast.error(e.message) }); }}>
              <Trash2 size={14} /> Throw away this draft
            </Btn>
          </div>
        </Panel>
      </div>

      {/* Issuing locks the invoice: say so before it happens. */}
      <Dialog open={confirming} onOpenChange={(o) => !o && setConfirming(false)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Issue this invoice?</DialogTitle>
            <DialogDescription>It gets its invoice number and can't be changed afterwards. To fix a mistake later, you void it and make a new one.</DialogDescription>
          </DialogHeader>
          <div className="rounded-lg bg-slate-50 p-3 text-sm dark:bg-slate-800/60">
            <p className="font-semibold text-slate-900 dark:text-slate-50">{form.customerName}</p>
            <p className="text-slate-600 dark:text-slate-300">{form.lines.length} line{form.lines.length === 1 ? "" : "s"} · total <b className="tabular-nums">{money(totals.totalCents)}</b>{form.superbill ? " · receipt for insurance / HSA" : ""}</p>
          </div>
          <div className="flex justify-end gap-2">
            <Btn variant="secondary" onClick={() => setConfirming(false)}>Not yet</Btn>
            <Btn disabled={busy} onClick={() => void doIssue()}>{issue.isPending || save.isPending ? <Loader2 size={14} className="animate-spin" /> : <FileCheck2 size={15} />} Issue invoice</Btn>
          </div>
        </DialogContent>
      </Dialog>

      {/* The chart's diagnoses: offered, never applied on their own. */}
      <Dialog open={!!chart} onOpenChange={(o) => !o && setChart(null)}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Diagnoses on the chart</DialogTitle>
            <DialogDescription>Tick only the ones the provider documented for this visit.</DialogDescription>
          </DialogHeader>
          {chart && chart.length === 0 && <p className="text-sm text-slate-500">No diagnoses with an ICD-10 code are on this patient's chart copy. Type the codes from the visit note instead.</p>}
          <ul className="max-h-72 space-y-1 overflow-auto">
            {(chart ?? []).map((d) => (
              <li key={d.code}>
                <label className="flex cursor-pointer items-start gap-2 rounded px-2 py-1.5 text-sm hover:bg-slate-50 dark:hover:bg-slate-800">
                  <input type="checkbox" className="mt-0.5" checked={picked.has(d.code)} onChange={(e) => setPicked((s) => { const n = new Set(s); if (e.target.checked) n.add(d.code); else n.delete(d.code); return n; })} />
                  <span><b className="font-mono">{d.code}</b> <span className="text-slate-600 dark:text-slate-300">{d.text}</span></span>
                </label>
              </li>
            ))}
          </ul>
          <div className="flex justify-end gap-2">
            <Btn variant="secondary" onClick={() => setChart(null)}>Close</Btn>
            <Btn disabled={!picked.size} onClick={addPicked}>Add {picked.size || ""} to the invoice</Btn>
          </div>
        </DialogContent>
      </Dialog>

      <FileViewer file={viewing} onClose={() => setViewing(null)} />
    </div>
  );
}
