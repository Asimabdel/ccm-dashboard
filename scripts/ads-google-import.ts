// Writes the campaign kit as files Google Ads can take in one go (2026-12-03), so the campaigns don't have to be
// typed in by hand: `corepack pnpm exec tsx scripts/ads-google-import.ts [monthly budget]`.
//
// Output (ads-launch/, not committed):
//   google-ads-import.csv   campaigns (PAUSED), 6-mile circles, ad groups, search words, blocked words and ads, in
//                           the column names Google Ads Editor uses for its own exports and imports.
//   google-ads-extras.txt   the few things added once by hand: sitelinks, callouts, services list, call extension.
//
// Everything is created paused. Nothing here talks to Google; the file is uploaded by the owner (or with them watching).
// The clinic list is the practice's own public clinic addresses with the map points MyPCP already keeps for clock-in.
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { AD_LIMITS, buildAdKit, type KitClinic } from "../shared/adKit";
import { CLINIC_PHONE } from "../shared/insurance";

const CLINICS: (KitClinic & { lat: number; lng: number })[] = [
  { id: 2, name: "MyPCP Dr - Cypress", address: "7050 Lakeview Haven Dr, Ste 100, Houston, TX 77095", lat: 29.880863, lng: -95.64965 },
  { id: 4, name: "MyPCP Dr - Highland Knolls", address: "22214 Highland Knolls Dr, Ste A, Katy, TX 77450", lat: 29.759017, lng: -95.757317 },
  { id: 1, name: "MyPCP Dr - Katy", address: "21398 Provincial Blvd, Katy, TX 77450", lat: 29.776302, lng: -95.739554 },
  { id: 3, name: "MyPCP Dr - Westheimer", address: "12121 Richmond Ave, Ste 216, Houston, TX 77082", lat: 29.729169, lng: -95.5936 },
];
/** The most to pay for one click while Google is still learning (kit setting "Bidding"). */
const TOP_CLICK_PRICE = "6.00";

const monthlyBudget = Number(process.argv[2] ?? 2500);
if (!Number.isFinite(monthlyBudget) || monthlyBudget <= 0) throw new Error("Monthly budget must be a number above 0.");
const kit = buildAdKit(CLINICS, { monthlyBudget, spanish: true, selfPay: false, sameWeek: false });
if (kit.dropped.length) throw new Error(`Lines over Google's limits:\n${kit.dropped.join("\n")}`);

const HEADLINES = Array.from({ length: AD_LIMITS.maxHeadlines }, (_, i) => `Headline ${i + 1}`);
const DESCRIPTIONS = Array.from({ length: AD_LIMITS.maxDescriptions }, (_, i) => `Description ${i + 1}`);
const COLUMNS = [
  "Campaign", "Campaign Type", "Networks", "Budget", "Budget type", "Languages", "Bid Strategy Type", "Maximum CPC bid limit", "Final URL suffix",
  "Location", "Radius", "Unit",
  "Ad Group", "Max CPC",
  "Keyword", "Criterion Type",
  "Ad type", ...HEADLINES, ...DESCRIPTIONS, "Path 1", "Path 2", "Final URL",
  "Campaign Status", "Ad Group Status", "Status",
] as const;
type Row = Partial<Record<(typeof COLUMNS)[number], string>>;

