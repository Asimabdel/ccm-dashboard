import { useEffect, useState } from "react";
import { useLocation } from "wouter";
import { toast } from "sonner";
import { Search, UserPlus } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Btn, inputCls } from "@/components/workspace/ui";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { INVOICE_BUSINESSES, PAY_STATE_LABELS, type InvoiceBusiness, type PayState } from "@shared/invoices";

export const labelCls = "block text-xs font-semibold text-slate-600 dark:text-slate-300";

const STATE_CLS: Record<PayState, string> = {
  draft: "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300",
  unpaid: "bg-amber-50 text-amber-800 dark:bg-amber-950 dark:text-amber-300",
  partial: "bg-sky-50 text-sky-800 dark:bg-sky-950 dark:text-sky-300",
  paid: "bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300",
  void: "bg-rose-50 text-rose-700 dark:bg-rose-950 dark:text-rose-300",
};

/** Where an invoice stands, in words (the color only backs the word up). */
export function StateBadge({ state, className }: { state: PayState; className?: string }) {
  return <span className={cn("inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap", STATE_CLS[state], className)}>{PAY_STATE_LABELS[state]}</span>;
}

/** Two or more choices side by side (business, language). */
export function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: { k: T; label: string }[]; onChange: (v: T) => void; label: string }) {
  return (
    <div className="inline-flex rounded-lg border border-slate-200 bg-white p-0.5 dark:border-slate-600" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.k} type="button" onClick={() => onChange(o.k)}
          className={cn("rounded-md px-2.5 py-1.5 text-xs font-semibold", value === o.k ? "bg-slate-900 text-white dark:bg-brand" : "text-slate-600 hover:bg-slate-100 dark:text-slate-300")}>{o.label}</button>
      ))}
    </div>
  );
}

export interface PickedPatient { key: string; name: string }

/** Find a patient by name, date of birth or phone. */
export function PatientSearch({ onPick, autoFocus }: { onPick: (p: PickedPatient) => void; autoFocus?: boolean }) {
  const [q, setQ] = useState("");
  const search = trpc.workspace.invoices.searchPatients.useQuery({ q }, { enabled: q.trim().length >= 2 });
  return (
    <div>
      <div className="relative">
        <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
        <input autoFocus={autoFocus} className={cn(inputCls, "pl-9")} placeholder="Patient's name, date of birth or phone" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Find the patient" />
      </div>
      {q.trim().length >= 2 && (
        <ul className="mt-2 max-h-56 divide-y divide-slate-100 overflow-auto rounded-lg border border-slate-200 dark:divide-slate-700 dark:border-slate-600">
          {search.isLoading && <li className="px-3 py-2 text-sm text-slate-500">Searching…</li>}
          {search.data?.length === 0 && <li className="px-3 py-2 text-sm text-slate-500">No patient found. Check the spelling, or use "Someone not in MyPCP yet".</li>}
          {(search.data ?? []).map((p) => (
            <li key={p.key}>
              <button type="button" className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm hover:bg-slate-50 dark:hover:bg-slate-800" onClick={() => onPick({ key: p.key, name: p.name })}>
                <span className="font-medium text-slate-800 dark:text-slate-100">{p.name}</span>
                <span className="text-xs text-slate-500">{[p.dob ? `DOB ${p.dob.slice(5, 7)}/${p.dob.slice(8, 10)}/${p.dob.slice(0, 4)}` : null, p.clinicName].filter(Boolean).join(" · ")}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Start an invoice: who is it for? A person starts every invoice; nothing is made automatically. */
export function NewInvoiceDialog({ open, onClose, businesses, preset }: { open: boolean; onClose: () => void; businesses: InvoiceBusiness[]; preset?: { business?: InvoiceBusiness; patient?: PickedPatient; clinicId?: number | null } | null }) {
  const [, navigate] = useLocation();
  const [business, setBusiness] = useState<InvoiceBusiness>("mypcp");
  const utils = trpc.useUtils();
  const create = trpc.workspace.invoices.create.useMutation({
    onSuccess: (r) => { void utils.workspace.invoices.invalidate(); onClose(); navigate(`/invoices/${r.id}`); },
    onError: (e) => toast.error(e.message),
  });
  useEffect(() => { if (open) setBusiness(preset?.business && businesses.includes(preset.business) ? preset.business : "mypcp"); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>New invoice</DialogTitle>
          <DialogDescription>Pick who it's for. You'll add what it's for on the next screen.</DialogDescription>
        </DialogHeader>
        {businesses.length > 1 && (
          <div>
            <span className={labelCls}>From</span>
            <div className="mt-1"><Segmented label="Business" value={business} onChange={setBusiness} options={businesses.map((b) => ({ k: b, label: INVOICE_BUSINESSES[b] }))} /></div>
          </div>
        )}
        {business === "mypcp" ? (
          <>
            <PatientSearch autoFocus onPick={(p) => !create.isPending && create.mutate({ business, subjectKey: p.key, clinicId: preset?.clinicId ?? null })} />
            <div className="flex items-center justify-between gap-3 border-t border-slate-100 pt-3 dark:border-slate-700">
              <p className="text-xs text-slate-500">A new patient who isn't in MyPCP yet? You can type their name on the invoice.</p>
              <Btn variant="secondary" size="sm" disabled={create.isPending} onClick={() => create.mutate({ business, subjectKey: null, clinicId: preset?.clinicId ?? null })}><UserPlus size={13} /> Someone not in MyPCP yet</Btn>
            </div>
          </>
        ) : (
          <div className="flex items-center justify-between gap-3">
            <p className="text-sm text-slate-600 dark:text-slate-300">A DexaFit Katy invoice isn't tied to a patient's record. You'll type the customer's name on the next screen.</p>
            <Btn disabled={create.isPending} onClick={() => create.mutate({ business, subjectKey: null })}>Start</Btn>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
