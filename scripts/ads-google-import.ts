// Writes the campaign kit as spreadsheets for Google Ads' own bulk upload (Tools > Bulk actions > Uploads), so the
// campaigns don't have to be typed in by hand: `corepack pnpm exec tsx scripts/ads-google-import.ts [monthly budget]`.
//
// The column names and values are the ones in Google's upload templates (read 2026-12-03 from
// gstatic.com/adwords/campaignmgmt/templates/*_template.csv): a "Row Type" and "Action" on every line,
// "Phrase match" / "Exact match", campaign-level blocked words as "Negative keyword" rows, and the
// required "EU political ads" answer (No).
//
// Output (ads-launch/, not committed), uploaded in this order, each one previewed first:
//   1-campaigns.csv          5 campaigns, all PAUSED, with budget, language, area and the tracking suffix
//   2-ad-groups.csv          23 ad groups
//   3-keywords.csv           236 search words
//   4-negative-keywords.csv  the blocked words, per campaign
//   5-ads.csv                23 responsive search ads
//   6-sitelinks.csv          the extra links under the ad, per campaign
//   google-ads-extras.txt    what is still set by hand (top click price, call button, callouts) and the checklist
//
// Nothing here talks to Google. Areas: the upload takes "miles around a named place", not a street address, so
// each clinic's circle is drawn around its ZIP code; the exact address can be set in the campaign's Locations later.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { AD_LIMITS, buildAdKit, weightLossCampaign, type KitClinic } from "../shared/adKit";
import { CLINIC_PHONE } from "../shared/insurance";

/** "place" is the ZIP code the way Google names it (its preview suggests the spelling when it is off). */
const CLINICS: (KitClinic & { zip: string; place: string })[] = [
  { id: 2, name: "MyPCP Dr - Cypress", address: "7050 Lakeview Haven Dr, Ste 100, Houston, TX 77095", zip: "77095", place: "Houston, Texas 77095, United States" },
  { id: 4, name: "MyPCP Dr - Highland Knolls", address: "22214 Highland Knolls Dr, Ste A, Katy, TX 77450", zip: "77450", place: "Katy, Texas 77450, United States" },
  { id: 1, name: "MyPCP Dr - Katy", address: "21398 Provincial Blvd, Katy, TX 77450", zip: "77450", place: "Katy, Texas 77450, United States" },
  { id: 3, name: "MyPCP Dr - Westheimer", address: "12121 Richmond Ave, Ste 216, Houston, TX 77082", zip: "77082", place: "Houston, Texas 77082, United States" },
];
/** The most to pay for one click while Google is still learning (kit setting "Bidding"). Set by hand: the upload has no column for it. */
const TOP_CLICK_PRICE = "6.00";

const monthlyBudget = Number(process.argv[2] ?? 2500);
if (!Number.isFinite(monthlyBudget) || monthlyBudget <= 0) throw new Error("Monthly budget must be a number above 0.");
const kit = buildAdKit(CLINICS, { monthlyBudget, spanish: true, selfPay: false, sameWeek: false });
if (kit.dropped.length) throw new Error(`Lines over Google's limits:\n${kit.dropped.join("\n")}`);

// The weight loss test: its own campaign and its own money (second argument, dollars a month; 304 is $10 a day).
const weightLossMonthly = Number(process.argv[3] ?? 304);
const weightLoss = weightLossCampaign(CLINICS, weightLossMonthly);
if (weightLoss.dropped.length) throw new Error(`Lines over Google's limits:\n${weightLoss.dropped.join("\n")}`);
const allCampaigns = [...kit.campaigns, weightLoss.campaign];