const rows: Row[] = [];
const place = new Map(CLINICS.map((c) => [c.id, c]));
for (const c of kit.campaigns) {
  rows.push({
    Campaign: c.googleName, "Campaign Type": "Search", Networks: "Google search", Budget: (c.dailyBudgetCents / 100).toFixed(2), "Budget type": "Daily",
    Languages: c.language === "es" ? "en;es" : "en", "Bid Strategy Type": "Maximize clicks", "Maximum CPC bid limit": TOP_CLICK_PRICE, "Final URL suffix": c.suffix, "Campaign Status": "Paused",
  });
  for (const a of c.areas) {
    const p = place.get(a.clinicId);
    if (!p) throw new Error(`No map point for clinic ${a.clinicName}`);
    rows.push({ Campaign: c.googleName, Location: `(${a.radiusMiles}mi:${p.lat.toFixed(6)}:${p.lng.toFixed(6)})`, Radius: String(a.radiusMiles), Unit: "mi" });
  }
  for (const n of c.negatives) rows.push({ Campaign: c.googleName, Keyword: n, "Criterion Type": "Campaign Negative Phrase" });
  for (const g of c.adGroups) {
    rows.push({ Campaign: c.googleName, "Ad Group": g.name, "Max CPC": TOP_CLICK_PRICE, "Ad Group Status": "Enabled" });
    for (const k of g.keywords) rows.push({ Campaign: c.googleName, "Ad Group": g.name, Keyword: k.text, "Criterion Type": k.match === "exact" ? "Exact" : "Phrase", Status: "Enabled" });
    const ad: Row = { Campaign: c.googleName, "Ad Group": g.name, "Ad type": "Responsive search ad", "Path 1": g.path1, "Path 2": g.path2, "Final URL": c.finalUrl, Status: "Enabled" };
    g.headlines.forEach((h, i) => { ad[HEADLINES[i] as keyof Row] = h; });
    g.descriptions.forEach((d, i) => { ad[DESCRIPTIONS[i] as keyof Row] = d; });
    rows.push(ad);
  }
}

const cell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
const csv = [COLUMNS.join(","), ...rows.map((r) => COLUMNS.map((c) => cell(r[c] ?? "")).join(","))].join("\r\n") + "\r\n";

const extras = [
  "EXTRAS TO ADD ONCE, FOR THE WHOLE ACCOUNT (Google Ads > Assets)",
  "",
  "Sitelinks (text | line 1 | line 2 | link)",
  ...kit.sitelinks.map((s) => `  ${s.text} | ${s.line1} | ${s.line2} | ${s.url}`),
  "",
  "Callouts",
  ...kit.callouts.map((c) => `  ${c}`),
  "",
  `Structured snippet, header "${kit.snippets.header}"`,
  ...kit.snippets.values.map((v) => `  ${v}`),
  "",
  `Call: ${CLINIC_PHONE}, United States, shown Monday to Friday 9 AM to 5 PM only`,
  "",
  "SETTINGS TO CHECK ON EVERY CAMPAIGN AFTER THE IMPORT",
  ...kit.settings.map((s) => `  ${s.label}: ${s.value}`),
  "",
  "ONLY THE PRACTICE CAN CONFIRM, BEFORE ANY AD IS SWITCHED ON",
  ...kit.confirm.map((c) => `  [ ] ${c}`),
  "",
].join("\r\n");

const dir = resolve(process.cwd(), "ads-launch");
mkdirSync(dir, { recursive: true });
// A byte-order mark so Excel and Google read the Spanish accents correctly.
writeFileSync(resolve(dir, "google-ads-import.csv"), "﻿" + csv, "utf8");
writeFileSync(resolve(dir, "google-ads-extras.txt"), "﻿" + extras, "utf8");

const count = (f: (r: Row) => boolean) => rows.filter(f).length;
console.log(`Monthly budget $${monthlyBudget}: ${kit.campaigns.length} campaigns, ${count((r) => !!r["Ad Group"] && !r.Keyword && !r["Ad type"])} ad groups, ${count((r) => !!r.Keyword && !/Negative/.test(r["Criterion Type"] ?? ""))} search words, ${count((r) => /Negative/.test(r["Criterion Type"] ?? ""))} blocked words, ${count((r) => !!r["Ad type"])} ads, ${count((r) => !!r.Location)} circles.`);
for (const c of kit.campaigns) console.log(`  ${c.googleName}: $${(c.dailyBudgetCents / 100).toFixed(2)} a day ($${(c.monthlyBudgetCents / 100).toFixed(2)} a month)`);
console.log(`Written to ${dir}`);
