// The patient's side of an invoice link: public (no MyPCP login). The link token finds the invoice;
// the date of birth (or the last 4 digits of the phone number) opens it, with a lockout after a few
// wrong tries. Everything is a POST (mutation) so nothing identifying lands in URLs or logs.
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { publicProcedure, router } from "../_core/trpc";
import type { TrpcContext } from "../_core/context";
import * as invoices from "../invoiceDb";

const token = z.string().min(20).max(80);
const answer = z.string().min(1).max(20);

// A light per-instance brake on hammering (the real protection is the unguessable link plus the lockout).
const hits = new Map<string, { n: number; since: number }>();
function brake(ctx: TrpcContext, max: number) {
  const fwd = ctx.req?.headers?.["x-forwarded-for"];
  const ip = (typeof fwd === "string" ? fwd.split(",")[0]!.trim() : null) || ctx.req?.ip || "?";
  const now = Date.now();
  const h = hits.get(ip);
  if (!h || now - h.since > 10 * 60_000) { hits.set(ip, { n: 1, since: now }); return; }
  if (++h.n > max) throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "slow_down" });
  if (hits.size > 5000) hits.clear();
}

export const invoicePublicRouter = router({
  open: publicProcedure.input(z.object({ token })).mutation(({ ctx, input }) => {
    brake(ctx, 60);
    return invoices.publicInvoiceOpen(input.token);
  }),
  view: publicProcedure.input(z.object({ token, answer })).mutation(({ ctx, input }) => {
    brake(ctx, 40);
    return invoices.publicInvoiceView(input.token, input.answer);
  }),
  pdf: publicProcedure.input(z.object({ token, answer })).mutation(({ ctx, input }) => {
    brake(ctx, 20);
    return invoices.publicInvoicePdf(input.token, input.answer);
  }),
});