type Row = Record<string, string>;
const HEADLINES = Array.from({ length: AD_LIMITS.maxHeadlines }, (_, i) => `Headline ${i + 1}`);
const DESCRIPTIONS = Array.from({ length: AD_LIMITS.maxDescriptions }, (_, i) => `Description ${i + 1}`);
const placeOf = new Map(CLINICS.map((c) => [c.id, c.place]));
const area = (clinicIds: number[], miles: number) => Array.from(new Set(clinicIds.map((id) => placeOf.get(id)!))).map((place) => `${miles} | mi | ${place}`).join(" ; ");

const campaigns: Row[] = [], adGroups: Row[] = [], keywords: Row[] = [], negatives: Row[] = [], ads: Row[] = [], sitelinks: Row[] = [];
for (const c of allCampaigns) {
  campaigns.push({
    "Row Type": "Campaign", Action: "Add", "Campaign status": "Paused", Campaign: c.googleName, "Campaign type": "Search", Networks: "Google search",
    Budget: (c.dailyBudgetCents / 100).toFixed(2), "Budget type": "Daily", "Bid strategy type": "Maximize clicks", Language: c.language === "es" ? "en; es" : "en",
    Location: area(c.areas.map((a) => a.clinicId), c.areas[0]?.radiusMiles ?? 6), "Final URL suffix": c.suffix, "EU political ads": "No",
  });
  for (const n of c.negatives) negatives.push({ "Row Type": "Negative keyword", Action: "Add", "Keyword status": "Enabled", Level: "Campaign", Campaign: c.googleName, "Negative keyword": n, Type: "Phrase match" });
  for (const g of c.adGroups) {
    adGroups.push({ "Row Type": "Ad group", Action: "Add", "Ad group status": "Enabled", Campaign: c.googleName, "Ad group": g.name, "Ad group type": "Standard" });
    for (const k of g.keywords) keywords.push({ "Row Type": "Keyword", Action: "Add", "Keyword status": "Enabled", Campaign: c.googleName, "Ad group": g.name, Keyword: k.text, Type: k.match === "exact" ? "Exact match" : "Phrase match" });
    const ad: Row = { "Row Type": "Ad", Action: "Add", "Ad status": "Enabled", Campaign: c.googleName, "Ad group": g.name, "Ad type": "Responsive search ad", "Path 1": g.path1, "Path 2": g.path2, "Final URL": c.finalUrl };
    g.headlines.forEach((h, i) => { ad[HEADLINES[i]!] = h; });
    g.descriptions.forEach((d, i) => { ad[DESCRIPTIONS[i]!] = d; });
    ads.push(ad);
  }
  for (const s of kit.sitelinks) sitelinks.push({ "Row Type": "Sitelink", Action: "Add", "Asset action": "Create new", Level: "Campaign", Campaign: c.googleName, "Sitelink text": s.text, "Final URL": s.url, Description: s.line1, "Description 2": s.line2 });
}

const FILES: { name: string; columns: string[]; rows: Row[] }[] = [
  { name: "1-campaigns.csv", columns: ["Row Type", "Action", "Campaign status", "Campaign", "Campaign type", "Networks", "Budget", "Budget type", "Bid strategy type", "Language", "Location", "Final URL suffix", "EU political ads"], rows: campaigns },
  { name: "2-ad-groups.csv", columns: ["Row Type", "Action", "Ad group status", "Campaign", "Ad group", "Ad group type"], rows: adGroups },
  { name: "3-keywords.csv", columns: ["Row Type", "Action", "Keyword status", "Campaign", "Ad group", "Keyword", "Type"], rows: keywords },
  { name: "4-negative-keywords.csv", columns: ["Row Type", "Action", "Keyword status", "Level", "Campaign", "Negative keyword", "Type"], rows: negatives },
  { name: "5-ads.csv", columns: ["Row Type", "Action", "Ad status", "Campaign", "Ad group", "Ad type", ...HEADLINES, ...DESCRIPTIONS, "Path 1", "Path 2", "Final URL"], rows: ads },
  { name: "6-sitelinks.csv", columns: ["Row Type", "Action", "Asset action", "Level", "Campaign", "Sitelink text", "Final URL", "Description", "Description 2"], rows: sitelinks },
];

