// An invoice as a PDF: letter size, the business's name and office at the top, who it's for, the
// lines, the totals, the payments received and what is still due. A fully paid invoice prints as a
// receipt; a "receipt for insurance or HSA" adds the codes, the provider's NPI and the Tax ID.
// English or Spanish, per invoice. A draft or a voided invoice carries a watermark.
import { LineCapStyle, PDFDocument, StandardFonts, degrees, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import { INVOICE_TEXT, PAY_METHODS, PAY_METHODS_ES, documentTitle, longDate, usDate } from "../shared/invoices";
import { money } from "../shared/payments";
import { BRAND_CIRCLES, BRAND_PATHS, BRAND_VIEW } from "../shared/stamps";
import type { InvoiceView } from "./invoiceDb";

const PAGE = { w: 612, h: 792, margin: 54 };
const RIGHT = PAGE.w - PAGE.margin;
const WIDTH = PAGE.w - PAGE.margin * 2;
const TEAL = rgb(0.059, 0.463, 0.431); // #0f766e
const TEAL_SOFT = rgb(0.906, 0.969, 0.961);
const INK = rgb(0.06, 0.09, 0.16);
const MUTED = rgb(0.33, 0.39, 0.47);
const LINE = rgb(0.85, 0.88, 0.91);
const GREEN = rgb(0.02, 0.47, 0.34);
const RED = rgb(0.73, 0.11, 0.11);
const hex = (h: string) => { const n = parseInt(h.slice(1), 16); return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255); };

/** The standard PDF fonts cover Western characters only: anything else becomes "?". */
function safe(font: PDFFont, s: string) {
  const t = s.replace(/[\r\t]/g, " ").replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/−/g, "-").replace(/…/g, "...");
  try { font.encodeText(t); return t; } catch { return t.replace(/[^\x20-\x7E\xA0-\xFF–—•\n]/g, "?"); }
}

function drawBrand(page: PDFPage, left: number, top: number, size: number) {
  const k = size / BRAND_VIEW.size;
  const x0 = left - BRAND_VIEW.x * k, y0 = top + BRAND_VIEW.y * k;
  for (const p of BRAND_PATHS) page.drawSvgPath(p.d, { x: x0, y: y0, scale: k, borderColor: hex(p.color), borderWidth: p.width, borderLineCap: LineCapStyle.Round });
  for (const c of BRAND_CIRCLES) page.drawCircle({ x: x0 + c.cx * k, y: y0 - c.cy * k, size: c.r * k, ...(c.fill ? { color: hex(c.fill) } : {}), ...(c.stroke ? { borderColor: hex(c.stroke), borderWidth: c.width * k } : {}) });
}

function wrap(text: string, size: number, font: PDFFont, width: number): string[] {
  const out: string[] = [];
  for (const para of safe(font, text).split("\n")) {
    let line = "";
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(next, size) <= width) { line = next; continue; }
      if (line) out.push(line);
      let w = word;
      while (font.widthOfTextAtSize(w, size) > width && w.length > 1) {
        let cut = w.length;
        while (cut > 1 && font.widthOfTextAtSize(w.slice(0, cut), size) > width) cut--;
        out.push(w.slice(0, cut));
        w = w.slice(cut);
      }
      line = w;
    }
    out.push(line);
  }
  return out;
}

