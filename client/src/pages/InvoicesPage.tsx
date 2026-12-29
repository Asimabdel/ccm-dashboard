import { useState } from "react";
import { Link, useLocation } from "wouter";
import { CircleDollarSign, FilePlus2, FileText, Receipt, Search, Settings2, Wallet } from "lucide-react";
import { useAuth } from "@/_core/hooks/useAuth";
import { CCMDashboardLayout } from "@/components/CCMDashboardLayout";
import { useUrlParams, useWorkspace } from "@/components/workspace/useWorkspace";
import { Btn, EmptyState, ErrorNote, Loading, MetricCard, PageHeader, Panel, inputCls } from "@/components/workspace/ui";
import { NewInvoiceDialog, Segmented, StateBadge } from "@/components/invoices/shared";
import { InvoiceSetupDialog } from "@/components/invoices/InvoiceSetupDialog";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { addDays, money } from "@shared/payments";
import { INVOICE_BUSINESSES, PAY_STATE_LABELS, usDate, type InvoiceBusiness, type PayState } from "@shared/invoices";
import { localDateStr } from "@shared/workforce";

type Range = "month" | "last_month" | "90d" | "year" | "custom";
const RANGES: { k: Range; label: string }[] = [
  { k: "month", label: "This month" },
  { k: "last_month", label: "Last month" },
  { k: "90d", label: "Last 90 days" },
  { k: "year", label: "This year" },
  { k: "custom", label: "Custom" },
];
function rangeDates(r: Range, from: string | null, to: string | null): { from: string; to: string } {
  const today = localDateStr();
  const first = `${today.slice(0, 8)}01`;
  const ok = (s: string | null) => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s);
  switch (r) {
    case "month": return { from: first, to: today };
    case "last_month": { const end = addDays(first, -1); return { from: `${end.slice(0, 8)}01`, to: end }; }
    case "year": return { from: `${today.slice(0, 4)}-01-01`, to: today };
    case "custom": return { from: ok(from) ? from! : first, to: ok(to) ? to! : today };
    default: return { from: addDays(today, -89), to: today };
  }
}
type Show = "all" | "open" | PayState;
const SHOWS: Show[] = ["all", "draft", "open", "paid", "void"];
const SHOW_LABEL: Record<string, string> = { all: "All", open: "Not fully paid", ...PAY_STATE_LABELS, draft: "Drafts" };

