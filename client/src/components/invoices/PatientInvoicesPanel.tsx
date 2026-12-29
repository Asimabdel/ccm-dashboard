import { useMemo, useState } from "react";
import { Link, useLocation } from "wouter";
import { FilePlus2, Receipt } from "lucide-react";
import { Btn, EmptyState, ErrorNote, Loading, Panel } from "@/components/workspace/ui";
import { useWorkspace } from "@/components/workspace/useWorkspace";
import { trpc } from "@/lib/trpc";
import { money } from "@shared/payments";
import { usDate } from "@shared/invoices";
import { NewInvoiceDialog, StateBadge } from "./shared";

/** A patient's invoices (their page and their folder → Payments), with a button to make a new one. */
export function PatientInvoicesPanel({ subjectKey, name, clinicId }: { subjectKey: string; name: string; clinicId: number | null }) {
  const allowed = !!useWorkspace().caps?.invoices;
  const [, navigate] = useLocation();
  const q = trpc.workspace.invoices.forSubject.useQuery({ subjectKey }, { enabled: allowed });
  const [creating, setCreating] = useState(false);
  const utils = trpc.useUtils();
  const create = trpc.workspace.invoices.create.useMutation();
  const preset = useMemo(() => ({ business: "mypcp" as const, patient: { key: subjectKey, name }, clinicId }), [subjectKey, name, clinicId]);
  const rows = q.data ?? [];
  const owed = rows.reduce((s, r) => s + r.balanceCents, 0);
  // From the patient's own page the patient is already known: start the invoice straight away.
  const start = async () => {
    const r = await create.mutateAsync({ business: "mypcp", subjectKey, clinicId }).catch(() => null);
    if (!r) { setCreating(true); return; }
    void utils.workspace.invoices.invalidate();
    navigate(`/invoices/${r.id}`);
  };
  // Only the people who make invoices (front desk, office managers, admins) see them here.
  if (!allowed) return null;
  return (
    <>
      <Panel title="Invoices" subtitle={rows.length ? (owed ? `${money(owed)} still owed` : "Nothing owed") : undefined}
        action={<Btn size="sm" disabled={create.isPending} onClick={() => void start()}><FilePlus2 size={13} /> New invoice</Btn>} bodyClassName="p-0">
        {q.isLoading && <Loading />}
        {q.error && <div className="p-5"><ErrorNote message={q.error.message} /></div>}
        {q.data && rows.length === 0 && <EmptyState icon={Receipt} title="No invoices" body="Invoices made for this patient show here." />}
        {rows.length > 0 && (
          <ul className="divide-y divide-slate-100 dark:divide-slate-700">
            {rows.map((r) => (
              <li key={r.id}>
                <Link href={`/invoices/${r.id}`} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 text-sm hover:bg-slate-50 dark:hover:bg-slate-800/60">
                  <span>
                    <span className="font-semibold text-brand">{r.number ?? "Draft"}</span>
                    <span className="ml-2 text-xs text-slate-500">{usDate(r.issueDate ?? r.serviceDate)}{r.superbill ? " · for insurance / HSA" : ""}</span>
                  </span>
                  <span className="flex items-center gap-3">
                    <StateBadge state={r.state} />
                    <span className="w-24 text-right font-semibold tabular-nums text-slate-900 dark:text-slate-50">{money(r.totalCents)}</span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Panel>
      <NewInvoiceDialog open={creating} onClose={() => setCreating(false)} businesses={["mypcp"]} preset={preset} />
    </>
  );
}