export async function invoicePdf(v: InvoiceView): Promise<{ bytes: Buffer; fileName: string; title: string }> {
  const lang = v.language;
  const t = INVOICE_TEXT[lang];
  const methods = lang === "es" ? PAY_METHODS_ES : PAY_METHODS;
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  let page = pdf.addPage([PAGE.w, PAGE.h]);
  let y = PAGE.h - PAGE.margin;
  const newPage = () => { page = pdf.addPage([PAGE.w, PAGE.h]); y = PAGE.h - PAGE.margin; };
  const ensure = (h: number) => { if (y - h < PAGE.margin + 24) newPage(); };
  const put = (s: string, x: number, yy: number, o: { size?: number; bold?: boolean; color?: ReturnType<typeof rgb> } = {}) =>
    page.drawText(safe(o.bold ? bold : font, s), { x, y: yy, size: o.size ?? 10, font: o.bold ? bold : font, color: o.color ?? INK });
  const putRight = (s: string, right: number, yy: number, o: { size?: number; bold?: boolean; color?: ReturnType<typeof rgb> } = {}) => {
    const f = o.bold ? bold : font, size = o.size ?? 10, txt = safe(f, s);
    page.drawText(txt, { x: right - f.widthOfTextAtSize(txt, size), y: yy, size, font: f, color: o.color ?? INK });
  };
  const para = (s: string, o: { size?: number; bold?: boolean; color?: ReturnType<typeof rgb>; x?: number; width?: number; gap?: number } = {}) => {
    if (!s.trim()) return;
    const size = o.size ?? 10, f = o.bold ? bold : font, x = o.x ?? PAGE.margin, lead = size * 1.4;
    for (const line of wrap(s, size, f, o.width ?? RIGHT - x)) {
      ensure(lead);
      page.drawText(line, { x, y: y - size, size, font: f, color: o.color ?? INK });
      y -= lead;
    }
    y -= o.gap ?? 0;
  };

  // ---- Who it's from, and what this is -------------------------------------------------------
  const title = documentTitle({ status: v.status, totalCents: v.totals.totalCents, paidCents: v.totals.paidCents, superbill: v.superbill }, lang);
  const top = PAGE.h - PAGE.margin;
  const mark = v.business === "mypcp";
  const nameX = mark ? PAGE.margin + 48 : PAGE.margin;
  if (mark) drawBrand(page, PAGE.margin, top + 6, 40);
  put(v.header.name, nameX, top - 14, { size: 17, bold: true, color: TEAL });
  let hy = top - 28;
  const head = [
    v.header.legalName && v.header.legalName !== v.header.name ? v.header.legalName : "",
    v.header.office && v.header.office !== v.header.name ? v.header.office : "",
    v.header.address,
    [v.header.phone, v.header.email].filter(Boolean).join("  ·  "),
  ].filter(Boolean);
  for (const h of head) for (const line of wrap(h, 9.5, font, 280)) { put(line, nameX, hy, { size: 9.5, color: MUTED }); hy -= 12.5; }
  putRight(title, RIGHT, top - 16, { size: 20, bold: true });
  if (v.superbill) { const sub = wrap(t.superbillSub, 8.5, font, 200); sub.forEach((line, i) => putRight(line, RIGHT, top - 30 - i * 11, { size: 8.5, color: MUTED })); }
  y = Math.min(hy, top - 52) - 4;
  page.drawRectangle({ x: PAGE.margin, y, width: WIDTH, height: 2, color: TEAL });
  y -= 20;

  // ---- Who it's for (left), the facts (right) -------------------------------------------------
  const blockTop = y;
  put((v.superbill ? t.patient : t.billTo).toUpperCase(), PAGE.margin, y - 8, { size: 8, bold: true, color: MUTED });
  let ly = y - 24;
  put(v.customer.name || "—", PAGE.margin, ly, { size: 12, bold: true });
  ly -= 15;
  const who = [
    v.superbill && v.customer.dob ? `${t.dob}: ${usDate(v.customer.dob)}` : "",
    v.customer.address, v.customer.phone, v.customer.email,
  ].filter(Boolean);
  for (const w of who) for (const line of wrap(w, 9.5, font, 250)) { put(line, PAGE.margin, ly, { size: 9.5, color: MUTED }); ly -= 12.5; }

  const stateLabel = t.states[v.state];
  const facts: [string, string, boolean?][] = [
    [t.number, v.number ?? "—", true],
    [t.issued, v.issueDate ? longDate(v.issueDate, lang) : "—"],
    [t.serviceDate, v.serviceDate ? longDate(v.serviceDate, lang) : "—"],
    [t.due, v.state === "paid" ? "—" : v.dueDate && v.issueDate && v.dueDate > v.issueDate ? longDate(v.dueDate, lang) : t.dueOnReceipt],
    [t.status, stateLabel],
  ];
  let ry = blockTop - 8;
  for (const [k, val, strong] of facts) {
    putRight(k, RIGHT - 150, ry, { size: 9.5, color: MUTED });
    putRight(val, RIGHT, ry, { size: 9.5, bold: !!strong, color: k === t.status ? (v.state === "paid" ? GREEN : v.state === "void" ? RED : INK) : INK });
    ry -= 14.5;
  }
  y = Math.min(ly, ry) - 12;

  // ---- Receipt for insurance: the provider, the Tax ID, the diagnosis codes --------------------
  if (v.superbill) {
    const rows: string[] = [
      [v.provider ? `${t.provider}: ${v.provider.name}` : "", v.provider?.npi ? `${t.npi}: ${v.provider.npi}` : ""].filter(Boolean).join("     "),
      [v.header.taxId ? `${t.taxId}: ${v.header.taxId}` : "", `${t.placeOfService}: ${t.office}`].filter(Boolean).join("     "),
    ].filter(Boolean);
    const dx = v.diagnoses.map((d) => (d.text ? `${d.code}   ${d.text}` : d.code));
    const dxLines = dx.flatMap((d) => wrap(d, 9.5, font, WIDTH - 24));
    const boxH = 14 + rows.length * 14 + (dxLines.length ? 18 + dxLines.length * 12.5 : 0) + 6;
    ensure(boxH + 8);
    page.drawRectangle({ x: PAGE.margin, y: y - boxH, width: WIDTH, height: boxH, color: TEAL_SOFT });
    page.drawRectangle({ x: PAGE.margin, y: y - boxH, width: 3, height: boxH, color: TEAL });
    let by = y - 18;
    for (const r of rows) { put(r, PAGE.margin + 12, by, { size: 9.5 }); by -= 14; }
    if (dxLines.length) {
      by -= 4;
      put(t.diagnoses.toUpperCase(), PAGE.margin + 12, by, { size: 8, bold: true, color: MUTED });
      by -= 14;
      for (const line of dxLines) { page.drawText(line, { x: PAGE.margin + 12, y: by, size: 9.5, font, color: INK }); by -= 12.5; }
    }
    y -= boxH + 16;
  }

  // ---- The lines -------------------------------------------------------------------------------
  const showCode = v.lines.some((l) => l.code);
  const showOff = v.lines.some((l) => l.discountCents > 0);
  const col = { amount: RIGHT - 8, off: RIGHT - 80, price: RIGHT - (showOff ? 152 : 86), qty: RIGHT - (showOff ? 224 : 158) };
  const codeW = showCode ? 78 : 0;
  const qtyLeft = col.qty - 30;
  const descX = PAGE.margin + 8;
  const codeX = qtyLeft - codeW;
  const descW = (showCode ? codeX : qtyLeft) - descX - 10;
  const tableHead = () => {
    ensure(40);
    page.drawRectangle({ x: PAGE.margin, y: y - 20, width: WIDTH, height: 20, color: TEAL_SOFT });
    const hyy = y - 14;
    put(t.description.toUpperCase(), descX, hyy, { size: 8, bold: true, color: TEAL });
    if (showCode) put(t.code.toUpperCase(), codeX, hyy, { size: 8, bold: true, color: TEAL });
    putRight(t.qty.toUpperCase(), col.qty, hyy, { size: 8, bold: true, color: TEAL });
    putRight(t.price.toUpperCase(), col.price, hyy, { size: 8, bold: true, color: TEAL });
    if (showOff) putRight(t.discount.toUpperCase(), col.off, hyy, { size: 8, bold: true, color: TEAL });
    putRight(t.amount.toUpperCase(), col.amount, hyy, { size: 8, bold: true, color: TEAL });
    y -= 20;
  };
  tableHead();
  for (const l of v.lines) {
    const lines = wrap(l.description, 10, font, descW);
    const h = Math.max(1, lines.length) * 13.5 + 9;
    if (y - h < PAGE.margin + 24) { newPage(); tableHead(); }
    const ty = y - 16;
    lines.forEach((line, i) => page.drawText(line, { x: descX, y: ty - i * 13.5, size: 10, font, color: INK }));
    if (showCode && l.code) put(l.code, codeX, ty, { size: 10 });
    putRight(String(l.qty), col.qty, ty, { size: 10 });
    putRight(money(l.unitCents), col.price, ty, { size: 10 });
    if (showOff) putRight(l.discountCents ? `-${money(l.discountCents)}` : "", col.off, ty, { size: 10 });
    putRight(money(l.totalCents), col.amount, ty, { size: 10 });
    y -= h;
    page.drawLine({ start: { x: PAGE.margin, y }, end: { x: RIGHT, y }, thickness: 0.5, color: LINE });
  }
  if (!v.lines.length) { y -= 24; page.drawLine({ start: { x: PAGE.margin, y }, end: { x: RIGHT, y }, thickness: 0.5, color: LINE }); }

  // ---- Totals, payments received, balance ------------------------------------------------------
  const tot = v.totals;
  const rowsNeeded = (tot.discountCents ? 2 : 0) + 1 + v.payments.length + v.payments.filter((p) => p.refundedCents > 0).length + 1;
  ensure(rowsNeeded * 16 + 44);
  y -= 12;
  const labelRight = RIGHT - 110;
  const totalsTop = y;
  const row = (k: string, val: string, o: { bold?: boolean; color?: ReturnType<typeof rgb>; size?: number } = {}) => {
    putRight(k, labelRight, y - 10, { size: o.size ?? 10, bold: o.bold, color: o.color ?? MUTED });
    putRight(val, col.amount, y - 10, { size: o.size ?? 10, bold: o.bold, color: o.bold ? INK : o.color ?? INK });
    y -= 16;
  };
  if (tot.discountCents) { row(t.subtotal, money(tot.subtotalCents)); row(t.discounts, `-${money(tot.discountCents)}`); }
  row(t.total, money(tot.totalCents), { bold: true, color: INK });
  for (const p of v.payments) {
    row(`${t.paid} ${usDate(p.paidOn)} · ${methods[p.method] ?? p.method}${p.reference && p.method !== "square" ? ` · ${p.reference}` : ""}`, `-${money(p.amountCents)}`, { size: 9.5 });
    if (p.refundedCents > 0) row(`${t.refunded} · ${methods[p.method] ?? p.method}`, money(p.refundedCents), { size: 9.5 });
  }
  y -= 4;
  const dueH = 26;
  const paid = v.state === "paid";
  page.drawRectangle({ x: RIGHT - 250, y: y - dueH, width: 250, height: dueH, color: paid ? rgb(0.9, 0.97, 0.93) : TEAL_SOFT });
  put(t.balance.toUpperCase(), RIGHT - 240, y - 17, { size: 9, bold: true, color: paid ? GREEN : TEAL });
  putRight(money(tot.balanceCents), col.amount, y - 18, { size: 13, bold: true, color: paid ? GREEN : INK });
  y -= dueH;
  // Paid in full: a stamp to the left of the totals.
  if (paid) {
    const label = safe(bold, t.paidInFull), size = 13, w = bold.widthOfTextAtSize(label, size) + 24;
    const sy = Math.min(totalsTop - 34, y + 4);
    page.drawRectangle({ x: PAGE.margin, y: sy, width: w, height: 28, borderColor: GREEN, borderWidth: 1.6, color: rgb(1, 1, 1) });
    page.drawText(label, { x: PAGE.margin + 12, y: sy + 9, size, font: bold, color: GREEN });
  }
  y -= 22;

  // ---- Notes and the closing lines -------------------------------------------------------------
  if (v.notes.trim()) {
    ensure(40);
    put(t.notes.toUpperCase(), PAGE.margin, y - 8, { size: 8, bold: true, color: MUTED });
    y -= 14;
    para(v.notes, { size: 10, gap: 10 });
  }
  if (v.status === "void" && v.voidReason) para(`${t.void}: ${v.voidReason}`, { size: 10, color: RED, gap: 8 });
  if (v.superbill) para(t.superbillNote, { size: 9, color: MUTED, gap: 8 });
  const footer = (lang === "es" ? v.header.footerEs || v.header.footerEn : v.header.footerEn).trim();
  if (footer) para(footer, { size: 9.5, gap: 6 });
  ensure(30);
  para(`${v.business === "dexafit" ? t.thanksDexafit : t.thanks} ${t.questions(v.header.phone || null)}`, { size: 9.5, color: MUTED });

  // ---- Every page: a watermark on drafts and voided invoices, and the footer --------------------
  const pages = pdf.getPages();
  const watermark = v.status === "draft" ? t.draft : v.status === "void" ? t.void : null;
  const ref = v.number ?? t.states.draft;
  pages.forEach((pg, i) => {
    if (watermark) {
      const size = 110, w = bold.widthOfTextAtSize(safe(bold, watermark), size);
      const a = Math.PI / 4;
      pg.drawText(safe(bold, watermark), { x: PAGE.w / 2 - (w / 2) * Math.cos(a) + 28, y: PAGE.h / 2 - (w / 2) * Math.sin(a) - 20, size, font: bold, color: v.status === "void" ? RED : MUTED, opacity: 0.1, rotate: degrees(45) });
    }
    pg.drawLine({ start: { x: PAGE.margin, y: 40 }, end: { x: RIGHT, y: 40 }, thickness: 0.5, color: LINE });
    pg.drawText(safe(font, `${v.header.name} · ${ref}`), { x: PAGE.margin, y: 28, size: 8, font, color: MUTED });
    const right = t.page(i + 1, pages.length);
    pg.drawText(right, { x: RIGHT - font.widthOfTextAtSize(right, 8), y: 28, size: 8, font, color: MUTED });
  });
  const docName = title.charAt(0) + title.slice(1).toLowerCase();
  pdf.setTitle(`${docName} ${ref}`);
  pdf.setAuthor(v.header.name);
  const bytes = Buffer.from(await pdf.save());
  return { bytes, fileName: `${docName} ${ref}.pdf`.replace(/[\\/:*?"<>|]/g, " "), title: `${docName} ${ref}` };
}
