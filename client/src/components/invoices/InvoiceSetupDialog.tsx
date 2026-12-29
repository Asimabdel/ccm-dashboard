import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Check, Plus } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Btn, inputCls } from "@/components/workspace/ui";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { parseDollars } from "@shared/payments";
import { INVOICE_BUSINESSES, LINE_KINDS, LINE_KIND_LIST, type BusinessSettings, type InvoiceBusiness, type LineKind } from "@shared/invoices";
import { Segmented, labelCls } from "./shared";

type Item = RouterOutputs["workspace"]["invoices"]["setup"]["items"][number];
type Tab = "prices" | "settings" | "npi";
interface Draft { id: number | null; kind: LineKind; name: string; nameEs: string; code: string; price: string; active: boolean }
const toDraft = (x: Item): Draft => ({ id: x.id, kind: x.kind, name: x.name, nameEs: x.nameEs, code: x.code, price: x.unitCents == null ? "" : (x.unitCents / 100).toFixed(2), active: x.active });
const BLANK: Draft = { id: null, kind: "service", name: "", nameEs: "", code: "", price: "", active: true };

/** Admins: the price list, what prints on invoices (legal name, Tax ID, footer) and the providers' NPIs. */
export function InvoiceSetupDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const setup = trpc.workspace.invoices.setup.useQuery(undefined, { enabled: open });
  const utils = trpc.useUtils();
  const [tab, setTab] = useState<Tab>("prices");
  const [business, setBusiness] = useState<InvoiceBusiness>("mypcp");
  const done = (msg: string) => { toast.success(msg); void utils.workspace.invoices.setup.invalidate(); };
  const saveItem = trpc.workspace.invoices.saveItem.useMutation({ onSuccess: () => done("Saved."), onError: (e) => toast.error(e.message) });
  const saveSettings = trpc.workspace.invoices.saveSettings.useMutation({ onSuccess: () => done("Settings saved."), onError: (e) => toast.error(e.message) });
  const setNpi = trpc.workspace.invoices.setProviderNpi.useMutation({ onSuccess: () => done("NPI saved."), onError: (e) => toast.error(e.message) });

  const d = setup.data;
  const items = (d?.items ?? []).filter((x) => x.business === business);
  const [rows, setRows] = useState<Draft[]>([]);
  const [adding, setAdding] = useState<Draft | null>(null);
  useEffect(() => { setRows(items.map(toDraft)); }, [d, business]); // eslint-disable-line react-hooks/exhaustive-deps
  const [s, setS] = useState<BusinessSettings | null>(null);
  useEffect(() => { setS(d?.settings ? { ...d.settings[business] } : null); }, [d, business]);
  const [npis, setNpis] = useState<Record<number, string>>({});
  useEffect(() => { setNpis(Object.fromEntries((d?.providers ?? []).map((p) => [p.id, p.npi ?? ""]))); }, [d]);

  const submit = (r: Draft) => {
    const price = r.price.trim();
    const cents = price === "" ? null : price === "0" || price === "0.00" ? 0 : parseDollars(price);
    if (price !== "" && cents == null) { toast.error("That price isn't a usable amount. Leave it empty if staff type the amount each time."); return; }
    if (!r.name.trim()) { toast.error("Give the item a name."); return; }
    saveItem.mutate({ id: r.id, business, kind: r.kind, name: r.name, nameEs: r.nameEs || null, code: r.code || null, unitCents: cents, active: r.active }, { onSuccess: () => { if (!r.id) setAdding(null); } });
  };
  const rowEditor = (r: Draft, set: (patch: Partial<Draft>) => void, key: string | number) => (
    <tr key={key} className={cn(!r.active && "opacity-60")}>
      <td className="py-1.5 pr-2"><input aria-label="Name" className={cn(inputCls, "min-w-[190px] py-1.5 text-xs")} value={r.name} placeholder="What it is" onChange={(e) => set({ name: e.target.value })} /></td>
      <td className="py-1.5 pr-2"><input aria-label="Name in Spanish" className={cn(inputCls, "min-w-[170px] py-1.5 text-xs")} value={r.nameEs} placeholder="In Spanish" onChange={(e) => set({ nameEs: e.target.value })} /></td>
      <td className="py-1.5 pr-2">
        <select aria-label="What it is" className={cn(inputCls, "w-auto py-1.5 text-xs")} value={r.kind} onChange={(e) => set({ kind: e.target.value as LineKind })}>
          {LINE_KIND_LIST.map((k) => <option key={k} value={k}>{LINE_KINDS[k]}</option>)}
        </select>
      </td>
      <td className="py-1.5 pr-2"><input aria-label="Usual procedure code" className={cn(inputCls, "w-24 py-1.5 font-mono text-xs")} value={r.code} placeholder="Code" onChange={(e) => set({ code: e.target.value })} /></td>
      <td className="py-1.5 pr-2"><input aria-label="Price" inputMode="decimal" className={cn(inputCls, "w-24 py-1.5 text-right text-xs tabular-nums")} value={r.price} placeholder="Typed" onChange={(e) => set({ price: e.target.value })} /></td>
      <td className="py-1.5 pr-2 text-center"><input type="checkbox" aria-label="In use" checked={r.active} onChange={(e) => set({ active: e.target.checked })} /></td>
      <td className="py-1.5 text-right"><Btn size="sm" variant="secondary" disabled={saveItem.isPending} onClick={() => submit(r)}><Check size={13} /> Save</Btn></td>
    </tr>
  );

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="flex max-h-[90vh] w-[95vw] flex-col sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle>Price list &amp; invoice settings</DialogTitle>
          <DialogDescription>Only admins see this. Changes apply to new invoices; invoices already issued never change.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-center gap-2">
          <Segmented label="Section" value={tab} onChange={setTab} options={[{ k: "prices", label: "Price list" }, { k: "settings", label: "What prints" }, { k: "npi", label: "Provider NPIs" }]} />
          {tab !== "npi" && (d?.businesses.length ?? 0) > 1 && <Segmented label="Business" value={business} onChange={setBusiness} options={(d?.businesses ?? []).map((b) => ({ k: b, label: INVOICE_BUSINESSES[b] }))} />}
        </div>

        <div className="min-h-0 flex-1 overflow-auto pr-1">
          {tab === "prices" && (
            <>
              <p className="mb-2 text-xs text-slate-500">Staff pick from this list and can still change a price, add a discount or type their own line; every change from the list price is kept on the record. Leave the price empty when the amount is typed each time (a copay, a deductible).</p>
              <div className="overflow-x-auto">
              <table className="w-full min-w-[720px] text-sm">
                <thead>
                  <tr className="text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                    <th className="pb-1">Name</th><th className="pb-1">Spanish</th><th className="pb-1">Type</th><th className="pb-1">Code</th><th className="pb-1">Price ($)</th><th className="pb-1 text-center">In use</th><th />
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r, i) => rowEditor(r, (patch) => setRows((cur) => cur.map((x, j) => (j === i ? { ...x, ...patch } : x))), r.id ?? i))}
                  {adding && rowEditor(adding, (patch) => setAdding((cur) => (cur ? { ...cur, ...patch } : cur)), "new")}
                </tbody>
              </table>
              </div>
              {!adding && <Btn className="mt-3" size="sm" variant="secondary" onClick={() => setAdding({ ...BLANK })}><Plus size={13} /> Add an item</Btn>}
            </>
          )}

          {tab === "settings" && s && (
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block"><span className={labelCls}>Legal name (prints under "{INVOICE_BUSINESSES[business]}" when it's different)</span>
                <input className={cn(inputCls, "mt-1")} value={s.legalName} onChange={(e) => setS({ ...s, legalName: e.target.value })} /></label>
              <label className="block"><span className={labelCls}>Federal Tax ID (EIN), printed only on receipts for insurance</span>
                <input className={cn(inputCls, "mt-1 font-mono")} placeholder="12-3456789" value={s.taxId} onChange={(e) => setS({ ...s, taxId: e.target.value })} /></label>
              {business === "dexafit" && (
                <>
                  <label className="block sm:col-span-2"><span className={labelCls}>Address</span>
                    <input className={cn(inputCls, "mt-1")} value={s.address} onChange={(e) => setS({ ...s, address: e.target.value })} /></label>
                  <label className="block"><span className={labelCls}>Phone</span>
                    <input className={cn(inputCls, "mt-1")} value={s.phone} onChange={(e) => setS({ ...s, phone: e.target.value })} /></label>
                </>
              )}
              <label className="block"><span className={labelCls}>Email shown on invoices (optional)</span>
                <input className={cn(inputCls, "mt-1")} value={s.email} onChange={(e) => setS({ ...s, email: e.target.value })} /></label>
              <label className="block"><span className={labelCls}>Days until due (0 = due on receipt)</span>
                <input type="number" min={0} max={90} className={cn(inputCls, "mt-1 w-28")} value={s.dueDays} onChange={(e) => setS({ ...s, dueDays: Number(e.target.value) })} /></label>
              <label className="block sm:col-span-2"><span className={labelCls}>Line at the bottom of every invoice, in English (optional: how to pay, thanks)</span>
                <textarea rows={2} className={cn(inputCls, "mt-1")} value={s.footerEn} onChange={(e) => setS({ ...s, footerEn: e.target.value })} /></label>
              <label className="block sm:col-span-2"><span className={labelCls}>The same line in Spanish</span>
                <textarea rows={2} className={cn(inputCls, "mt-1")} value={s.footerEs} onChange={(e) => setS({ ...s, footerEs: e.target.value })} /></label>
              {business === "mypcp" && <p className="text-xs text-slate-500 sm:col-span-2">A clinic invoice prints the address and phone of the invoice's own office.</p>}
              <div className="sm:col-span-2"><Btn disabled={saveSettings.isPending} onClick={() => saveSettings.mutate({ business, ...s })}>Save settings</Btn></div>
            </div>
          )}

          {tab === "npi" && (
            <>
              <p className="mb-2 text-xs text-slate-500">A receipt for insurance prints the provider's NPI. It can't be issued for a provider without one.</p>
              <ul className="divide-y divide-slate-100 dark:divide-slate-700">
                {(d?.providers ?? []).map((p) => (
                  <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                    <span className="text-sm font-medium text-slate-800 dark:text-slate-100">{p.name}</span>
                    <span className="flex items-center gap-2">
                      <input aria-label={`NPI for ${p.name}`} inputMode="numeric" className={cn(inputCls, "w-36 py-1.5 font-mono text-xs")} placeholder="10 digits" value={npis[p.id] ?? ""} onChange={(e) => setNpis({ ...npis, [p.id]: e.target.value })} />
                      <Btn size="sm" variant="secondary" disabled={setNpi.isPending || (npis[p.id] ?? "") === (p.npi ?? "")} onClick={() => setNpi.mutate({ providerId: p.id, npi: npis[p.id] ?? "" })}>Save</Btn>
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
