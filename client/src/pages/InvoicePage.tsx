import { Link, useRoute } from "wouter";
import { ArrowLeft } from "lucide-react";
import { useAuth } from "@/_core/hooks/useAuth";
import { CCMDashboardLayout } from "@/components/CCMDashboardLayout";
import { useWorkspace } from "@/components/workspace/useWorkspace";
import { EmptyState, ErrorNote, Loading } from "@/components/workspace/ui";
import { DraftEditor } from "@/components/invoices/DraftEditor";
import { IssuedInvoice } from "@/components/invoices/IssuedInvoice";
import { StateBadge } from "@/components/invoices/shared";
import { trpc } from "@/lib/trpc";
import { INVOICE_BUSINESSES } from "@shared/invoices";

/** One invoice: a draft to fill in, or an issued invoice to take payment on, print and send. */
export default function InvoicePage() {
  const { user } = useAuth({ redirectOnUnauthenticated: true });
  const ws = useWorkspace();
  const [, params] = useRoute("/invoices/:id");
  const id = Number(params?.id);
  const enabled = !!user && !!ws.caps?.invoices && Number.isInteger(id) && id > 0;
  const setup = trpc.workspace.invoices.setup.useQuery(undefined, { enabled, staleTime: 60_000 });
  // While an online payment link is waiting, look again now and then so a payment shows up on its own.
  const q = trpc.workspace.invoices.get.useQuery({ id }, { enabled, retry: false, refetchInterval: (query) => (query.state.data?.payLink ? 20_000 : false) });

  if (!user || ws.loading) return null;
  if (!ws.caps?.invoices) {
    return <CCMDashboardLayout title="Invoices" pageTitle={false}><EmptyState title="Invoices aren't part of your role" body="Ask an admin if you need access." /></CCMDashboardLayout>;
  }
  const inv = q.data;
  return (
    <CCMDashboardLayout title="Invoices" pageTitle={false}>
      <div className="mb-5">
        <Link href={inv?.business === "dexafit" ? "/invoices?biz=dexafit" : "/invoices"} className="inline-flex items-center gap-1 text-sm font-semibold text-brand hover:underline"><ArrowLeft size={14} /> Invoices</Link>
        {inv && (
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <h2 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-50">{inv.status === "draft" ? "New invoice" : inv.number}</h2>
            <StateBadge state={inv.state} />
            <span className="text-sm text-slate-500">{INVOICE_BUSINESSES[inv.business]}{inv.customer.name ? ` · ${inv.customer.name}` : ""}</span>
          </div>
        )}
      </div>
      {(q.isLoading || setup.isLoading) && <Loading />}
      {q.error && <ErrorNote message={q.error.message} />}
      {setup.error && <ErrorNote message={setup.error.message} />}
      {inv && setup.data && (inv.status === "draft" ? <DraftEditor inv={inv} setup={setup.data} /> : <IssuedInvoice inv={inv} setup={setup.data} />)}
    </CCMDashboardLayout>
  );
}