const cell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
const dir = resolve(process.cwd(), "ads-launch");
mkdirSync(dir, { recursive: true });
for (const f of FILES) {
  const csv = [f.columns.join(","), ...f.rows.map((r) => f.columns.map((c) => cell(r[c] ?? "")).join(","))].join("\r\n") + "\r\n";
  // A byte-order mark so Excel and Google read the Spanish accents correctly.
  writeFileSync(resolve(dir, f.name), "﻿" + csv, "utf8");
}

const extras = [
  "SET BY HAND IN GOOGLE ADS AFTER THE UPLOADS (the upload has no column for these)",
  "",
  `Top price per click: $${TOP_CLICK_PRICE} on every campaign (campaign Settings > Bidding > "Set a maximum cost per click bid limit").`,
  "Area: each circle is drawn around the clinic's ZIP code. To centre it on the clinic itself: campaign Settings > Locations > Advanced search > Radius > the address below.",
  ...kit.campaigns.flatMap((c) => c.areas.map((a) => `  ${c.googleName}: ${a.radiusMiles} miles around ${a.address ?? a.clinicName}`)),
  `Location options: "Presence: people in or regularly in your locations".`,
  `Call button: ${CLINIC_PHONE}, United States, shown Monday to Friday 9 AM to 5 PM only (Google asks you to accept its call ads terms first).`,
  "",
  "Callouts (Assets > Callout, account level)",
  ...kit.callouts.map((c) => `  ${c}`),
  "",
  `Structured snippet, header "${kit.snippets.header}"`,
  ...kit.snippets.values.map((v) => `  ${v}`),
  "",
  "SETTINGS TO CHECK ON EVERY CAMPAIGN",
  ...kit.settings.map((s) => `  ${s.label}: ${s.value}`),
  "",
  "ONLY THE PRACTICE CAN CONFIRM, BEFORE ANY AD IS SWITCHED ON",
  ...kit.confirm.map((c) => `  [ ] ${c}`),
  "",
].join("\r\n");
writeFileSync(resolve(dir, "google-ads-extras.txt"), "﻿" + extras, "utf8");

// What is NEW since the last upload: pass the folder holding the files that are already in Google Ads as the third
// argument (for example ads-launch/live-2026-12-03) and only the lines missing from it are written to ads-launch/add/.
// Uploading a line Google already has would be refused as a duplicate, so always upload from add/ after the first time.
const baseline = process.argv[4] ? resolve(process.cwd(), process.argv[4]) : null;
if (baseline) {
  const addDir = resolve(dir, "add");
  mkdirSync(addDir, { recursive: true });
  for (const f of FILES) {
    const lines = f.rows.map((r) => f.columns.map((c) => cell(r[c] ?? "")).join(","));
    const old = existsSync(resolve(baseline, f.name)) ? new Set(readFileSync(resolve(baseline, f.name), "utf8").replace(/^﻿/, "").split(/\r?\n/)) : new Set<string>();
    const fresh = lines.filter((l) => !old.has(l));
    writeFileSync(resolve(addDir, f.name), "﻿" + [f.columns.join(","), ...fresh].join("\r\n") + "\r\n", "utf8");
    console.log(`  new in ${f.name}: ${fresh.length}`);
  }
}

console.log(`Monthly budget $${monthlyBudget}: ${campaigns.length} campaigns, ${adGroups.length} ad groups, ${keywords.length} search words, ${negatives.length} blocked words, ${ads.length} ads, ${sitelinks.length} sitelinks.`);
for (const c of kit.campaigns) console.log(`  ${c.googleName}: $${(c.dailyBudgetCents / 100).toFixed(2)} a day ($${(c.monthlyBudgetCents / 100).toFixed(2)} a month)`);
console.log(`Written to ${dir}`);
