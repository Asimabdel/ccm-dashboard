import { Fragment, useEffect, useState } from "react";
import { useLocation } from "wouter";
import { toast } from "sonner";
import { Ban, Check, Copy, CopyPlus, CreditCard, Download, Eye, HandCoins, Link2, Loader2, Mail, MessageSquareText, Printer, Send, X } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FileViewer, type ViewerFile } from "@/components/folder/FileViewer";
import { rcText } from "@/components/phone/ringcentralStore";
import { Btn, Panel, inputCls } from "@/components/workspace/ui";
import { downloadPdf } from "@/lib/pdfDownload";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { money, parseDollars } from "@shared/payments";
import { INVOICE_TEXT, MANUAL_PAY_METHODS, PAY_METHODS, PAY_METHODS_ES, documentTitle, longDate, usDate, type PayMethod } from "@shared/invoices";
import { StateBadge, labelCls } from "./shared";

type Invoice = RouterOutputs["workspace"]["invoices"]["get"];
type Setup = RouterOutputs["workspace"]["invoices"]["setup"];

async function copyText(text: string) {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}
const when = (iso: string) => new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/Chicago" });

/** The invoice as the patient sees it (always on white, like the printed page). */
export function InvoicePaper({ inv }: { inv: Invoice }) {
  const t = INVOICE_TEXT[inv.language];
  const methods = inv.language === "es" ? PAY_METHODS_ES : PAY_METHODS;
  const title = documentTitle({ status: inv.status, totalCents: inv.totals.totalCents, paidCents: inv.totals.paidCents, superbill: inv.superbill }, inv.language);
  const showCode = inv.lines.some((l) => l.code);
  const showOff = inv.lines.some((l) => l.discountCents > 0);
  const muted = { color: "#556070" };
  return (
    <div className="relative overflow-hidden rounded-xl border border-slate-200 shadow-sm dark:border-slate-700" style={{ background: "#fff", color: "#0f172a" }}>
      {(inv.status === "void" || inv.status === "draft") && (
        <span aria-hidden className="pointer-events-none absolute inset-0 flex items-center justify-center text-[110px] font-black tracking-widest" style={{ color: inv.status === "void" ? "rgba(185,28,28,0.10)" : "rgba(85,96,112,0.10)", transform: "rotate(-30deg)" }}>{inv.status === "void" ? t.void : t.draft}</span>
      )}
      <div className="relative p-6 sm:p-8">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b-2 pb-4" style={{ borderColor: "#0f766e" }}>
          <div>
            <p className="text-xl font-bold" style={{ color: "#0f766e" }}>{inv.header.name}</p>
            {inv.header.legalName && inv.header.legalName !== inv.header.name && <p className="text-xs" style={muted}>{inv.header.legalName}</p>}
            {inv.header.office && <p className="text-xs" style={muted}>{inv.header.office}</p>}
            {inv.header.address && <p className="text-xs" style={muted}>{inv.header.address}</p>}
            <p className="text-xs" style={muted}>{[inv.header.phone, inv.header.email].filter(Boolean).join("  ·  ")}</p>
          </div>
          <div className="text-right">
            <p className="text-2xl font-bold tracking-tight">{title}</p>
            {inv.superbill && <p className="text-[11px]" style={muted}>{t.superbillSub}</p>}
          </div>
        </div>

        <div className="mt-5 flex flex-wrap justify-between gap-6">
          <div className="min-w-0">
            <p className="text-[10px] font-bold uppercase tracking-wider" style={muted}>{inv.superbill ? t.patient : t.billTo}</p>
            <p className="mt-1 text-base font-bold">{inv.customer.name || "—"}</p>
            {inv.superbill && inv.customer.dob && <p className="text-xs" style={muted}>{t.dob}: {usDate(inv.customer.dob)}</p>}
            {[inv.customer.address, inv.customer.phone, inv.customer.email].filter(Boolean).map((x) => <p key={x} className="text-xs" style={muted}>{x}</p>)}
          </div>
          <dl className="grid grid-cols-[auto_auto] gap-x-5 gap-y-1 text-xs">
            <dt className="text-right" style={muted}>{t.number}</dt><dd className="text-right font-bold">{inv.number ?? "—"}</dd>
            <dt className="text-right" style={muted}>{t.issued}</dt><dd className="text-right">{inv.issueDate ? longDate(inv.issueDate, inv.language) : "—"}</dd>
            <dt className="text-right" style={muted}>{t.serviceDate}</dt><dd className="text-right">{inv.serviceDate ? longDate(inv.serviceDate, inv.language) : "—"}</dd>
            <dt className="text-right" style={muted}>{t.due}</dt><dd className="text-right">{inv.state === "paid" ? "—" : inv.dueDate && inv.issueDate && inv.dueDate > inv.issueDate ? longDate(inv.dueDate, inv.language) : t.dueOnReceipt}</dd>
            <dt className="text-right" style={muted}>{t.status}</dt><dd className="text-right font-semibold" style={{ color: inv.state === "paid" ? "#047857" : inv.state === "void" ? "#b91c1c" : undefined }}>{t.states[inv.state]}</dd>
          </dl>
        </div>

        {inv.superbill && (
          <div className="mt-5 rounded-md border-l-4 p-3 text-xs" style={{ background: "#e7f7f5", borderColor: "#0f766e" }}>
            <p>{inv.provider ? <>{t.provider}: <b>{inv.provider.name}</b>{inv.provider.npi ? <> &nbsp; {t.npi}: <b>{inv.provider.npi}</b></> : null}</> : null}</p>
            <p>{inv.header.taxId ? <>{t.taxId}: <b>{inv.header.taxId}</b> &nbsp; </> : null}{t.placeOfService}: {t.office}</p>
            {inv.diagnoses.length > 0 && (
              <>
                <p className="mt-2 text-[10px] font-bold uppercase tracking-wider" style={muted}>{t.diagnoses}</p>
                {inv.diagnoses.map((d) => <p key={d.code}><b className="font-mono">{d.code}</b> &nbsp; {d.text}</p>)}
              </>
            )}
          </div>
        )}

        <div className="mt-5 overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-[10px] font-bold uppercase tracking-wider" style={{ background: "#e7f7f5", color: "#0f766e" }}>
                <th className="px-2 py-2">{t.description}</th>
                {showCode && <th className="px-2 py-2">{t.code}</th>}
                <th className="px-2 py-2 text-right">{t.qty}</th>
                <th className="px-2 py-2 text-right">{t.price}</th>
                {showOff && <th className="px-2 py-2 text-right">{t.discount}</th>}
                <th className="px-2 py-2 text-right">{t.amount}</th>
              </tr>
            </thead>
            <tbody>
              {inv.lines.map((l) => (
                <tr key={l.id} style={{ borderBottom: "1px solid #dde3e8" }}>
                  <td className="px-2 py-2">{l.description}</td>
                  {showCode && <td className="px-2 py-2 font-mono text-xs">{l.code}</td>}
                  <td className="px-2 py-2 text-right tabular-nums">{l.qty}</td>
                  <td className="px-2 py-2 text-right tabular-nums">{money(l.unitCents)}</td>
                  {showOff && <td className="px-2 py-2 text-right tabular-nums">{l.discountCents ? `−${money(l.discountCents)}` : ""}</td>}
                  <td className="px-2 py-2 text-right tabular-nums">{money(l.totalCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="mt-4 flex justify-end">
          <dl className="w-full max-w-xs space-y-1 text-sm">
            {inv.totals.discountCents > 0 && (
              <>
                <div className="flex justify-between"><dt style={muted}>{t.subtotal}</dt><dd className="tabular-nums">{money(inv.totals.subtotalCents)}</dd></div>
                <div className="flex justify-between"><dt style={muted}>{t.discounts}</dt><dd className="tabular-nums">−{money(inv.totals.discountCents)}</dd></div>
              </>
            )}
            <div className="flex justify-between font-bold"><dt>{t.total}</dt><dd className="tabular-nums">{money(inv.totals.totalCents)}</dd></div>
            {inv.payments.map((p) => (
              <Fragment key={p.id}>
                <div className="flex justify-between text-xs"><dt style={muted}>{t.paid} {usDate(p.paidOn)} · {methods[p.method] ?? p.method}</dt><dd className="tabular-nums">−{money(p.amountCents)}</dd></div>
                {p.refundedCents > 0 && <div className="flex justify-between text-xs"><dt style={muted}>{t.refunded} · {methods[p.method] ?? p.method}</dt><dd className="tabular-nums">{money(p.refundedCents)}</dd></div>}
              </Fragment>
            ))}
            <div className="mt-1 flex items-baseline justify-between rounded-md px-3 py-2" style={{ background: inv.state === "paid" ? "#e6f7ee" : "#e7f7f5" }}>
              <dt className="text-xs font-bold uppercase tracking-wider" style={{ color: inv.state === "paid" ? "#047857" : "#0f766e" }}>{t.balance}</dt>
              <dd className="text-lg font-bold tabular-nums" style={{ color: inv.state === "paid" ? "#047857" : undefined }}>{money(inv.totals.balanceCents)}</dd>
            </div>
          </dl>
        </div>

        {inv.notes && <div className="mt-5"><p className="text-[10px] font-bold uppercase tracking-wider" style={muted}>{t.notes}</p><p className="whitespace-pre-wrap text-sm">{inv.notes}</p></div>}
        {inv.status === "void" && inv.voidReason && <p className="mt-4 text-sm" style={{ color: "#b91c1c" }}>{t.void}: {inv.voidReason}</p>}
        {inv.superbill && <p className="mt-4 text-xs" style={muted}>{t.superbillNote}</p>}
      </div>
    </div>
  );
}

/** A reason is asked for whenever something is taken back (a payment removed, an invoice voided). */
function ReasonDialog({ open, title, body, action, onClose, onConfirm, busy }: { open: boolean; title: string; body: string; action: string; onClose: () => void; onConfirm: (reason: string) => void; busy: boolean }) {
  const [reason, setReason] = useState("");
  useEffect(() => { if (open) setReason(""); }, [open]);
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>{body}</DialogDescription></DialogHeader>
        <label className="block"><span className={labelCls}>Why? (kept on the record)</span>
          <textarea autoFocus rows={2} maxLength={255} className={cn(inputCls, "mt-1")} value={reason} onChange={(e) => setReason(e.target.value)} /></label>
        <div className="flex justify-end gap-2">
          <Btn variant="secondary" onClick={onClose}>Cancel</Btn>
          <Btn variant="danger" disabled={busy || reason.trim().length < 3} onClick={() => onConfirm(reason.trim())}>{action}</Btn>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function RecordPaymentDialog({ inv, today, open, onClose }: { inv: Invoice; today: string; open: boolean; onClose: () => void }) {
  const utils = trpc.useUtils();
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState<(typeof MANUAL_PAY_METHODS)[number]>("card");
  const [reference, setReference] = useState("");
  const [paidOn, setPaidOn] = useState(today);
  const [note, setNote] = useState("");
  useEffect(() => { if (open) { setAmount((inv.totals.balanceCents / 100).toFixed(2)); setMethod("card"); setReference(""); setPaidOn(today); setNote(""); } }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const record = trpc.workspace.invoices.recordPayment.useMutation({
    onSuccess: () => { toast.success("Payment recorded."); void utils.workspace.invoices.invalidate(); onClose(); },
    onError: (e) => toast.error(e.message),
  });
  const cents = parseDollars(amount);
  const tooMuch = !!cents && cents > inv.totals.balanceCents;
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Record a payment</DialogTitle>
          <DialogDescription>For money you already took (cash, a card on the Square reader, a check). Balance: {money(inv.totals.balanceCents)}.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block"><span className={labelCls}>Amount paid</span>
            <div className="relative mt-1"><span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-slate-400">$</span>
              <input autoFocus inputMode="decimal" className={cn(inputCls, "pl-6 tabular-nums")} value={amount} onChange={(e) => setAmount(e.target.value)} /></div>
            {tooMuch && <span className="mt-1 block text-xs text-rose-600">That's more than the balance.</span>}</label>
          <label className="block"><span className={labelCls}>Date paid</span>
            <input type="date" max={today} className={cn(inputCls, "mt-1")} value={paidOn} onChange={(e) => setPaidOn(e.target.value)} /></label>
          <div className="sm:col-span-2"><span className={labelCls}>How it was paid</span>
            <div className="mt-1 flex flex-wrap gap-1.5" role="group" aria-label="How it was paid">
              {MANUAL_PAY_METHODS.map((m) => (
                <button key={m} type="button" onClick={() => setMethod(m)}
                  className={cn("rounded-lg border px-3 py-1.5 text-sm font-semibold", method === m ? "border-teal-600 bg-teal-50 text-teal-800 dark:bg-teal-950 dark:text-teal-200" : "border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-slate-600 dark:text-slate-300")}>{PAY_METHODS[m]}</button>
              ))}
            </div></div>
          <label className="block sm:col-span-2"><span className={labelCls}>{method === "check" ? "Check number" : method === "card" ? "Last 4 of the card or receipt number (optional)" : "Reference (optional)"}</span>
            <input className={cn(inputCls, "mt-1")} maxLength={80} value={reference} onChange={(e) => setReference(e.target.value)} /></label>
          <label className="block sm:col-span-2"><span className={labelCls}>Note (optional, not printed)</span>
            <input className={cn(inputCls, "mt-1")} maxLength={255} value={note} onChange={(e) => setNote(e.target.value)} /></label>
        </div>
        <div className="flex justify-end gap-2">
          <Btn variant="secondary" onClick={onClose}>Cancel</Btn>
          <Btn disabled={!cents || tooMuch || record.isPending} onClick={() => cents && record.mutate({ id: inv.id, amountCents: cents, method, reference: reference || null, paidOn, note: note || null })}>
            {record.isPending ? <Loader2 size={14} className="animate-spin" /> : <Check size={15} />} Record {cents ? money(cents) : ""}
          </Btn>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function SendDialog({ inv, setup, open, onClose }: { inv: Invoice; setup: Setup; open: boolean; onClose: () => void }) {
  const utils = trpc.useUtils();
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [done, setDone] = useState<string | null>(null);
  useEffect(() => { if (open) { setEmail(inv.customer.email); setPhone(inv.customer.phone); setDone(null); } }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const refresh = () => void utils.workspace.invoices.invalidate();
  const sendEmail = trpc.workspace.invoices.email.useMutation({ onSuccess: () => { setDone("Emailed. The patient gets a button that opens their invoice."); refresh(); }, onError: (e) => toast.error(e.message) });
  const text = trpc.workspace.invoices.text.useMutation({ onError: (e) => toast.error(e.message) });
  const link = trpc.workspace.invoices.link.useMutation({ onError: (e) => toast.error(e.message) });
  const sendText = async () => {
    const r = await text.mutateAsync({ id: inv.id, phone: phone || null }).catch(() => null);
    if (!r) return;
    if (r.phone && rcText(r.phone, r.message)) setDone("The text is ready in the RingCentral phone (bottom right). Press Send there.");
    else { await copyText(r.message); setDone("The RingCentral phone isn't open, so the message was copied. Paste it into a text to the patient."); }
    refresh();
  };
  const copyLink = async () => {
    const r = await link.mutateAsync({ id: inv.id }).catch(() => null);
    if (!r) return;
    setDone((await copyText(r.url)) ? "Link copied." : `Copy this link: ${r.url}`);
    refresh();
  };
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Send {inv.number} to the patient</DialogTitle>
          <DialogDescription>They get a link. The message says nothing about the amount or the visit; the invoice shows only after they confirm their {inv.customer.dob ? "date of birth" : "phone number's last 4 digits"}.</DialogDescription>
        </DialogHeader>
        {!inv.canConfirm ? (
          <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200">This invoice has no date of birth or phone number, so the patient couldn't confirm it's them. Print it and hand it to them instead.</p>
        ) : (
          <div className="space-y-4">
            <div>
              <span className={labelCls}>Email</span>
              <div className="mt-1 flex gap-2">
                <input type="email" className={inputCls} placeholder="name@example.com" value={email} onChange={(e) => setEmail(e.target.value)} />
                <Btn disabled={!setup.canEmail || !/^\S+@\S+\.\S+$/.test(email.trim()) || sendEmail.isPending} onClick={() => sendEmail.mutate({ id: inv.id, to: email.trim() })}>{sendEmail.isPending ? <Loader2 size={14} className="animate-spin" /> : <Mail size={15} />} Email</Btn>
              </div>
              {!setup.canEmail && <p className="mt-1 text-xs text-slate-500">MyPCP can't send email from the practice mailbox yet (an admin reconnects it under Integrations).</p>}
            </div>
            <div>
              <span className={labelCls}>Text message</span>
              <div className="mt-1 flex gap-2">
                <input className={inputCls} placeholder="Mobile number" value={phone} onChange={(e) => setPhone(e.target.value)} />
                <Btn variant="secondary" disabled={text.isPending} onClick={() => void sendText()}>{text.isPending ? <Loader2 size={14} className="animate-spin" /> : <MessageSquareText size={15} />} Text</Btn>
              </div>
              <p className="mt-1 text-xs text-slate-500">The text opens in the RingCentral phone for you to send.</p>
            </div>
            <div className="flex items-center justify-between gap-3 border-t border-slate-100 pt-3 dark:border-slate-700">
              <p className="text-xs text-slate-500">Or copy the link and send it another way.</p>
              <Btn variant="secondary" size="sm" disabled={link.isPending} onClick={() => void copyLink()}><Copy size={13} /> Copy link</Btn>
            </div>
          </div>
        )}
        {done && <p className="flex items-start gap-2 rounded-lg bg-emerald-50 p-3 text-sm text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200"><Check size={16} className="mt-0.5 shrink-0" /> <span className="break-all">{done}</span></p>}
      </DialogContent>
    </Dialog>
  );
}

/** An issued (or voided) invoice: the page itself, what was paid, and what can still be done with it. */
export function IssuedInvoice({ inv, setup }: { inv: Invoice; setup: Setup }) {
  const [, navigate] = useLocation();
  const utils = trpc.useUtils();
  const refresh = () => void utils.workspace.invoices.invalidate();
  const [paying, setPaying] = useState(false);
  const [sending, setSending] = useState(false);
  const [voiding, setVoiding] = useState(false);
  const [removing, setRemoving] = useState<number | null>(null);
  const [viewing, setViewing] = useState<ViewerFile | null>(null);
  const pdf = trpc.workspace.invoices.pdf.useMutation({ onError: (e) => toast.error(e.message) });
  const payLink = trpc.workspace.invoices.payLink.useMutation({ onSuccess: () => { toast.success("Online payment link ready."); refresh(); }, onError: (e) => toast.error(e.message) });
  const copy = trpc.workspace.invoices.copy.useMutation({ onSuccess: (r) => { refresh(); navigate(`/invoices/${r.id}`); }, onError: (e) => toast.error(e.message) });
  const doVoid = trpc.workspace.invoices.void.useMutation({ onSuccess: () => { toast.success("Invoice voided."); setVoiding(false); refresh(); }, onError: (e) => toast.error(e.message) });
  const removePayment = trpc.workspace.invoices.removePayment.useMutation({ onSuccess: () => { toast.success("Payment removed."); setRemoving(null); refresh(); }, onError: (e) => toast.error(e.message) });

  const open = inv.status === "issued";
  const due = inv.totals.balanceCents;
  const view = async () => { const r = await pdf.mutateAsync({ id: inv.id }).catch(() => null); if (r) setViewing({ title: `${inv.number}`, mimeType: "application/pdf", base64: r.base64 }); };
  const download = async () => { const r = await pdf.mutateAsync({ id: inv.id }).catch(() => null); if (r) downloadPdf({ url: null, base64: r.base64 }, r.fileName); };
  // Print: the PDF opens in its own tab, where the browser's print box takes over.
  const print = async () => {
    const tab = window.open("", "_blank");
    const r = await pdf.mutateAsync({ id: inv.id }).catch(() => null);
    if (!r) { tab?.close(); return; }
    const url = URL.createObjectURL(new Blob([Uint8Array.from(atob(r.base64), (c) => c.charCodeAt(0))], { type: "application/pdf" }));
    if (tab) tab.location.href = url; else downloadPdf({ url: null, base64: r.base64 }, r.fileName);
    setTimeout(() => URL.revokeObjectURL(url), 120_000);
  };

  return (
    <div className="grid gap-5 lg:grid-cols-3">
      <div className="lg:col-span-2"><InvoicePaper inv={inv} /></div>

      <div className="space-y-5">
        <Panel title="Where it stands" action={<StateBadge state={inv.state} />}>
          <dl className="space-y-1.5 text-sm">
            <div className="flex justify-between"><dt className="text-slate-500">Total</dt><dd className="tabular-nums">{money(inv.totals.totalCents)}</dd></div>
            <div className="flex justify-between"><dt className="text-slate-500">Paid</dt><dd className="tabular-nums">{money(inv.totals.paidCents)}</dd></div>
            <div className="flex items-baseline justify-between border-t border-slate-100 pt-2 dark:border-slate-700"><dt className="font-semibold text-slate-800 dark:text-slate-100">Balance</dt><dd className="text-2xl font-bold tabular-nums text-slate-900 dark:text-slate-50">{money(due)}</dd></div>
          </dl>
          {inv.overpaidCents > 0 && <p className="mt-2 rounded-lg bg-amber-50 p-2 text-xs text-amber-900 dark:bg-amber-950 dark:text-amber-200">{money(inv.overpaidCents)} more than the total was paid. Refund the extra in Square.</p>}
          {open && (
            <div className="mt-4 space-y-2">
              {due > 0 && <Btn className="w-full" onClick={() => setPaying(true)}><HandCoins size={15} /> Record a payment</Btn>}
              <div className="grid grid-cols-3 gap-2">
                <Btn variant="secondary" disabled={pdf.isPending} onClick={() => void print()}><Printer size={14} /> Print</Btn>
                <Btn variant="secondary" disabled={pdf.isPending} onClick={() => void view()}><Eye size={14} /> View</Btn>
                <Btn variant="secondary" disabled={pdf.isPending} onClick={() => void download()}><Download size={14} /> PDF</Btn>
              </div>
              <Btn className="w-full" variant="secondary" onClick={() => setSending(true)}><Send size={14} /> Send to the patient</Btn>
            </div>
          )}
          {!open && (
            <div className="mt-4 grid grid-cols-2 gap-2">
              <Btn variant="secondary" disabled={pdf.isPending} onClick={() => void view()}><Eye size={14} /> View</Btn>
              <Btn variant="secondary" disabled={pdf.isPending} onClick={() => void download()}><Download size={14} /> PDF</Btn>
            </div>
          )}
          {inv.sent && (
            <p className="mt-3 text-xs text-slate-500">
              {inv.sent.via === "email" ? `Emailed to ${inv.sent.to}` : inv.sent.via === "text" ? `Text prepared for ${inv.sent.to}` : "Link copied"} on {when(inv.sent.at)}.
              {inv.sent.viewedAt ? ` Opened by the patient on ${when(inv.sent.viewedAt)}.` : " Not opened by the patient yet."}
            </p>
          )}
        </Panel>

        {open && due > 0 && (
          <Panel title="Pay online" subtitle="A Square payment link for the balance. The patient's invoice page shows it as a Pay now button.">
            {!setup.square.configured ? (
              <p className="text-sm text-slate-500">Square isn't connected yet, so online payment isn't available.</p>
            ) : inv.payLink ? (
              <div className="space-y-2">
                <p className="text-sm text-slate-700 dark:text-slate-200"><Link2 size={14} className="mr-1 inline" /> A link for <b className="tabular-nums">{money(inv.payLink.amountCents)}</b> is waiting to be paid. When the patient pays, it's recorded here on its own.</p>
                {setup.square.env === "sandbox" && <p className="text-xs font-semibold text-amber-700 dark:text-amber-300">SANDBOX: Square is in test mode, so this link takes test cards only.</p>}
                <Btn size="sm" variant="secondary" onClick={async () => toast[(await copyText(inv.payLink!.url)) ? "success" : "error"]("Payment link copied.")}><Copy size={13} /> Copy the payment link</Btn>
              </div>
            ) : (
              <div className="space-y-2">
                {setup.square.env === "sandbox" && <p className="text-xs font-semibold text-amber-700 dark:text-amber-300">SANDBOX: Square is in test mode (test cards only) until an admin connects the live account.</p>}
                <Btn variant="secondary" disabled={payLink.isPending} onClick={() => payLink.mutate({ id: inv.id })}>{payLink.isPending ? <Loader2 size={14} className="animate-spin" /> : <CreditCard size={14} />} Make an online payment link for {money(due)}</Btn>
                <p className="text-xs text-slate-500">Square is told only "{inv.business === "dexafit" ? "DexaFit Katy payment" : "MyPCP Dr payment"}" and a reference number, never what the visit was for.</p>
              </div>
            )}
          </Panel>
        )}

        <Panel title="Payments" bodyClassName="p-0">
          {inv.payments.length === 0 ? (
            <p className="px-5 py-4 text-sm text-slate-500">No payments recorded.</p>
          ) : (
            <ul className="divide-y divide-slate-100 dark:divide-slate-700">
              {inv.payments.map((p) => (
                <li key={p.id} className="flex items-start justify-between gap-3 px-5 py-3 text-sm">
                  <div className="min-w-0">
                    <p className="font-medium text-slate-800 dark:text-slate-100">{PAY_METHODS[p.method as PayMethod] ?? p.method}{p.reference ? <span className="font-normal text-slate-500"> · {p.reference}</span> : null}</p>
                    <p className="text-xs text-slate-500">{usDate(p.paidOn)}{p.by ? ` · recorded by ${p.by}` : p.method === "square" ? " · recorded by MyPCP" : ""}{p.note ? ` · ${p.note}` : ""}</p>
                    {p.refundedCents > 0 && <p className="text-xs font-medium text-amber-700 dark:text-amber-300">{money(p.refundedCents)} refunded in Square{p.refundedCents >= p.amountCents ? " (all of it)" : ""}</p>}
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="font-semibold tabular-nums text-slate-900 dark:text-slate-50">{money(p.amountCents)}</span>
                    {open && !p.cannotRemove && <button aria-label="Remove this payment" title="Remove this payment" className="rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600" onClick={() => setRemoving(p.id)}><X size={14} /></button>}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <div className="flex flex-wrap gap-2">
          <Btn variant="secondary" size="sm" disabled={copy.isPending} onClick={() => copy.mutate({ id: inv.id })}><CopyPlus size={13} /> Copy into a new invoice</Btn>
          {inv.canVoid && <Btn variant="ghost" size="sm" className="text-rose-700 hover:bg-rose-50 dark:text-rose-300" onClick={() => setVoiding(true)}><Ban size={13} /> Void this invoice</Btn>}
        </div>
      </div>

      <RecordPaymentDialog inv={inv} today={setup.today} open={paying} onClose={() => setPaying(false)} />
      <SendDialog inv={inv} setup={setup} open={sending} onClose={() => setSending(false)} />
      <ReasonDialog open={voiding} title={`Void ${inv.number}?`} body="The invoice stays on the record marked VOID and its link stops working. To bill it again correctly, copy it into a new invoice." action="Void invoice" busy={doVoid.isPending}
        onClose={() => setVoiding(false)} onConfirm={(reason) => doVoid.mutate({ id: inv.id, reason })} />
      <ReasonDialog open={removing != null} title="Remove this payment?" body="Use this only when the payment was recorded by mistake. The balance goes back up." action="Remove payment" busy={removePayment.isPending}
        onClose={() => setRemoving(null)} onConfirm={(reason) => removing != null && removePayment.mutate({ paymentId: removing, reason })} />
      <FileViewer file={viewing} onClose={() => setViewing(null)} />
    </div>
  );
}
