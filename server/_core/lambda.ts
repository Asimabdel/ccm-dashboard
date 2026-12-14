import "dotenv/config";
import express from "express";
import path from "path";
import serverless from "serverless-http";
import { createApp } from "./app";
import { finishReply, isBinaryReply, type LambdaReply } from "./replyShrink";

/**
 * AWS Lambda entry point (behind a Lambda Function URL — HTTPS built in).
 *
 * Serves BOTH the API and the built React SPA from one function:
 *   - createApp() registers the API routes (tRPC, OAuth, storage proxy).
 *   - The built client is bundled into the zip at ./public and served statically,
 *     with a catch-all that returns index.html for client-side routes.
 *
 * (On Vercel the SPA was served by the CDN; on Lambda there's no CDN, so the
 * function serves it itself.)
 */
const app = createApp();

const pub = path.resolve(import.meta.dirname, "public");
// Every file under /assets has a fingerprint of its contents in its name, so a browser can keep it for good.
// Before 2026-12-14 each page load asked the server about every one of them again (one Lambda run apiece).
app.use("/assets", express.static(path.join(pub, "assets"), { immutable: true, maxAge: "365d", index: false }));
// A program file that is gone (a tab left open across many releases): say so. Sending the page instead, as the
// catch-all below would, is read by the browser as broken code.
app.use("/assets", (_req, res) => { res.status(404).set("Cache-Control", "no-store").type("text/plain").send("Not found"); });
app.use(express.static(pub));
app.use((req, res, next) => {
  if (req.path.startsWith("/api/") || req.path.startsWith("/manus-storage/")) return next();
  res.sendFile(path.join(pub, "index.html"));
});

// Pictures and other non-text files go out as bytes (see isBinaryReply); text is compressed in finishReply.
const httpHandler = serverless(app, { binary: isBinaryReply });

/**
 * RDS only accepts connections from this function's security group, so schema
 * migrations run here rather than from a laptop. They're triggered by a DIRECT,
 * IAM-authorized invoke — `aws lambda invoke --payload '{"__migrate":"workforce"}'`.
 * API Gateway always wraps HTTP requests in its own event envelope (version,
 * requestContext, ...), so no web request can ever produce this payload.
 */