/** Invoices: every invoice is started by a person, for one patient (or, for admins, a DexaFit Katy customer). */
export default function InvoicesPage() {
  const { user } = useAuth({ redirectOnUnauthenticated: true });
  const ws = useWorkspace();
  const [, navigate] = useLocation();
  const [params, setParams] = useUrlParams();
  const enabled = !!user && !!ws.caps?.invoices;
  const setup = trpc.workspace.invoices.setup.useQuery(undefined, { enabled, staleTime: 60_000 });
  const businesses = setup.data?.businesses ?? ["mypcp"];
  const business: InvoiceBusiness = params.get("biz") === "dexafit" && businesses.includes("dexafit") ? "dexafit" : "mypcp";
  const range = (params.get("range") as Range) || "90d";
  const { from, to } = rangeDates(range, params.get("from"), params.get("to"));
  const show = (params.get("show") as Show) || "all";
  const clinicParam = params.get("clinic");
  const [q, setQ] = useState("");
  const [creating, setCreating] = useState(false);
  const [settingUp, setSettingUp] = useState(false);
  const list = trpc.workspace.invoices.list.useQuery(
    { business, state: show, clinicId: clinicParam ? Number(clinicParam) : null, q: q.trim() || null, from, to },
    { enabled, placeholderData: (prev) => prev, refetchInterval: 60_000 },
  );

  if (!user || ws.loading) return null;
  if (!ws.caps?.invoices) {
    return <CCMDashboardLayout title="Invoices" pageTitle={false}><EmptyState title="Invoices aren't part of your role" body="Ask an admin if you need access." /></CCMDashboardLayout>;
  }
  const d = list.data;
  const rows = d?.rows ?? [];
  const searching = !!q.trim();
  const clinicName = new Map((setup.data?.clinics ?? []).map((c) => [c.id, c.name]));

  return (
    <CCMDashboardLayout title="Invoices" pageTitle={false}>
      <PageHeader
        title={business === "dexafit" ? "Invoices · DexaFit Katy" : "Invoices"}
        subtitle="Make an invoice for a patient, record what they paid, and print or send it. Every invoice is started by a person."
        actions={
          <>
            {setup.data?.isAdmin && <Btn variant="secondary" onClick={() => setSettingUp(true)}><Settings2 size={15} /> Price list &amp; settings</Btn>}
            <Btn onClick={() => setCreating(true)}><FilePlus2 size={15} /> New invoice</Btn>
          </>
        }
      />

      {/* Filters: one row above everything they change */}
      <div className="mb-5 flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap rounded-lg border border-slate-200 bg-white p-0.5 dark:border-slate-600" role="group" aria-label="Date range">
          {RANGES.map((r) => (
            <button key={r.k} disabled={searching} onClick={() => setParams({ range: r.k === "90d" ? null : r.k, ...(r.k === "custom" ? { from, to } : { from: null, to: null }) })}
              className={cn("rounded-md px-2.5 py-1.5 text-xs font-semibold disabled:opacity-40", range === r.k ? "bg-slate-900 text-white dark:bg-brand" : "text-slate-600 hover:bg-slate-100 dark:text-slate-300")}>{r.label}</button>
          ))}
        </div>
        {range === "custom" && !searching && (
          <span className="flex items-center gap-1 text-xs text-slate-500">
            <input type="date" aria-label="From" className={cn(inputCls, "w-auto py-1.5 text-xs")} value={from} max={to} onChange={(e) => e.target.value && setParams({ from: e.target.value })} />
            to
            <input type="date" aria-label="To" className={cn(inputCls, "w-auto py-1.5 text-xs")} value={to} min={from} onChange={(e) => e.target.value && setParams({ to: e.target.value })} />
          </span>
        )}
        {business === "mypcp" && (setup.data?.clinics.length ?? 0) > 1 && (
          <select aria-label="Office" className={cn(inputCls, "w-auto py-1.5 text-xs")} value={clinicParam ?? ""} onChange={(e) => setParams({ clinic: e.target.value || null })}>
            <option value="">{ws.limitedToClinics ? "My offices" : "All offices"}</option>
            {(setup.data?.clinics ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        )}
        {businesses.length > 1 && (
          <Segmented label="Business" value={business} onChange={(b) => setParams({ biz: b === "mypcp" ? null : b, clinic: null })} options={businesses.map((b) => ({ k: b, label: INVOICE_BUSINESSES[b] }))} />
        )}
        <div className="relative ml-auto w-full sm:w-72">
          <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <input className={cn(inputCls, "pl-9")} placeholder="Find by name or invoice number" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Find an invoice" />
        </div>
      </div>

      {/* Totals for what's listed */}
      <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <MetricCard label="Still owed" icon={CircleDollarSign} iconTone={d?.totals.openCents ? "warning" : "neutral"} value={d ? money(d.totals.openCents) : "…"}
          hint={d ? `${d.counts.unpaid + d.counts.partial} invoice${d.counts.unpaid + d.counts.partial === 1 ? "" : "s"} not fully paid` : undefined} />
        <MetricCard label="Invoiced" icon={Receipt} iconTone="info" value={d ? money(d.totals.billedCents) : "…"} hint={d ? `${d.counts.unpaid + d.counts.partial + d.counts.paid} issued` : undefined} />
        <MetricCard label="Paid" icon={Wallet} iconTone="success" value={d ? money(d.totals.paidCents) : "…"} hint={d ? `${d.counts.paid} paid in full` : undefined} />
        <MetricCard label="Drafts" icon={FileText} value={d ? d.counts.draft : "…"} hint={d?.counts.draft ? "Not issued yet" : "None waiting"} />
      </div>

      <Panel
        title={searching ? `Invoices matching "${q.trim()}"` : `${usDate(from)} to ${usDate(to)}`}
        action={
          <div className="flex flex-wrap gap-1" role="group" aria-label="Show">
            {SHOWS.map((s) => {
              const n = !d ? null : s === "all" ? Object.values(d.counts).reduce((a, b) => a + b, 0) : s === "open" ? d.counts.unpaid + d.counts.partial : d.counts[s as PayState];
              return (
                <button key={s} onClick={() => setParams({ show: s === "all" ? null : s })}
                  className={cn("rounded-full px-2.5 py-1 text-xs font-semibold", show === s ? "bg-slate-900 text-white dark:bg-brand" : "text-slate-600 hover:bg-slate-100 dark:text-slate-300")}>
                  {SHOW_LABEL[s]}{n != null ? <span className="ml-1 font-normal opacity-70">{n}</span> : null}
                </button>
              );
            })}
          </div>
        }
        bodyClassName="p-0"
      >
        {(list.isLoading || setup.isLoading) && <Loading />}
        {list.error && <div className="p-5"><ErrorNote message={list.error.message} /></div>}
        {d && rows.length === 0 && (
          <EmptyState icon={Receipt} title={searching ? "No invoice found" : "No invoices here yet"}
            body={searching ? "Check the spelling or the invoice number." : "Press New invoice to make one for a patient."}
            action={!searching ? <Btn onClick={() => setCreating(true)}><FilePlus2 size={15} /> New invoice</Btn> : undefined} />
        )}
        {rows.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-100 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:border-slate-700">
                  <th className="px-5 py-2.5">Invoice</th>
                  <th className="px-3 py-2.5">{business === "dexafit" ? "Customer" : "Patient"}</th>
                  <th className="px-3 py-2.5">Date</th>
                  {business === "mypcp" && <th className="px-3 py-2.5">Office</th>}
                  <th className="px-3 py-2.5 text-right">Total</th>
                  <th className="px-3 py-2.5 text-right">Paid</th>
                  <th className="px-3 py-2.5 text-right">Balance</th>
                  <th className="px-5 py-2.5">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-700">
                {rows.map((r) => (
                  <tr key={r.id} className="cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/60" onClick={() => navigate(`/invoices/${r.id}`)}>
                    <td className="px-5 py-3">
                      <Link href={`/invoices/${r.id}`} className="font-semibold text-brand hover:underline" onClick={(e) => e.stopPropagation()}>{r.number ?? "Draft"}</Link>
                      {r.superbill && <span className="ml-2 text-[11px] text-slate-500">for insurance / HSA</span>}
                    </td>
                    <td className="px-3 py-3 font-medium text-slate-800 dark:text-slate-100">{r.customerName || <span className="font-normal text-slate-400">No name yet</span>}</td>
                    <td className="px-3 py-3 whitespace-nowrap text-slate-600 dark:text-slate-300">{usDate(r.issueDate ?? r.serviceDate) || "—"}</td>
                    {business === "mypcp" && <td className="px-3 py-3 text-slate-600 dark:text-slate-300">{r.clinicId ? clinicName.get(r.clinicId) ?? "—" : "—"}</td>}
                    <td className={cn("px-3 py-3 text-right tabular-nums", r.state === "void" && "text-slate-400 line-through")}>{money(r.totalCents)}</td>
                    <td className="px-3 py-3 text-right tabular-nums text-slate-600 dark:text-slate-300">{r.status === "issued" ? money(r.paidCents) : "—"}</td>
                    <td className="px-3 py-3 text-right font-semibold tabular-nums text-slate-900 dark:text-slate-50">{r.status === "issued" ? money(r.balanceCents) : "—"}</td>
                    <td className="px-5 py-3"><StateBadge state={r.state} />{r.viewedAt ? <span className="ml-2 text-[11px] text-slate-500">opened by patient</span> : r.sentVia ? <span className="ml-2 text-[11px] text-slate-500">{r.sentVia === "email" ? "emailed" : r.sentVia === "text" ? "text prepared" : "link copied"}</span> : null}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {d?.more && <p className="border-t border-slate-100 px-5 py-3 text-xs text-slate-500 dark:border-slate-700">Showing the newest 300. Narrow the dates or search to see others.</p>}
          </div>
        )}
      </Panel>

      <NewInvoiceDialog open={creating} onClose={() => setCreating(false)} businesses={businesses} preset={{ business }} />
      {setup.data?.isAdmin && <InvoiceSetupDialog open={settingUp} onClose={() => setSettingUp(false)} />}
    </CCMDashboardLayout>
  );
}
