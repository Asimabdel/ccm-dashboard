import { Fragment, useEffect, useState } from "react";
import { useRoute } from "wouter";
import { Download, Loader2, Lock, ShieldCheck } from "lucide-react";
import { downloadPdf } from "@/lib/pdfDownload";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { money } from "@shared/payments";
import { INVOICE_TEXT, PAY_METHODS, PAY_METHODS_ES, longDate, usDate, type InvoiceLang } from "@shared/invoices";

type View = Extract<RouterOutputs["invoicePublic"]["view"], { state: "ok" }>["invoice"];
const TEAL = "#0f766e";
const field = "w-full rounded-xl border border-slate-300 bg-white px-4 py-3 text-lg text-slate-900 outline-none focus:border-teal-600 focus:ring-2 focus:ring-teal-100";
const bigBtn = "inline-flex w-full items-center justify-center gap-2 rounded-xl px-5 py-4 text-lg font-bold text-white disabled:opacity-50";

/**
 * The patient's invoice page (no MyPCP login). Nothing shows until they confirm their date of birth
 * (or the last 4 digits of their phone number); the answer stays in this page's memory only.
 */
export default function InvoiceViewPage() {
  const [, params] = useRoute("/i/:token");
  const token = params?.token ?? "";
  const open = trpc.invoicePublic.open.useMutation();
  const view = trpc.invoicePublic.view.useMutation();
  const pdf = trpc.invoicePublic.pdf.useMutation();
  const [answer, setAnswer] = useState("");
  const [problem, setProblem] = useState<"wrong" | "locked" | "gone" | null>(null);
  const [invoice, setInvoice] = useState<View | null>(null);
  useEffect(() => { if (token) open.mutate({ token }); }, [token]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { document.title = "Invoice"; }, []);

  const info = open.data;
  const lang: InvoiceLang = invoice?.language ?? (info?.ok ? info.lang : "en");
  const t = INVOICE_TEXT[lang];
  const submit = async () => {
    setProblem(null);
    const r = await view.mutateAsync({ token, answer }).catch(() => null);
    if (!r) { setProblem("wrong"); return; }
    if (r.state === "ok") setInvoice(r.invoice); else setProblem(r.state);
  };
  const download = async () => {
    const r = await pdf.mutateAsync({ token, answer }).catch(() => null);
    if (r && r.state === "ok") downloadPdf({ url: null, base64: r.base64 }, r.fileName);
  };
  const gone = (info && !info.ok) || problem === "gone" || !token;
  const locked = problem === "locked" || (info?.ok && info.locked && !invoice);
  const business = invoice?.header.name ?? (info?.ok ? (info.business === "dexafit" ? "DexaFit Katy" : "MyPCP Dr") : "");

  return (
    <div className="min-h-screen" style={{ background: "#f1f5f4", color: "#0f172a" }} lang={lang}>
      <header className="px-5 py-4 text-white" style={{ background: TEAL }}>
        <div className="mx-auto flex max-w-2xl items-center justify-between">
          <p className="text-xl font-bold">{business || " "}</p>
          <p className="flex items-center gap-1.5 text-sm opacity-90"><Lock size={14} /> {t.pageTitle}</p>
        </div>
      </header>
      <main className="mx-auto max-w-2xl px-4 py-6">
        {open.isPending && <p className="flex items-center gap-2 text-slate-600"><Loader2 size={18} className="animate-spin" /> …</p>}

        {gone && !open.isPending && <div className="rounded-2xl bg-white p-6 text-lg shadow-sm">{t.gone}</div>}

        {!gone && info?.ok && !invoice && (
          <form className="rounded-2xl bg-white p-6 shadow-sm" onSubmit={(e) => { e.preventDefault(); if (answer && !locked) void submit(); }}>
            <p className="flex items-start gap-2 text-lg"><ShieldCheck size={22} className="mt-0.5 shrink-0" style={{ color: TEAL }} /> {t.confirm}</p>
            <label className="mt-5 block">
              <span className="mb-1.5 block text-base font-semibold">{info.ask === "dob" ? t.dobAsk : t.phoneAsk}</span>
              {info.ask === "dob"
                ? <input type="date" className={field} value={answer} onChange={(e) => setAnswer(e.target.value)} autoFocus />
                : <input inputMode="numeric" maxLength={4} className={field} value={answer} onChange={(e) => setAnswer(e.target.value.replace(/\D/g, ""))} autoFocus />}
            </label>
            {problem === "wrong" && <p className="mt-3 text-base font-semibold text-rose-700">{t.wrong}</p>}
            {locked && <p className="mt-3 text-base font-semibold text-rose-700">{t.locked}</p>}
            <button type="submit" className={`${bigBtn} mt-5`} style={{ background: TEAL }} disabled={!answer || view.isPending || !!locked}>
              {view.isPending ? <Loader2 size={20} className="animate-spin" /> : null} {t.open}
            </button>
          </form>
        )}

        {invoice && (
          <div className="space-y-4">
            <div className="rounded-2xl bg-white p-6 shadow-sm">
              <div className="flex flex-wrap items-start justify-between gap-3 border-b-2 pb-4" style={{ borderColor: TEAL }}>
                <div>
                  <p className="text-sm text-slate-500">{t.from}</p>
                  <p className="text-lg font-bold" style={{ color: TEAL }}>{invoice.header.name}</p>
                  {[invoice.header.office, invoice.header.address, invoice.header.phone].filter(Boolean).map((x) => <p key={x} className="text-sm text-slate-600">{x}</p>)}
                </div>
                <div className="text-left sm:text-right">
                  <p className="text-sm text-slate-500">{t.number}</p>
                  <p className="text-lg font-bold">{invoice.number}</p>
                  <p className="text-sm text-slate-600">{longDate(invoice.issueDate, lang)}</p>
                </div>
              </div>
              <p className="mt-4 text-sm text-slate-500">{t.billTo}</p>
              <p className="text-lg font-semibold">{invoice.customerName}</p>
              {invoice.serviceDate && <p className="text-sm text-slate-600">{t.serviceDate}: {longDate(invoice.serviceDate, lang)}</p>}

              <ul className="mt-5 divide-y divide-slate-200 border-y border-slate-200">
                {invoice.lines.map((l, i) => (
                  <li key={i} className="flex items-start justify-between gap-4 py-3">
                    <div>
                      <p className="text-base">{l.description}</p>
                      <p className="text-sm text-slate-500">{[l.code, l.qty > 1 ? `${l.qty} × ${money(l.unitCents)}` : null, l.discountCents ? `${t.discount} −${money(l.discountCents)}` : null].filter(Boolean).join(" · ")}</p>
                    </div>
                    <p className="text-base font-semibold tabular-nums">{money(l.totalCents)}</p>
                  </li>
                ))}
              </ul>
              <dl className="mt-4 space-y-1.5 text-base">
                <div className="flex justify-between font-bold"><dt>{t.total}</dt><dd className="tabular-nums">{money(invoice.totals.totalCents)}</dd></div>
                {invoice.payments.map((p, i) => (
                  <Fragment key={i}>
                    <div className="flex justify-between text-sm text-slate-600"><dt>{t.paid} {usDate(p.paidOn)} · {(lang === "es" ? PAY_METHODS_ES : PAY_METHODS)[p.method] ?? p.method}</dt><dd className="tabular-nums">−{money(p.amountCents)}</dd></div>
                    {p.refundedCents > 0 && <div className="flex justify-between text-sm text-slate-600"><dt>{t.refunded} · {(lang === "es" ? PAY_METHODS_ES : PAY_METHODS)[p.method] ?? p.method}</dt><dd className="tabular-nums">{money(p.refundedCents)}</dd></div>}
                  </Fragment>
                ))}
              </dl>
              <div className="mt-4 flex items-baseline justify-between rounded-xl px-4 py-3" style={{ background: invoice.state === "paid" ? "#e6f7ee" : "#e7f7f5" }}>
                <p className="text-sm font-bold uppercase tracking-wide" style={{ color: invoice.state === "paid" ? "#047857" : TEAL }}>{invoice.state === "paid" ? t.paidInFull : t.balance}</p>
                <p className="text-2xl font-bold tabular-nums" style={{ color: invoice.state === "paid" ? "#047857" : undefined }}>{money(invoice.totals.balanceCents)}</p>
              </div>
            </div>

            {invoice.payUrl && (
              <div className="rounded-2xl bg-white p-6 shadow-sm">
                <a href={invoice.payUrl} className={bigBtn} style={{ background: TEAL }} rel="noopener noreferrer">{t.payNow} · {money(invoice.totals.balanceCents)}</a>
                <p className="mt-2 text-center text-sm text-slate-500">{t.paySafe}</p>
              </div>
            )}
            <button type="button" onClick={() => void download()} disabled={pdf.isPending} className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-5 py-4 text-lg font-semibold text-slate-800 disabled:opacity-50">
              {pdf.isPending ? <Loader2 size={20} className="animate-spin" /> : <Download size={20} />} {t.download}
            </button>
            <p className="text-center text-sm text-slate-500">{t.questions(invoice.header.phone || null)}</p>
          </div>
        )}
      </main>
    </div>
  );
}