export const handler = async (event: any, context: any) => {
  if (event && event.__migrate === "workforce" && !event.requestContext && !event.version) {
    const { runWorkforceMigration } = await import("../workforceMigration");
    return { migrated: "workforce", applied: await runWorkforceMigration() };
  }
  if (event && event.__migrate === "workspace-check" && !event.requestContext && !event.version) {
    const { inspectWorkspace } = await import("../workspaceMigration");
    return { check: "workspace", ...(await inspectWorkspace()) };
  }
  if (event && event.__migrate === "workspace" && !event.requestContext && !event.version) {
    const { runWorkspaceMigration } = await import("../workspaceMigration");
    return { migrated: "workspace", applied: await runWorkspaceMigration() };
  }
  // Every 10 minutes from an EventBridge schedule (IAM-only, same reasoning as __migrate).
  // Every 2 minutes: new emails in the practice mailbox → patient-email tasks.
  if (event && event.__job === "gmail-sync" && !event.requestContext && !event.version) {
    const { runGmailSync, runGmailBackfill } = await import("../gmailSync");
    const { readPendingFaxes } = await import("../faxInbox");
    const started = Date.now();
    const sync = await runGmailSync({ maxMs: 9_000, manual: false });
    const faxBox = await runGmailSync({ slot: "fax", maxMs: 4_000, manual: false });
    // Faxes waiting for the AI read (each takes a few seconds; none starts after 17s so the run ends before 30s).
    const faxRead = await readPendingFaxes({ deadline: started + 17_000 });
    // Emails no patient matched: the AI reads who they're about (name + DOB → their care team).
    const { readPendingEmails } = await import("../emailRouting");
    const emailRead = await readPendingEmails({ deadline: started + 22_000 });
    // Then keep loading earlier emails ("Load the last 30 days") with the time left.
    const backfill = "skipped" in sync ? null : await runGmailBackfill({ deadline: started + 23_000 });
    return { ...sync, faxBox, faxRead, emailRead, backfill };
  }
  // Demo plan: one made-up Availity eligibility request (nothing stored), to check the reply format.
  if (event && event.__job === "availity-demo-probe" && !event.requestContext && !event.version) {
    const { demoCoverageProbe } = await import("../availityDb");
    return demoCoverageProbe();
  }
  // Evenings (EventBridge): check the next clinic day's patients' insurance with Availity.
  if (event && event.__job === "eligibility-nightly" && !event.requestContext && !event.version) {
    const { runNightly } = await import("../availityDb");
    return runNightly({ deadline: Date.now() + 25_000, date: typeof event.date === "string" ? event.date : undefined });
  }
  // Make someone an office manager for their Workforce home clinic (IAM-only; dry run unless apply).
  if (event && event.__job === "office-manager" && !event.requestContext && !event.version) {
    const { makeOfficeManager } = await import("../workspaceDb");
    return makeOfficeManager({ name: String(event.name ?? ""), apply: event.apply === true });
  }
  // Who every time-off request goes to (IAM-only; dry run unless apply).
  if (event && event.__job === "time-off-approver" && !event.requestContext && !event.version) {
    const { timeOffApproverJob } = await import("../workforceDb");
    return timeOffApproverJob({ name: String(event.name ?? ""), apply: event.apply === true });
  }
  // Who sees what in the Opportunity Finder (IAM-only check; staff names and clinics, no patients).
  if (event && event.__job === "opportunity-scopes" && !event.requestContext && !event.version) {
    const { opportunityScopeReport } = await import("../workspaceDb");
    return opportunityScopeReport();
  }
  // Load the practice's form wording into the Patient forms library (IAM-only; matched by English title).
  // Consent forms: re-check everyone who said Yes to a program and isn't enrolled yet (EventBridge, every 30 min).
  if (event && event.__job === "auto-enroll" && !event.requestContext && !event.version) {
    const { sweepEnrollments } = await import("../enrollDb");
    return sweepEnrollments();
  }
  if (event && event.__job === "intake-docs" && !event.requestContext && !event.version) {
    const { importDocuments } = await import("../intakeDb");
    return importDocuments(Array.isArray(event.docs) ? event.docs : []);
  }
  // A booking from the mypcpdr.com wizard, handed over by the clinic-booking-mailer Lambda (IAM-only).
  if (event && event.__job === "website-booking" && !event.requestContext && !event.version) {
    const { ingestBooking } = await import("../bookingsDb");
    return ingestBooking(event.booking ?? {});
  }
  // Every 2 minutes: the Practice Fusion chart sync (starts nightly or on request, then loads in chunks).
  if (event && event.__job === "pf-sync" && !event.requestContext && !event.version) {
    const { runPfSync, getSyncState } = await import("../pfSync");
    const out = await runPfSync({ deadline: Date.now() + 18_000 });
    // On a tick with nothing else to do, once per finished sync: signed visits → the schedule as Seen.
    if ("skipped" in out) {
      const { fillVisitsAfterSync } = await import("../pfVisitFill");
      const s = await getSyncState();
      const filled = await fillVisitsAfterSync({ phase: s.phase, lastSuccessAt: s.lastSuccessAt ?? null });
      if (filled) return { ...out, visitFill: filled };
      // Once a day from 6 AM: scheduled ABI-Q / PFT / RMR whose day passed with nothing done → a rebook call task.
      const { dailyRebookTick } = await import("../officeTestingDb");
      const rebook = await dailyRebookTick().catch((e) => { console.error("[office-tests-rebook] failed", (e as Error).message); return null; });
      if (rebook) { console.log("[office-tests-rebook]", JSON.stringify(rebook)); return { ...out, officeTestRebook: rebook }; }
    }
    return out;
  }
  // Every morning (EventBridge): who qualifies for care programs from their diagnoses (counts only in the log).
  if (event && event.__job === "program-suggest" && !event.requestContext && !event.version) {
    const { scanProgramSuggestions } = await import("../programsDb");
    return scanProgramSuggestions();
  }
  // Missed in-office tests → rebook call tasks (IAM-only; dry run unless apply; counts only). Runs once a day on a quiet pf-sync tick.
  if (event && event.__job === "office-tests-rebook" && !event.requestContext && !event.version) {
    const { rebookMissedOfficeTests } = await import("../officeTestingDb");
    return rebookMissedOfficeTests({ apply: event.apply === true, lookbackDays: typeof event.lookbackDays === "number" ? Math.min(60, Math.max(1, event.lookbackDays)) : undefined });
  }
  // How testing visits are labeled in the Practice Fusion chart copy (IAM-only, read-only; labels, calendars, counts, dates).
  if (event && event.__job === "office-test-encounters" && !event.requestContext && !event.version) {
    const { officeTestEncounterProbe } = await import("../officeTestEncounters");
    return officeTestEncounterProbe();
  }
  // ABI-Q / PFT / RMR already in the Practice Fusion chart copy → done tests (IAM-only; dry run unless apply; counts and test names only).
  if (event && event.__job === "office-tests-from-chart" && !event.requestContext && !event.version) {
    const { officeTestsFromChart } = await import("../officeTestingDb");
    return officeTestsFromChart({ apply: event.apply === true });
  }
  // One-time fill of the latest smoking status / BMI per chart from the chart copy (IAM-only; re-run until done).
  if (event && event.__job === "chart-facts-backfill" && !event.requestContext && !event.version) {
    const { backfillChartFacts } = await import("../chartFacts");
    return backfillChartFacts({ deadline: Date.now() + 24_000, restart: event.restart === true });
  }
  // Every night (EventBridge): add Practice Fusion chronic / behavioral diagnoses to CCM-roster records (counts only).
  if (event && event.__job === "condition-sync" && !event.requestContext && !event.version) {
    const { syncRosterConditions } = await import("../conditionSync");
    return syncRosterConditions({ apply: event.apply !== false, deadline: Date.now() + 24_000 });
  }
  // Merge duplicate roster records (IAM-only; dry run unless apply; counts only). Re-run until done.
  if (event && event.__job === "merge-duplicate-roster" && !event.requestContext && !event.version) {
    const { mergeDuplicates, mergeActor } = await import("../rosterMerge");
    return mergeDuplicates(await mergeActor(), { apply: event.apply === true, deadline: Date.now() + 22_000 });
  }
  // Seen visits from the Practice Fusion chart copy → the schedule (IAM-only; dry run unless apply; counts only).
  if (event && event.__job === "pf-visit-fill" && !event.requestContext && !event.version) {
    const { fillVisitsFromChart } = await import("../pfVisitFill");
    return fillVisitsFromChart({ apply: event.apply === true });
  }
  // Does Practice Fusion's per-patient API return more document kinds than the export? (IAM-only; counts only)
  if (event && event.__job === "pf-doc-probe" && !event.requestContext && !event.version) {
    const { pfDocProbe } = await import("../pfDocStats");
    return pfDocProbe({ deadline: Date.now() + 22_000 });
  }
  // Provider teams = the provider + the MAs at their clinic (IAM-only; dry run unless apply; staff names only).
  if (event && event.__job === "provider-teams-auto" && !event.requestContext && !event.version) {
    const { autoProviderTeams } = await import("../emailRouting");
    return autoProviderTeams({ apply: event.apply === true });
  }
  // Re-route patient emails already in the system (IAM-only; dry run unless apply; counts only).
  if (event && event.__job === "email-routing-refresh" && !event.requestContext && !event.version) {
    const { refreshEmailRouting } = await import("../emailRouting");
    return refreshEmailRouting({ apply: event.apply === true, days: Math.min(Number(event.days) || 14, 60), deadline: Date.now() + 22_000 });
  }
  // Complete care plans started before the specialized templates (IAM-only; dry run unless apply; counts only).
  if (event && event.__job === "careplan-refresh" && !event.requestContext && !event.version) {
    const { refreshPlans } = await import("../carePlansDb");
    return refreshPlans({ apply: event.apply === true, deadline: Date.now() + 22_000 });
  }
  // Clean roster condition lists filled from Practice Fusion (IAM-only; dry run unless apply; counts only).
  if (event && event.__job === "condition-cleanup" && !event.requestContext && !event.version) {
    const { cleanupRosterConditions } = await import("../conditionCleanup");
    return cleanupRosterConditions({ apply: event.apply === true, deadline: Date.now() + 22_000 });
  }
  // Which exact diagnoses CCM patients have (IAM-only; counts only, no names).
  // One-time (2026-10-04): the first overtime alerts were about a finished week but worded "heading into".
  if (event && event.__job === "fix-first-ot-alerts" && !event.requestContext && !event.version) {
    const { getDb } = await import("../db");
    const { sql } = await import("drizzle-orm");
    const d = await getDb();
    const [r] = (await d!.execute(sql`UPDATE workTasks SET
        title = REPLACE(title, 'Heading into overtime: ', 'Overtime, week of Sep 28: '),
        description = CONCAT('Week of Sep 28 – Oct 4: over 40 hours on the clock, so overtime pay applies. Check the punches on Workforce → Timesheets (lunch breaks weren''t on the clock before Oct 5).', CHAR(10), CHAR(10), 'From the time clock.')
      WHERE sourceType = 'attendance' AND sourceRef LIKE '%:2026-09-28:ot' AND title LIKE 'Heading into overtime:%'`)) as unknown as [{ affectedRows: number }];
    return { fixed: r.affectedRows };
  }
  // Time clock reminders, manager alerts and the Monday shout-out (every 5 minutes, IAM-only).
  if (event && event.__job === "workforce-alerts" && !event.requestContext && !event.version) {
    const { runWorkforceAlerts } = await import("../workforceAlerts");
    const r = await runWorkforceAlerts();
    if (r.reminders || r.alerts || r.shoutout) console.log("[workforce-alerts]", JSON.stringify(r));
    // Same schedule: website bookings nobody has called after 15 office minutes, and the end-of-day count.
    const { runBookingAlerts } = await import("../bookingAlerts");
    const bookingAlerts = await runBookingAlerts().catch((e: Error) => ({ error: e.message }));
    if ("error" in bookingAlerts) console.error("[booking-alerts] failed:", bookingAlerts.error);
    else if (bookingAlerts.flagged || bookingAlerts.dailyCount) console.log("[booking-alerts]", JSON.stringify(bookingAlerts)); // counts only
    return { ...r, bookingAlerts };
  }
  // Patient texts: bring in new texts from RingCentral and send after-hours replies (every minute, IAM-only).
  if (event && event.__job === "sms-sync" && !event.requestContext && !event.version) {
    const { syncTexts } = await import("../textsDb");
    const r = await syncTexts({ force: true }).catch((e: Error) => ({ error: e.message }));
    if ("received" in r && (r.received || r.autoReplies)) console.log("[sms-sync]", JSON.stringify({ received: r.received, autoReplies: r.autoReplies }));
    if ("error" in r) console.error("[sms-sync] failed:", r.error);
    return r;
  }
  // Recent roster imports by provider (IAM-only; counts only, no names).
  if (event && event.__job === "recent-import-report" && !event.requestContext && !event.version) {
    const { recentImportReport } = await import("../importReset");
    return recentImportReport(typeof event.sinceHours === "number" ? event.sinceHours : 48);
  }
  // Make an imported batch "new" (IAM-only): {providerId?, staffId?, from, to?, clearLastCalled?, dryRun?}; dry run unless dryRun:false.
  if (event && event.__job === "reset-imported-as-new" && !event.requestContext && !event.version) {
    const { resetImportedAsNew } = await import("../importReset");
    return resetImportedAsNew({ providerId: event.providerId ? Number(event.providerId) : undefined, staffId: event.staffId ? Number(event.staffId) : undefined, from: String(event.from), to: event.to ? String(event.to) : undefined, clearLastCalled: !!event.clearLastCalled, dryRun: event.dryRun !== false });
  }
  // APCM panel counts for a month (IAM-only; counts only, no names).
  if (event && event.__job === "apcm-month-stats" && !event.requestContext && !event.version) {
    const { getApcmOverview } = await import("../db");
    const month = typeof event.month === "string" && /^\d{4}-\d{2}$/.test(event.month) ? event.month : new Date().toISOString().slice(0, 7);
    const r = await getApcmOverview(month, { limit: 1 });
    return { month, ...r.stats };
  }
  // Active CCM / BHI / APCM patients per provider (IAM-only; counts only).
  if (event && event.__job === "provider-program-counts" && !event.requestContext && !event.version) {
    const { providerProgramCounts } = await import("../providerProgramCounts");
    return providerProgramCounts();
  }
  // Each care coordinator's list: active CCM on the roster + this month's CCM / BHI worklist (IAM-only; counts only).
  if (event && event.__job === "coordinator-list-counts" && !event.requestContext && !event.version) {
    const { coordinatorListCounts } = await import("../providerProgramCounts");
    const { currentMonth } = await import("../seed");
    return coordinatorListCounts(typeof event.month === "string" && /^\d{4}-\d{2}$/.test(event.month) ? event.month : currentMonth(), typeof event.provider === "string" ? event.provider : undefined);
  }
  // Active CCM patients by coordinator: visit / talked by phone / call attempted since a date (IAM-only; counts only).
  if (event && event.__job === "contact-counts" && !event.requestContext && !event.version) {
    const { contactCounts } = await import("../providerProgramCounts");
    return contactCounts({ since: typeof event.since === "string" && /^\d{4}-\d{2}-\d{2}$/.test(event.since) ? event.since : "2026-07-01", provider: typeof event.provider === "string" ? event.provider : undefined });
  }
  // Move one provider's active CCM patients to one coordinator (IAM-only; dry run unless apply).
  if (event && event.__job === "coordinator-transfer" && !event.requestContext && !event.version) {
    const { transferCoordinator } = await import("../coordinatorTransfer");
    const { currentMonth } = await import("../seed");
    return transferCoordinator({ provider: String(event.provider ?? ""), to: String(event.to ?? ""), month: typeof event.month === "string" && /^\d{4}-\d{2}$/.test(event.month) ? event.month : currentMonth(), apply: event.apply === true });
  }
  // Share a just-imported, still-unassigned batch between coordinators (IAM-only): {from, to?, names:[...], prefer?:{provider: coordinator}, apply?}; a dry run (counts) unless apply is true.
  if (event && event.__job === "split-import" && !event.requestContext && !event.version) {
    const { splitImport } = await import("../importSplit");
    const { currentMonth } = await import("../seed");
    const names = Array.isArray(event.names) ? event.names.map(String) : [];
    const prefer = event.prefer && typeof event.prefer === "object" ? Object.fromEntries(Object.entries(event.prefer as Record<string, unknown>).map(([k, v]) => [k, String(v)])) : undefined;
    return splitImport({ from: String(event.from ?? ""), to: typeof event.to === "string" ? event.to : undefined, names, prefer, month: typeof event.month === "string" && /^\d{4}-\d{2}$/.test(event.month) ? event.month : currentMonth(), apply: event.apply === true });
  }
  // Which days each provider worked: schedule (seen) vs Practice Fusion visits, per day (IAM-only; counts only).
  if (event && event.__job === "provider-days" && !event.requestContext && !event.version) {
    const { providerDays } = await import("../providerDays");
    const ok = (x: unknown) => typeof x === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x);
    if (!ok(event.from) || !ok(event.to)) return { problem: "from and to must be YYYY-MM-DD" };
    return providerDays({ from: event.from, to: event.to });
  }
  // One person's bell by notification kind: total / unread / last 7 days, and what they've switched off (IAM-only; counts only).
  if (event && event.__job === "notification-counts" && !event.requestContext && !event.version) {
    const { getDb } = await import("../db");
    const { users } = await import("../../drizzle/schema");
    const { like } = await import("drizzle-orm");
    const d = await getDb();
    const name = String(event.name ?? "").trim();
    if (!d || !name) return { problem: "name required" };
    const hits = await d.select({ id: users.id, name: users.name }).from(users).where(like(users.name, `%${name}%`));
    if (hits.length !== 1) return { problem: `${hits.length} people match "${name}"`, matches: hits.map((h) => h.name) };
    const { notificationCounts } = await import("../notificationsDb");
    return { person: hits[0]!.name, ...(await notificationCounts({ userId: hits[0]!.id })) };
  }
  // Patients booked from the Opportunity Finder since a date, and whether they showed up (IAM-only; counts only).
  if (event && event.__job === "opportunity-bookings" && !event.requestContext && !event.version) {
    const { opportunityBookings } = await import("../outreachDb");
    return opportunityBookings({ since: typeof event.since === "string" && /^\d{4}-\d{2}-\d{2}$/.test(event.since) ? event.since : "2026-09-01" });
  }
  // Were patients on the scheduling lists on a past date scheduled since, logged or not (IAM-only; counts only).
  if (event && event.__job === "opportunity-outcomes" && !event.requestContext && !event.version) {
    const { opportunityOutcomes } = await import("../opportunityOutcomes");
    return opportunityOutcomes({ asOf: typeof event.asOf === "string" && /^\d{4}-\d{2}-\d{2}$/.test(event.asOf) ? event.asOf : "2026-09-28" });
  }
  // Letterheads: providers' names as printed on letters + offices' full addresses (IAM-only; dry run unless apply; no patient data).
  if (event && event.__job === "letterhead-setup" && !event.requestContext && !event.version) {
    const { letterheadSetup } = await import("../letterheadSetup");
    return letterheadSetup(event.apply === true);
  }
  // Clinic locations for the clock-in check: list (names, addresses, what's set) or set {set:[{id,lat,lng}]} (IAM-only).
  if (event && event.__job === "clinic-places" && !event.requestContext && !event.version) {
    const wfdb = await import("../workforceDb");
    const list = Array.isArray(event.set) ? event.set as { id: number; lat: number; lng: number }[] : [];
    for (const x of list) {
      if (Number.isInteger(x.id) && Math.abs(x.lat) <= 90 && Math.abs(x.lng) <= 180) await wfdb.setClinicPlace(x.id, { lat: x.lat, lng: x.lng, radiusM: null });
    }
    const { getDb } = await import("../db");
    const { clinics } = await import("../../drizzle/schema");
    const d = await getDb();
    return d ? await d.select({ id: clinics.id, name: clinics.name, location: clinics.location, address: clinics.address, lat: clinics.lat, lng: clinics.lng, networks: clinics.clockNetworks }).from(clinics) : [];
  }
  // One person's punches for a day; with apply, set the day to one punch (IAM-only; dry run unless apply).
  if (event && event.__job === "set-day" && !event.requestContext && !event.version) {
    const { adminSetDay } = await import("../punchFixesDb");
    if (typeof event.name !== "string" || typeof event.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(event.date)) return { problem: "name and date (YYYY-MM-DD) required" };
    const time = (x: unknown) => (typeof x === "string" && /^\d{2}:\d{2}$/.test(x) ? x : undefined);
    return adminSetDay({ name: event.name, date: event.date, clockIn: time(event.clockIn), clockOut: time(event.clockOut), byAdmin: String(event.byAdmin ?? "Asim"), apply: event.apply === true });
  }
  // Time clock health per day: scheduled vs clocked in, who has no punch, how punches checked out (IAM-only).
  if (event && event.__job === "clock-health" && !event.requestContext && !event.version) {
    const { clockHealth } = await import("../punchFixesDb");
    const dates = Array.isArray(event.dates) ? (event.dates as unknown[]).filter((x): x is string => typeof x === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x)).slice(0, 7) : [];
    return clockHealth({ dates });
  }
  // RingCentral lines and who they're credited to; {link:{extensionId,user}} credits a line to a person (IAM-only).
  if (event && event.__job === "rc-lines" && !event.requestContext && !event.version) {
    const { rcLines } = await import("../metricsDb");
    const link = event.link && typeof event.link.extensionId === "string" ? { extensionId: event.link.extensionId, user: typeof event.link.user === "string" ? event.link.user : null } : undefined;
    return rcLines({ link });
  }
  // The whole calls ranking (names + counts) for today and this week, as the Top callers card sees it (IAM-only).
  if (event && event.__job === "call-ranking" && !event.requestContext && !event.version) {
    const { callRanking } = await import("../metricsDb");
    return { today: await callRanking("today"), week: await callRanking("week") };
  }
  // How RingCentral times calls (durations / results / leg shapes only; IAM-only).
  if (event && event.__job === "rc-probe-durations" && !event.requestContext && !event.version) {
    const { probeCallDurations } = await import("../ringcentralSync");
    return probeCallDurations({ hours: Math.min(24, Math.max(1, Number(event.hours) || 3)) });
  }
  // One person's calls on a day: RingCentral's log read fresh vs what MyPCP saved (IAM-only; times, results, seconds; no numbers).
  if (event && event.__job === "rc-compare-person" && !event.requestContext && !event.version) {
    const { compareCallsForPerson } = await import("../ringcentralSync");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(event.date)) || !String(event.name ?? "").trim()) return { problem: "name + date YYYY-MM-DD" };
    return compareCallsForPerson({ name: String(event.name).slice(0, 80), date: event.date });
  }
  // Calls + minutes on the phone per person for a range (IAM-only; names + numbers).
  if (event && event.__job === "talk-summary" && !event.requestContext && !event.version) {
    const { talkSummary } = await import("../metricsDb");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(event.from)) || !/^\d{4}-\d{2}-\d{2}$/.test(String(event.to))) return { problem: "from / to YYYY-MM-DD" };
    return talkSummary({ from: event.from, to: event.to });
  }
  // Re-read the RingCentral call log from a date (IAM-only).
  if (event && event.__job === "rc-rewind" && !event.requestContext && !event.version) {
    const { rewindCallSync } = await import("../ringcentralSync");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(event.from))) return { problem: "from YYYY-MM-DD" };
    return rewindCallSync(`${event.from}T05:00:00.000Z`);
  }
  if (event && event.__job === "ccm-dx-stats" && !event.requestContext && !event.version) {
    const { ccmDiagnosisStats } = await import("../diagnosisStats");
    return ccmDiagnosisStats();
  }
  // Which kinds of Practice Fusion documents the import received (IAM-only; counts only).
  if (event && event.__job === "pf-doc-stats" && !event.requestContext && !event.version) {
    const { pfDocStats } = await import("../pfDocStats");
    return pfDocStats({ deadline: Date.now() + 20_000 });
  }
  // Are Practice Fusion links consistent, and what is the import doing? (IAM-only; counts only)
  if (event && event.__job === "pf-link-consistency" && !event.requestContext && !event.version) {
    const { pfLinkConsistency } = await import("../rosterMatch");
    return pfLinkConsistency();
  }
  // Duplicate roster records (same name as an already-linked roster patient): counts only.
  if (event && event.__job === "duplicate-roster-report" && !event.requestContext && !event.version) {
    const { duplicateRosterReport } = await import("../rosterMatch");
    return duplicateRosterReport();
  }
  // Link CCM-roster patients to their Practice Fusion records (IAM-only; dry run unless apply; counts only).
  if (event && event.__job === "roster-pf-match" && !event.requestContext && !event.version) {
    const { matchRosterToPf } = await import("../rosterMatch");
    return matchRosterToPf({ apply: event.apply === true, name: typeof event.name === "string" ? event.name : null, deadline: Date.now() + 22_000 });
  }
  // Where recent "last visit" dates come from (IAM-only; counts and visit-type names only).
  if (event && event.__job === "seen-since-breakdown" && !event.requestContext && !event.version) {
    const { seenSinceBreakdown } = await import("../officeTestingDb");
    return seenSinceBreakdown();
  }
  // Testing tab check: how many qualify for ABI-Q / PFT / RMR and how long the list takes (IAM-only, counts only).
  if (event && event.__job === "office-testing-summary" && !event.requestContext && !event.version) {
    const { officeTestingSummary } = await import("../officeTestingDb");
    return officeTestingSummary();
  }
  // Who else gets the APCM tab, by name (IAM-only; the whole list; dry run unless apply).
  if (event && event.__job === "apcm-access" && !event.requestContext && !event.version) {
    const { apcmAccessJob } = await import("../apcmAccess");
    return apcmAccessJob({ names: Array.isArray(event.names) ? event.names.map(String) : [], apply: event.apply === true });
  }
  // Who has Master Billing (admins only), by name, the whole list (IAM-only; dry run unless apply).
  if (event && event.__job === "master-billing-access" && !event.requestContext && !event.version) {
    const { masterBillingAccessJob } = await import("../masterBillingAccess");
    return masterBillingAccessJob({ names: Array.isArray(event.names) ? event.names.map(String) : [], apply: event.apply === true });
  }
  // Ads: campaigns, leads and what became of them (IAM-only; counts and dollar totals, no patient details).
  if (event && event.__job === "ads-counts" && !event.requestContext && !event.version) {
    const { adsCounts } = await import("../adsDb");
    return adsCounts({ from: typeof event.from === "string" ? event.from : undefined, to: typeof event.to === "string" ? event.to : undefined });
  }
  // Documents: hide or erase named documents (IAM-only; dry run unless apply; ids, counts and file keys only).
  if (event && event.__job === "documents-remove" && !event.requestContext && !event.version) {
    const { documentsRemoveJob } = await import("../documentsRemoveJob");
    return documentsRemoveJob({ ids: Array.isArray(event.ids) ? event.ids : [], mode: String(event.mode ?? ""), asUser: String(event.asUser ?? ""), apply: event.apply === true });
  }
  // Master Billing: uploads, claims, matches and totals (IAM-only; counts and dollar totals, no patient details).
  if (event && event.__job === "master-billing-counts" && !event.requestContext && !event.version) {
    const { masterBillingCounts } = await import("../masterBillingDb");
    return masterBillingCounts();
  }
  // Copay / deductible estimates for the front desk: how much they cover (IAM-only; counts only, no patient details).
  if (event && event.__job === "visit-cost-counts" && !event.requestContext && !event.version) {
    const { visitCostCounts } = await import("../visitCostDb");
    return visitCostCounts();
  }
  // Who sees those estimates: admins only (the start) or everyone with the usual access (IAM-only). { everyone: true | false } changes it.
  // Insurance card photos and what the AI read off them (IAM-only; counts only, no patient details).
  if (event && event.__job === "card-read-counts" && !event.requestContext && !event.version) {
    const { cardReadCounts } = await import("../insuranceCardDb");
    return cardReadCounts();
  }
  if (event && event.__job === "visit-cost-audience" && !event.requestContext && !event.version) {
    const { visitCostAudienceJob } = await import("../visitCostDb");
    return visitCostAudienceJob({ everyone: typeof event.everyone === "boolean" ? event.everyone : undefined });
  }
  // ZocDoc in Master Billing: counts and dollar totals only, no patient details (IAM-only).
  // { from?, to? } = appointment dates (default this year); { rematch: true } first matches unmatched bookings again.
  if (event && event.__job === "zocdoc-counts" && !event.requestContext && !event.version) {
    const { zocdocCounts, rematchUnmatched } = await import("../zocdocDb");
    const e = event as { from?: string; to?: string; rematch?: boolean };
    const rematched = e.rematch ? await rematchUnmatched() : null;
    return { rematched, ...(await zocdocCounts({ from: e.from, to: e.to })) };
  }
  // ZocDoc: why "seen, no insurance payment found" patients have no payment (IAM-only, counts only). { from?, to? }
  if (event && event.__job === "zocdoc-seen-no-payment" && !event.requestContext && !event.version) {
    const { zocdocSeenNoPaymentCounts } = await import("../zocdocDb");
    const e = event as { from?: string; to?: string };
    return zocdocSeenNoPaymentCounts({ from: e.from, to: e.to });
  }
  // Master Billing: match saved claims to patients again after matching improves (IAM-only; counts only; dry run unless apply).
  if (event && event.__job === "master-billing-rematch" && !event.requestContext && !event.version) {
    const { rematchClaims } = await import("../masterBillingDb");
    return rematchClaims({ apply: event.apply === true, deadline: Date.now() + 24_000 });
  }
  // Who approves program suggestions, by name (IAM-only; dry run unless apply).
  if (event && event.__job === "program-approvers" && !event.requestContext && !event.version) {
    const { programApproversJob } = await import("../programsDb");
    return programApproversJob({ names: Array.isArray(event.names) ? event.names.map(String) : [], apply: event.apply === true });
  }
  // One-time clock history reset (IAM-only; dry run with the old punches unless apply). Snapshot RDS first.
  if (event && event.__job === "clock-reset" && !event.requestContext && !event.version) {
    const { resetClockHistory } = await import("../clockReset");
    return resetClockHistory({ before: String(event.before ?? ""), apply: event.apply === true });
  }
  // Who assigns CCM / BHI patients like an admin (Staff Assignment), by name (IAM-only; dry run unless apply).
  if (event && (event.__job === "ccm-assigners" || event.__job === "bhi-assigners") && !event.requestContext && !event.version) {
    const { assignersJob } = await import("../ccmAssigners");
    return assignersJob({ program: event.__job === "bhi-assigners" ? "bhi" : "ccm", names: Array.isArray(event.names) ? event.names.map(String) : [], apply: event.apply === true });
  }
  // Every 5 minutes (EventBridge): copy new and changed Square payments (the webhook is the fast path).
  if (event && event.__job === "square-sync" && !event.requestContext && !event.version) {
    const { runSquareSync } = await import("../squareDb");
    return runSquareSync({ deadline: Date.now() + 20_000 });
  }
  if (event && event.__job === "ringcentral-sync" && !event.requestContext && !event.version) {
    const { runRingCentralSync } = await import("../ringcentralSync");
    const started = Date.now();
    // Every minute (2026-10-16, so Top callers / My calls stay live): normally 1–2 call-log reads; capped at 5 a run
    // (RingCentral allows ~10 a minute); after an outage the backlog catches up over a few runs.
    const sync = await runRingCentralSync({ maxRequests: 5, maxMs: 20_000, manual: false });
    // Faxes sent from MyPCP: has RingCentral sent them yet?
    const { refreshFaxStatuses } = await import("../faxSendDb");
    const faxes = await refreshFaxStatuses({ deadline: started + 26_000 }).catch((e) => ({ error: String(e?.message ?? e).slice(0, 120) }));
    return { ...sync, faxes };
  }
  // A web request: answer it, then compress the reply and keep it under AWS's size limit (see replyShrink.ts).
  const startedAt = Date.now();
  const reply = await httpHandler(event, context);
  return finishReply(event, reply as LambdaReply, startedAt);
};
