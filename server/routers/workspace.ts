import { protectedProcedure, router } from "../_core/trpc";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { isValidDateStr, localDateStr } from "../../shared/workforce";
import {
  FLOW_COLUMNS,
  OPPORTUNITY_CATEGORY_LIST,
  TASK_CATEGORIES,
  TASK_PRIORITIES,
  TASK_STATUSES,
  WORKSPACE_CAPS,
  can,
  parseScheduleCsv,
  type ScheduleMapping,
  type WorkspaceCap,
} from "../../shared/workspace";
import * as ws from "../workspaceDb";
import * as phone from "../phoneDb";
import * as rcSync from "../ringcentralSync";
import * as gmail from "../gmailSync";
import * as testing from "../testingDb";
import * as metrics from "../metricsDb";
import * as fax from "../faxInbox";
import * as pf from "../pfFhir";
import * as pfSync from "../pfSync";
import * as chart from "../chartDb";
import * as bookings from "../bookingsDb";
import * as intake from "../intakeDb";
import * as availity from "../availityDb";
import * as docs from "../documentsDb";
import * as square from "../squareDb";
import * as inv from "../invoiceDb";
import { INVOICE_LANGS, LINE_KIND_LIST, MANUAL_PAY_METHODS, MAX_DIAGNOSES, MAX_LINES, MAX_QTY, MAX_TOTAL_CENTS, MAX_UNIT_CENTS, PAY_STATE_LIST, type LineKind, type PayState } from "../../shared/invoices";
import * as folders from "../folderDb";
import * as directory from "../directoryDb";
import * as programs from "../programsDb";
import { assignerPrograms } from "../ccmAssigners";
import * as officeTests from "../officeTestingDb";
import * as seenSince from "../seenSince";
import * as rosterMatch from "../rosterMatch";
import * as rosterMerge from "../rosterMerge";
import * as carePlans from "../carePlansDb";
import * as chat from "../chatDb";
import * as texts from "../textsDb";
import { TEXT_FILTERS, type TextFilter } from "../../shared/texts";
import * as outreach from "../outreachDb";
import * as faxOut from "../faxSendDb";
import * as daily from "../dailyReportDb";
import * as navMenu from "../navMenuDb";
import * as navCounts from "../navCounts";
import { INJECTION_KIND_LIST, type InjectionKind } from "../../shared/dailyReport";
import { LIST_SORTS, OUTREACH_STATUS_LIST } from "../../shared/outreach";

const listSort = { sort: z.enum(LIST_SORTS).default("suggested"), dir: z.enum(["asc", "desc"]).default("asc") };
import { libraryEntrySchema, planSchema, wellnessEntrySchema } from "../carePlanSchemas";
import * as wellness from "../wellnessDb";
import { LIBRARY_LANGS } from "../../shared/conditionLibrary/types";
import { OFFICE_TESTS } from "../../shared/officeTests";
import { SUGGEST_PROGRAMS } from "../../shared/programRules";
import { DIRECTORY_PROGRAMS, DIRECTORY_SORTS, DIRECTORY_STATUSES } from "../../shared/directory";
import { FOLDER_SECTION_LIST, PATIENT_FILE_TYPE_LIST, type FolderSection, type PatientFileType } from "../../shared/folder";
import { PAYMENT_CATEGORY_LIST, type PaymentCategory } from "../../shared/payments";
import { CONSENT_KINDS, INTAKE_LANGS } from "../../shared/intake";
import { APPROVAL_METHODS } from "../../shared/documents";
import { FAX_DOC_TYPE_KEYS } from "../../shared/fax";
import { TEST_KEYS, type TestKey } from "../../shared/testing";
import { CALL_OUTCOME_LIST } from "../../shared/phone";

// Every Workspace procedure resolves an actor first: who is calling and which
// clinics they may see. Medical assistants are limited to the clinics they work
// in (home clinic, today's shifts, or all if they float); everyone else sees all.
type Ctx = { user: { id: number; name: string | null; role: string }; req?: { headers?: Record<string, unknown>; ip?: string } };

async function actorFor(ctx: Ctx, cap: WorkspaceCap): Promise<ws.WorkspaceActor> {
  if (!can(ctx.user.role, cap)) throw new TRPCError({ code: "FORBIDDEN", message: "You do not have access to this resource." });
  const clinicIds = ctx.user.role === "medical_assistant" ? await ws.getMaClinicIds(ctx.user.id)
    : ctx.user.role === "office_manager" ? await ws.officeClinicIds(ctx.user.id)
    : null;
  const fwd = ctx.req?.headers?.["x-forwarded-for"];
  return {
    id: ctx.user.id,
    name: ctx.user.name,
    role: ctx.user.role,
    clinicIds,
    ip: (typeof fwd === "string" ? fwd.split(",")[0] : null) || ctx.req?.ip || null,
  };
}

/** Program approvals: only the people named as program approvers (office managers: their office). */
async function programActor(ctx: Ctx): Promise<ws.WorkspaceActor> {
  if (!(await programs.isProgramApprover(ctx.user.id))) throw new TRPCError({ code: "FORBIDDEN", message: "Only the program approvers can see this." });
  return actorFor(ctx, "flowView");
}

/** Patient folders: anyone who can open a chart or the patient flow; each sub-folder checks its own rule. */
async function folderActor(ctx: Ctx): Promise<ws.WorkspaceActor> {
  return actorFor(ctx, can(ctx.user.role, "chartBasic") ? "chartBasic" : "flowView");
}

/** For My Work: also the provider-team queues this person is on (their tasks show in My Tasks). */
async function taskActor(ctx: Ctx): Promise<ws.WorkspaceActor> {
  const actor = await actorFor(ctx, "tasks");
  return { ...actor, teamQueues: await ws.myTeamQueues(ctx.user.id) };
}

/** Map data-layer errors to tRPC errors with user-safe messages. */
/** Opportunity Finder (every tab): care coordinators / front desk see their clinic's patients, providers their own. */
/** Who can pick providers in the Opportunity Finder (2026-10-13, the practice's choice: admins and Fatima, the office manager). */
const PROVIDER_FILTER_ROLES = ["admin", "office_manager"];
/** Picked providers for the Opportunity Finder (none = all the person can see). */
const providerFilter = z.array(z.number().int().positive()).max(30).nullish();

async function oppActor(ctx: Ctx, cap: WorkspaceCap, pickedProviders?: number[] | null): Promise<ws.WorkspaceActor> {
  const actor = await actorFor(ctx, cap);
  const scope = await ws.opportunityScope({ id: ctx.user.id, name: ctx.user.name, role: ctx.user.role });
  let providerIds = scope.providerIds;
  // Narrow to the picked providers (never wider than what the person may see).
  if (pickedProviders?.length && PROVIDER_FILTER_ROLES.includes(ctx.user.role)) providerIds = providerIds ? providerIds.filter((id) => pickedProviders.includes(id)) : pickedProviders;
  return { ...actor, clinicIds: scope.clinicIds ?? actor.clinicIds, providerIds };
}

/** Who / where, for a document's audit trail and signature certificate. */
function docMeta(ctx: Ctx): docs.ClientMeta {
  const fwd = ctx.req?.headers?.["x-forwarded-for"];
  const ua = ctx.req?.headers?.["user-agent"];
  return { ip: (typeof fwd === "string" ? fwd.split(",")[0]!.trim() : null) || ctx.req?.ip || null, userAgent: typeof ua === "string" ? ua : null };
}

/** The page the request came from (for building patient links on the same site); checked against an allowlist later. */
function reqOrigin(ctx: Ctx): string | null {
  const o = ctx.req?.headers?.origin;
  return typeof o === "string" ? o : null;
}

async function run<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ws.WorkspaceError) throw new TRPCError({ code: e.code, message: e.message });
    throw e;
  }
}

const dateStr = z.string().refine(isValidDateStr, "Expected a YYYY-MM-DD date");
const clinicId = z.number().int().positive().nullish();
const flowStatus = z.enum([...FLOW_COLUMNS, "no_show", "cancelled"] as [string, ...string[]]);
const mappingSchema = z.record(z.string(), z.number().int().min(-1).max(200)).optional();
const csvText = z.string().min(1).max(5_000_000);
const subjectKeyRe = /^(p:\d+|s:.{1,110})$/;
/** Payments can belong to anyone MyPCP knows: roster (p:), schedule (s:) or Practice Fusion-only (f:) patients. */
const paymentSubjectRe = /^(p:\d+|s:.{1,110}|f:.{1,120})$/;
/** Any patient: roster (p:), schedule (s:) or Practice Fusion-only (f:). */
const patientKey = z.string().regex(paymentSubjectRe);
const invoiceBusiness = z.enum(["mypcp", "dexafit"]);
const invoiceId = z.number().int().positive();
/** An in-office test's numbers (checked against that test's fields in shared/officeTests.ts). */
const officeTestResults = z.record(z.string().max(20), z.union([z.number(), z.string().max(40)]));
const newPaymentRequest = z.object({
  amountCents: z.number().int().min(50).max(5_000_000),
  category: z.enum(PAYMENT_CATEGORY_LIST as [PaymentCategory, ...PaymentCategory[]]),
  purpose: z.string().trim().max(255).nullish(),
  subjectKey: z.string().regex(paymentSubjectRe).nullish(),
  clinicId,
});

function adminOnly(ctx: Ctx, what: string) {
  if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: `Only an admin can ${what}.` });
}

export const workspaceRouter = router({
  /** What this person can do in the Workspace, and which clinics they can pick. */
  context: protectedProcedure.query(async ({ ctx }) => {
    const role = ctx.user.role;
    const caps = Object.fromEntries(Object.keys(WORKSPACE_CAPS).map((k) => [k, can(role, k as WorkspaceCap)])) as Record<WorkspaceCap, boolean>;
    const programApprover = await programs.isProgramApprover(ctx.user.id);
    const assigns = ctx.user.role !== "admin" ? await assignerPrograms(ctx.user.id) : [];
    const ccmAssigner = assigns.includes("ccm");
    const bhiAssigner = assigns.includes("bhi");
    // Named APCM people (server/apcmAccess.ts) get the APCM tab whatever their role.
    const apcmAccess = !["admin", "staff"].includes(role) && await (await import("../apcmAccess")).hasNamedApcmAccess(ctx.user.id);
    // Master Billing: only the admins named for it (server/masterBillingAccess.ts).
    const masterBilling = role === "admin" && await (await import("../masterBillingAccess")).hasMasterBilling(ctx.user);
    // Copays & deductibles tab: admins first, then everyone with insurance access once it is switched on (server/visitCostDb.ts).
    const visitCost = caps.eligibility && await (await import("../visitCostDb")).visitCostAllowed(role);
    if (!caps.tasks && !caps.playbooksView) return { caps, clinics: [], limitedToClinics: false, noClinicAccess: false, programApprover, ccmAssigner, bhiAssigner, apcmAccess, masterBilling, visitCost };
    const actor = await actorFor(ctx, caps.tasks ? "tasks" : "playbooksView");
    const clinics = await ws.listClinics(actor);
    return { caps, clinics, limitedToClinics: actor.clinicIds !== null, noClinicAccess: actor.clinicIds !== null && actor.clinicIds.length === 0, programApprover, ccmAssigner, bhiAssigner, apcmAccess, masterBilling, visitCost };
  }),

  /** The side menu: this person's starred pages and folded sections, and how much is waiting on each page. */
  nav: router({
    prefs: protectedProcedure.query(({ ctx }) => navMenu.getNavPrefs(ctx.user.id)),
    savePrefs: protectedProcedure
      .input(z.object({ shortcuts: z.array(z.string().max(80)).max(40), folded: z.array(z.string().max(80)).max(40) }))
      .mutation(({ ctx, input }) => navMenu.setNavPrefs(ctx.user.id, input)),
    /** Path → how many things are waiting there for this person (numbers only; pages with nothing are left out). */
    counts: protectedProcedure.query(async ({ ctx }): Promise<Record<string, number>> => {
      if (!can(ctx.user.role, "tasks")) return {};
      return navCounts.navCounts(await taskActor(ctx));
    }),
  }),

  home: protectedProcedure.input(z.object({ clinicId })).query(async ({ ctx, input }) => {
    const actor = await taskActor(ctx);
    return run(() =>
      ws.homeDashboard(actor, {
        clinicId: input.clinicId,
        // CCM/BHI numbers and opportunity lists are PHI-adjacent; keep them off the MA home.
        includeCare: can(ctx.user.role, "patientFull") || ctx.user.role === "billing",
        includeOpportunities: can(ctx.user.role, "opportunitiesView"),
      }),
    );
  }),

  tasks: router({
    list: protectedProcedure
      .input(
        z.object({
          view: z.enum(["mine", "team", "due_today", "overdue", "high", "completed", "all"]),
          clinicId,
          status: z.enum(TASK_STATUSES as [string, ...string[]]).optional(),
          priority: z.enum(TASK_PRIORITIES as [string, ...string[]]).optional(),
          category: z.enum(TASK_CATEGORIES as [string, ...string[]]).optional(),
          due: z.enum(["overdue", "today", "week", "none"]).optional(),
          q: z.string().max(100).optional(),
          patientId: z.number().int().positive().optional(),
        }),
      )
      .query(async ({ ctx, input }) => {
        const actor = await taskActor(ctx);
        return run(() => ws.listTasks(actor, input as ws.TaskFilters));
      }),
    counts: protectedProcedure.input(z.object({ clinicId })).query(async ({ ctx, input }) => {
      const actor = await taskActor(ctx);
      return run(() => ws.taskCounts(actor, input.clinicId));
    }),
    detail: protectedProcedure.input(z.number().int().positive()).query(async ({ ctx, input }) => {
      const actor = await taskActor(ctx);
      const t = await run(() => ws.taskDetail(actor, input));
      // MAs see the patient's name only; phone/DOB stay behind the full-record roles.
      if (!can(ctx.user.role, "patientFull")) return { ...t, patientDob: null, patientPhone: ctx.user.role === "medical_assistant" ? t.patientPhone : null };
      return t;
    }),
    assignees: protectedProcedure.query(async ({ ctx }) => {
      const actor = await actorFor(ctx, "assignTasks");
      return run(() => ws.assignableUsers(actor));
    }),
    create: protectedProcedure
      .input(
        z.object({
          title: z.string().trim().min(1).max(255),
          description: z.string().max(5000).nullish(),
          patientId: z.number().int().positive().nullish(),
          /** Anyone not on the CCM roster (Patient 360 for schedule / Practice Fusion-only patients). */
          subjectKey: patientKey.nullish(),
          clinicId,
          assignedUserId: z.number().int().positive().nullish(),
          assignedRole: z.enum(["admin", "staff", "provider", "billing", "front_desk", "medical_assistant"]).nullish(),
          priority: z.enum(TASK_PRIORITIES as [string, ...string[]]),
          category: z.enum(TASK_CATEGORIES as [string, ...string[]]),
          dueDate: dateStr.nullish(),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "tasks");
        const assigningOthers = (input.assignedUserId && input.assignedUserId !== ctx.user.id) || !!input.assignedRole;
        if (assigningOthers && !can(ctx.user.role, "assignTasks")) throw new TRPCError({ code: "FORBIDDEN", message: "You can only create tasks for yourself." });
        let task = input as ws.CreateTaskInput;
        if (!input.patientId && input.subjectKey) {
          if (/^p:d+$/.test(input.subjectKey)) task = { ...task, patientId: Number(input.subjectKey.slice(2)), subjectKey: null };
          else {
            const who = await directory.subjectForTask(input.subjectKey);
            if (!who) throw new TRPCError({ code: "NOT_FOUND", message: "Patient not found." });
            task = { ...task, subjectName: who.name, clinicId: input.clinicId ?? who.clinicId };
          }
        }
        return run(() => ws.createTask(actor, task));
      }),
    update: protectedProcedure
      .input(
        z.object({
          id: z.number().int().positive(),
          status: z.enum(TASK_STATUSES as [string, ...string[]]).optional(),
          priority: z.enum(TASK_PRIORITIES as [string, ...string[]]).optional(),
          assignedUserId: z.number().int().positive().nullish(),
          assignedRole: z.string().max(40).nullish(),
          dueDate: dateStr.nullish(),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        const actor = await taskActor(ctx);
        // Anyone may take a task themselves (e.g. an MA picking one up from their provider's team queue).
        const takingIt = input.assignedUserId === ctx.user.id && input.assignedRole === undefined;
        if ((input.assignedUserId !== undefined || input.assignedRole !== undefined) && !takingIt && !can(ctx.user.role, "assignTasks")) {
          throw new TRPCError({ code: "FORBIDDEN", message: "You can't reassign tasks." });
        }
        const { id, ...rest } = input;
        return run(() => ws.updateTask(actor, id, rest as Parameters<typeof ws.updateTask>[2]));
      }),
    comment: protectedProcedure
      .input(z.object({ id: z.number().int().positive(), body: z.string().trim().min(1).max(5000) }))
      .mutation(async ({ ctx, input }) => {
        const actor = await taskActor(ctx);
        await run(() => ws.commentTask(actor, input.id, input.body));
        return { success: true };
      }),
  }),

  // Patient folders: everything about one patient (any patient), sub-folder by sub-folder.
  folder: router({
    summary: protectedProcedure.input(z.object({ key: patientKey })).query(async ({ ctx, input }) => {
      const actor = await folderActor(ctx);
      return run(() => folders.folderSummary(actor, input.key));
    }),
    items: protectedProcedure.input(z.object({ key: patientKey, section: z.enum(["everything", ...FOLDER_SECTION_LIST] as [string, ...string[]]) })).query(async ({ ctx, input }) => {
      const actor = await folderActor(ctx);
      return run(() => folders.folderItems(actor, input.key, input.section as FolderSection | "everything"));
    }),
    search: protectedProcedure.input(z.object({ key: patientKey, q: z.string().trim().min(2).max(100) })).query(async ({ ctx, input }) => {
      const actor = await folderActor(ctx);
      return run(() => folders.folderSearch(actor, input.key, input.q));
    }),
    startUpload: protectedProcedure
      .input(z.object({
        subjectKey: patientKey, fileName: z.string().trim().min(1).max(255), mimeType: z.string().max(80), size: z.number().int().positive(),
        fileType: z.enum(PATIENT_FILE_TYPE_LIST as [PatientFileType, ...PatientFileType[]]), title: z.string().trim().max(255), note: z.string().max(500).nullish(),
      }))
      .mutation(async ({ ctx, input }) => {
        const actor = await folderActor(ctx);
        return run(() => folders.startFileUpload(actor, input));
      }),
    uploadLocal: protectedProcedure.input(z.object({ id: z.number().int().positive(), base64: z.string().max(36_000_000) })).mutation(async ({ ctx, input }) => {
      const actor = await folderActor(ctx);
      return run(() => folders.uploadFileLocal(actor, input.id, input.base64));
    }),
    finishUpload: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await folderActor(ctx);
      return run(() => folders.finishFileUpload(actor, input.id));
    }),
    openFile: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await folderActor(ctx);
      return run(() => folders.openFile(actor, input.id));
    }),
    removeFile: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await folderActor(ctx);
      return run(() => folders.removeFile(actor, input.id));
    }),
    openFax: protectedProcedure.input(z.object({ key: patientKey, id: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await folderActor(ctx);
      return run(() => folders.openFolderFax(actor, input.key, input.id));
    }),
    openDocument: protectedProcedure.input(z.object({ key: patientKey, id: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await folderActor(ctx);
      return run(() => folders.openFolderDocument(actor, input.key, input.id));
    }),
    export: protectedProcedure.input(z.object({ key: patientKey })).mutation(async ({ ctx, input }) => {
      const actor = await folderActor(ctx);
      return run(() => folders.exportFolder(actor, input.key));
    }),
  }),

  // Provider teams: a provider + the people who work with them. Their patients' emails go to the team.
  teams: router({
    /** Team queues a task can be sent to (for reassigning). */
    queues: protectedProcedure.query(async ({ ctx }) => {
      await actorFor(ctx, "assignTasks");
      const t = await ws.listProviderTeams();
      return t.providers.filter((p) => p.members.length).map((p) => ({ key: ws.teamQueueKey(p.id), label: `${p.name}'s team` }));
    }),
    list: protectedProcedure.query(async ({ ctx }) => {
      await actorFor(ctx, "tasks");
      adminOnly(ctx, "set up provider teams");
      return ws.listProviderTeams();
    }),
    set: protectedProcedure.input(z.object({ providerId: z.number().int().positive(), userIds: z.array(z.number().int().positive()).max(30) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "tasks");
      adminOnly(ctx, "set up provider teams");
      return run(() => ws.setProviderTeam(actor, input));
    }),
  }),

  flow: router({
    board: protectedProcedure.input(z.object({ clinicId, date: dateStr.optional() })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "flowView");
      return run(() => ws.flowBoard(actor, input));
    }),
    move: protectedProcedure
      .input(z.object({ appointmentId: z.number().int().positive(), to: flowStatus, confirmed: z.boolean().default(false), room: z.string().max(40).nullish() }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "flowUpdate");
        return run(() => ws.moveAppointment(actor, input as Parameters<typeof ws.moveAppointment>[1]));
      }),
    setRoom: protectedProcedure
      .input(z.object({ appointmentId: z.number().int().positive(), room: z.string().trim().max(40).nullable() }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "flowUpdate");
        await run(() => ws.setRoom(actor, input.appointmentId, input.room || null));
        return { success: true };
      }),
  }),

  schedule: router({
    /** Parse + match without saving, so the user can check the columns first. */
    preview: protectedProcedure
      .input(z.object({ csv: csvText, mapping: mappingSchema, defaultClinicId: clinicId }))
      .mutation(async ({ ctx, input }) => {
        await actorFor(ctx, "scheduleImport");
        const parsed = parseScheduleCsv(input.csv, input.mapping as ScheduleMapping | undefined);
        const resolved = await ws.resolveScheduleRows(parsed.rows, input.defaultClinicId ?? null);
        const dates = Array.from(new Set(resolved.map((r) => r.date))).sort();
        return {
          headers: parsed.headers,
          mapping: parsed.mapping,
          errors: parsed.errors.slice(0, 50),
          errorCount: parsed.errors.length,
          rowCount: resolved.length,
          linked: resolved.filter((r) => r.patientId).length,
          providersMatched: resolved.filter((r) => r.providerId).length,
          missingClinic: resolved.filter((r) => !r.clinicId).length,
          dates,
          sample: resolved.slice(0, 25).map((r) => ({
            rowNumber: r.rowNumber, date: r.date, time: r.time, patientName: r.patientName, dob: r.dob, provider: r.provider,
            visitType: r.visitType, status: r.status, clinicId: r.clinicId, linked: !!r.patientId, providerMatched: !!r.providerId,
          })),
        };
      }),
    commit: protectedProcedure
      .input(z.object({ csv: csvText, mapping: mappingSchema, defaultClinicId: clinicId, cancelMissing: z.boolean().default(false), fileName: z.string().max(255).nullish() }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "scheduleImport");
        const parsed = parseScheduleCsv(input.csv, input.mapping as ScheduleMapping | undefined);
        if (!parsed.rows.length) throw new TRPCError({ code: "BAD_REQUEST", message: "No appointments found in this file." });
        return run(() =>
          ws.commitSchedule(actor, { fileName: input.fileName ?? null, rows: parsed.rows, defaultClinicId: input.defaultClinicId ?? null, cancelMissing: input.cancelMissing }),
        );
      }),
    imports: protectedProcedure.query(async ({ ctx }) => {
      await actorFor(ctx, "scheduleImport");
      return ws.recentImports();
    }),
    /** The nightly "seen visits from Practice Fusion" fill-in: when it last ran and what it did (counts only). */
    chartFill: protectedProcedure.query(async ({ ctx }) => {
      await actorFor(ctx, "scheduleImport");
      const { getVisitFillState } = await import("../pfVisitFill");
      const s = await getVisitFillState();
      return { lastRunAt: s.lastRunAt, markedSeen: s.result?.markedSeen ?? 0, added: s.result?.added ?? 0, failed: !!s.error };
    }),
  }),

  openings: protectedProcedure.input(z.object({ clinicId, days: z.number().int().min(0).max(14).default(3), providerIds: providerFilter })).query(async ({ ctx, input }) => {
    const actor = await oppActor(ctx, "opportunitiesView", input.providerIds);
    return run(() => ws.openings(actor, input));
  }),

  // RingCentral phone built into the app + the call log.
  phone: router({
    config: protectedProcedure.query(async ({ ctx }) => {
      await actorFor(ctx, "tasks");
      return phone.getRingCentralSettings();
    }),
    saveConfig: protectedProcedure
      .input(z.object({ enabled: z.boolean(), clientId: z.string().trim().max(120).regex(/^[A-Za-z0-9_-]*$/, "That doesn't look like a RingCentral client ID."), allowTexting: z.boolean() }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "tasks");
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can change the RingCentral connection." });
        return phone.saveRingCentralSettings(actor, input);
      }),
    log: protectedProcedure
      .input(z.object({
        sessionId: z.string().max(120).nullable(),
        direction: z.enum(["outbound", "inbound"]),
        phoneNumber: z.string().min(10).max(20),
        startedAt: z.date(),
        durationSec: z.number().int().min(0).max(86_400),
        result: z.string().max(60).nullable(),
        context: z.object({
          patientId: z.number().int().positive().nullish(),
          subjectKey: z.string().regex(/^(p:\d+|s:.{1,110})$/).nullish(),
          name: z.string().max(255).nullish(),
          source: z.string().max(40).nullish(),
        }).nullish(),
      }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "tasks");
        return run(() => phone.logCall(actor, input));
      }),
    outcome: protectedProcedure
      .input(z.object({ callId: z.number().int().positive(), outcome: z.enum(CALL_OUTCOME_LIST as [string, ...string[]]), note: z.string().max(1000).nullish(), callBackOn: dateStr.nullish() }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "tasks");
        return run(() => phone.setCallOutcome(actor, input as Parameters<typeof phone.setCallOutcome>[1]));
      }),
    forPatient: protectedProcedure.input(z.number().int().positive()).query(async ({ ctx, input }) => {
      await actorFor(ctx, "patientFull");
      return phone.callsForPatient(input);
    }),
    // Call-log sync (calls made outside MyPCP). Admin only; secrets are write-only.
    syncStatus: protectedProcedure.query(async ({ ctx }) => {
      await actorFor(ctx, "tasks");
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can see the RingCentral call-log sync." });
      return rcSync.getSyncStatus();
    }),
    saveSync: protectedProcedure
      .input(z.object({
        enabled: z.boolean(),
        clientId: z.string().trim().max(120).regex(/^[A-Za-z0-9_-]*$/, "That doesn't look like a RingCentral client ID.").nullish(),
        clientSecret: z.string().trim().max(200).nullish(),
        jwt: z.string().trim().max(4000).nullish(),
      }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "tasks");
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can change the RingCentral call-log sync." });
        return rcSync.saveSyncConfig(actor, input);
      }),
    syncNow: protectedProcedure.mutation(async ({ ctx }) => {
      await actorFor(ctx, "tasks");
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can run the RingCentral call-log sync." });
      // Kept under API Gateway's 30s limit; the schedule does the heavy lifting.
      return rcSync.runRingCentralSync({ maxRequests: 4, maxMs: 18_000, manual: true });
    }),
  }),

  // Practice mailbox (Gmail, read-only) → patient-email tasks.
  email: router({
    status: protectedProcedure.query(async ({ ctx }) => {
      await actorFor(ctx, "emailTriage");
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can manage the practice mailbox connection." });
      return { ...(await gmail.getGmailStatus()), contacts: await gmail.contactCounts() };
    }),
    saveApp: protectedProcedure
      .input(z.object({ clientId: z.string().trim().min(10).max(200).regex(/^[A-Za-z0-9._-]+$/, "That doesn't look like a Google Client ID."), clientSecret: z.string().trim().max(200).nullish() }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "emailTriage");
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can change the practice mailbox connection." });
        return run(() => gmail.saveGmailApp(actor, input));
      }),
    connectUrl: protectedProcedure.input(z.object({ origin: z.string().url() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "emailTriage");
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can connect the practice mailbox." });
      return run(() => gmail.gmailConnectUrl(actor, input.origin));
    }),
    setEnabled: protectedProcedure.input(z.boolean()).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "emailTriage");
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can change the practice mailbox connection." });
      return run(() => gmail.setGmailEnabled(actor, input));
    }),
    disconnect: protectedProcedure.mutation(async ({ ctx }) => {
      const actor = await actorFor(ctx, "emailTriage");
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can disconnect the practice mailbox." });
      return run(() => gmail.disconnectGmail(actor));
    }),
    syncNow: protectedProcedure.mutation(async ({ ctx }) => {
      await actorFor(ctx, "emailTriage");
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can run the mailbox check." });
      return gmail.runGmailSync({ maxMs: 18_000, manual: true });
    }),
    backfill: protectedProcedure.input(z.object({ days: z.number().int().min(1).max(90).default(30) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "emailTriage");
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can load earlier emails." });
      return run(() => gmail.startGmailBackfill(actor, input.days));
    }),
    importContacts: protectedProcedure.input(z.object({ csv: csvText })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "emailTriage");
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can import patient email addresses." });
      return run(() => gmail.importPatientEmails(actor, input.csv));
    }),
    list: protectedProcedure.input(z.object({ filter: z.enum(["needs_patient", "all"]).default("needs_patient") })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "emailTriage");
      return gmail.listEmails(input.filter, actor.clinicIds);
    }),
    search: protectedProcedure.input(z.object({ q: z.string().trim().min(2).max(100) })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "emailTriage");
      return gmail.searchSubjects(input.q, 20, actor.clinicIds);
    }),
    link: protectedProcedure
      .input(z.object({ emailId: z.number().int().positive(), subjectKey: z.string().regex(/^(p:\d+|s:.{1,110})$/) }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "emailTriage");
        return run(() => gmail.linkEmail(actor, input));
      }),
    ignore: protectedProcedure.input(z.number().int().positive()).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "emailTriage");
      return run(() => gmail.ignoreEmailSender(actor, input));
    }),
  }),

  // Practice Fusion (read-only FHIR bulk export) connection.
  pf: router({
    status: protectedProcedure.input(z.object({ origin: z.string().url() })).query(async ({ ctx, input }) => {
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can manage the Practice Fusion connection." });
      return pf.pfStatus(new URL(input.origin).origin);
    }),
    save: protectedProcedure.input(z.object({ baseUrl: z.string().max(300), clientId: z.string().max(200) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "tasks");
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can change the Practice Fusion connection." });
      return run(() => pf.savePfConfig(actor, input));
    }),
    sync: protectedProcedure.query(async ({ ctx }) => {
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can see the sync." });
      const { lockUntil, statusUrl, files, ...s } = await pfSync.getSyncState();
      return { ...s, files: files.map((f) => ({ type: f.type, status: f.status, size: f.size, offset: f.offset, lines: f.lines })) };
    }),
    test: protectedProcedure.mutation(async ({ ctx }) => {
      const actor = await actorFor(ctx, "tasks");
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can test the connection." });
      return run(() => pfSync.testConnection(actor));
    }),
    setEnabled: protectedProcedure.input(z.boolean()).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "tasks");
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can change the sync." });
      return run(() => pfSync.setSyncEnabled(actor, input));
    }),
    importNow: protectedProcedure.input(z.enum(["full", "delta"])).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "tasks");
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can start an import." });
      return run(() => pfSync.requestImport(actor, input));
    }),
  }),

  // Square payments: see payments, link them to patients, send payment links, charge on the Terminal.
  payments: router({
    status: protectedProcedure.query(async ({ ctx }) => {
      const actor = await actorFor(ctx, "payments");
      return square.squareStatus(actor);
    }),
    saveConfig: protectedProcedure
      .input(z.object({
        env: z.enum(["sandbox", "production"]),
        token: z.string().trim().max(400).nullish(),
        webhookKey: z.string().trim().max(200).nullish(),
        webhookUrl: z.string().trim().max(300).nullish(),
        historyFrom: z.string().max(10).nullish(),
      }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "payments");
        adminOnly(ctx, "change the Square connection");
        return run(() => square.saveSquareConfig(actor, input));
      }),
    locations: protectedProcedure.query(async ({ ctx }) => {
      await actorFor(ctx, "payments");
      adminOnly(ctx, "see the Square locations");
      return run(() => square.squareLocations());
    }),
    setLocation: protectedProcedure.input(z.object({ locationId: z.string().min(1).max(64) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "payments");
      adminOnly(ctx, "change the Square location");
      return run(() => square.setSquareLocation(actor, input.locationId));
    }),
    syncNow: protectedProcedure.mutation(async ({ ctx }) => {
      await actorFor(ctx, "payments");
      return run(() => square.runSquareSync({ deadline: Date.now() + 18_000, manual: true }));
    }),
    pairTerminal: protectedProcedure.input(z.object({ name: z.string().trim().min(1).max(60), clinicId })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "payments");
      adminOnly(ctx, "pair a Square Terminal");
      return run(() => square.pairTerminal(actor, { name: input.name, clinicId: input.clinicId ?? null }));
    }),
    checkPairing: protectedProcedure.mutation(async ({ ctx }) => {
      const actor = await actorFor(ctx, "payments");
      adminOnly(ctx, "pair a Square Terminal");
      return run(() => square.checkPairing(actor));
    }),
    cancelPairing: protectedProcedure.mutation(async ({ ctx }) => {
      const actor = await actorFor(ctx, "payments");
      adminOnly(ctx, "pair a Square Terminal");
      return run(() => square.cancelPairing(actor));
    }),
    setDevice: protectedProcedure.input(z.object({ deviceId: z.string().min(1).max(64), clinicId, name: z.string().trim().max(60).nullish() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "payments");
      adminOnly(ctx, "change Square devices");
      return run(() => square.setDeviceClinic(actor, { deviceId: input.deviceId, clinicId: input.clinicId ?? null, name: input.name }));
    }),
    removeTerminal: protectedProcedure.input(z.object({ deviceId: z.string().min(1).max(64) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "payments");
      adminOnly(ctx, "change Square devices");
      return run(() => square.removeTerminal(actor, input.deviceId));
    }),
    list: protectedProcedure
      .input(z.object({
        from: dateStr, to: dateStr,
        clinicId: z.number().int().min(0).nullish(),
        business: z.enum(["clinic", "dexafit", "all"]).nullish(),
        category: z.enum(["copay", "weight_loss", "self_pay", "dexafit", "none"] as const satisfies readonly (PaymentCategory | "none")[]).nullish(),
        view: z.enum(["all", "needs_patient"]).nullish(),
        q: z.string().max(100).nullish(),
      }))
      .query(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "payments");
        return run(() => square.listPayments(actor, { ...input, business: input.business ?? undefined, category: (input.category ?? null) as PaymentCategory | "none" | null, view: input.view ?? "all" }));
      }),
    detail: protectedProcedure.input(z.object({ id: z.string().min(1).max(64) })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "payments");
      return run(() => square.paymentDetail(actor, input.id));
    }),
    link: protectedProcedure
      .input(z.object({ id: z.string().min(1).max(64), subjectKey: z.string().regex(paymentSubjectRe).nullable(), alsoCustomer: z.boolean().default(true) }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "payments");
        return run(() => square.linkPayment(actor, input));
      }),
    update: protectedProcedure
      .input(z.object({ id: z.string().min(1).max(64), category: z.enum(PAYMENT_CATEGORY_LIST as [PaymentCategory, ...PaymentCategory[]]).nullish(), clinicId: z.number().int().positive().nullish(), memo: z.string().max(500).nullish() }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "payments");
        const patch: Parameters<typeof square.updatePayment>[1] = { id: input.id };
        if (input.category !== undefined) patch.category = input.category;
        if (input.clinicId !== undefined) patch.clinicId = input.clinicId;
        if (input.memo !== undefined) patch.memo = input.memo;
        return run(() => square.updatePayment(actor, patch));
      }),
    searchPatients: protectedProcedure.input(z.object({ q: z.string().trim().min(2).max(100) })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "payments");
      return square.paymentPatientSearch(actor, input.q);
    }),
    contact: protectedProcedure.input(z.object({ subjectKey: z.string().regex(paymentSubjectRe) })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "payments");
      return run(() => square.requestContact(actor, input.subjectKey));
    }),
    createLink: protectedProcedure.input(newPaymentRequest).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "payments");
      return run(() => square.createPaymentLink(actor, input));
    }),
    linkText: protectedProcedure.input(z.object({ id: z.number().int().positive(), phone: z.string().max(30).nullish() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "payments");
      return run(() => square.linkText(actor, input));
    }),
    emailLink: protectedProcedure.input(z.object({ id: z.number().int().positive(), to: z.string().trim().email().max(320) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "payments");
      return run(() => square.emailLink(actor, input));
    }),
    linkCopied: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "payments");
      return run(() => square.markLinkCopied(actor, input.id));
    }),
    chargeTerminal: protectedProcedure.input(newPaymentRequest.extend({ deviceId: z.string().min(1).max(64) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "payments");
      return run(() => square.chargeTerminal(actor, input));
    }),
    request: protectedProcedure.input(z.object({ id: z.number().int().positive(), refresh: z.boolean().default(false) })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "payments");
      return run(() => square.requestStatus(actor, input.id, { refresh: input.refresh }));
    }),
    cancelRequest: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "payments");
      return run(() => square.cancelRequest(actor, input.id));
    }),
    requests: protectedProcedure.input(z.object({ status: z.enum(["open", "all"]).default("open") })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "payments");
      return square.listRequests(actor, input);
    }),
    forSubject: protectedProcedure.input(z.object({ subjectKey: z.string().regex(paymentSubjectRe) })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "payments");
      return run(() => square.subjectPayments(actor, input.subjectKey));
    }),
  }),

  /** Invoices: a person makes an invoice for a patient (or, for admins, a DexaFit Katy customer). Nothing is automatic. */
  invoices: router({
    setup: protectedProcedure.query(async ({ ctx }) => {
      const actor = await actorFor(ctx, "invoices");
      return run(() => inv.invoiceSetup(actor));
    }),
    list: protectedProcedure
      .input(z.object({
        business: invoiceBusiness.nullish(),
        state: z.enum(["all", "open", ...PAY_STATE_LIST] as [string, ...string[]]).nullish(),
        clinicId: z.number().int().min(0).nullish(),
        q: z.string().max(100).nullish(),
        from: dateStr.nullish(), to: dateStr.nullish(),
      }))
      .query(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "invoices");
        return run(() => inv.listInvoices(actor, { ...input, state: (input.state ?? "all") as PayState | "open" | "all" }));
      }),
    get: protectedProcedure.input(z.object({ id: invoiceId })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "invoices");
      return run(() => inv.getInvoice(actor, input.id));
    }),
    forSubject: protectedProcedure.input(z.object({ subjectKey: patientKey })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "invoices");
      return run(() => inv.subjectInvoices(actor, input.subjectKey));
    }),
    searchPatients: protectedProcedure.input(z.object({ q: z.string().trim().min(2).max(100) })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "invoices");
      return inv.invoicePatientSearch(actor, input.q);
    }),
    // A mutation, so the patient's key (name + date of birth for some) never lands in a URL.
    customer: protectedProcedure.input(z.object({ subjectKey: patientKey })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "invoices");
      return run(() => inv.invoiceCustomer(actor, input.subjectKey));
    }),
    create: protectedProcedure.input(z.object({ business: invoiceBusiness, subjectKey: patientKey.nullish(), clinicId })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "invoices");
      return run(() => inv.createInvoice(actor, input));
    }),
    save: protectedProcedure
      .input(z.object({
        id: invoiceId,
        superbill: z.boolean(),
        subjectKey: patientKey.nullable(),
        customerName: z.string().max(255), customerDob: dateStr.nullable(), customerAddress: z.string().max(255), customerPhone: z.string().max(32), customerEmail: z.string().max(255),
        clinicId: z.number().int().positive().nullable(), providerId: z.number().int().positive().nullable(),
        serviceDate: dateStr.nullable(), dueDate: dateStr.nullable(),
        language: z.enum(INVOICE_LANGS),
        diagnoses: z.array(z.object({ code: z.string().max(12), text: z.string().max(200).nullish() })).max(MAX_DIAGNOSES),
        notes: z.string().max(1000),
        lines: z.array(z.object({
          itemId: z.number().int().positive().nullish(),
          kind: z.enum(LINE_KIND_LIST as [LineKind, ...LineKind[]]),
          description: z.string().max(255),
          code: z.string().max(16).nullish(),
          qty: z.number().int().min(1).max(MAX_QTY),
          unitCents: z.number().int().min(0).max(MAX_UNIT_CENTS),
          discountCents: z.number().int().min(0).max(MAX_UNIT_CENTS * MAX_QTY).optional(),
        })).max(MAX_LINES),
      }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "invoices");
        return run(() => inv.saveDraft(actor, input));
      }),
    discard: protectedProcedure.input(z.object({ id: invoiceId })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "invoices");
      return run(() => inv.discardDraft(actor, input.id));
    }),
    copy: protectedProcedure.input(z.object({ id: invoiceId })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "invoices");
      return run(() => inv.copyInvoice(actor, input.id));
    }),
    chartDiagnoses: protectedProcedure.input(z.object({ id: invoiceId })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "invoices");
      return run(() => inv.chartDiagnoses(actor, input.id));
    }),
    issue: protectedProcedure.input(z.object({ id: invoiceId })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "invoices");
      return run(() => inv.issueInvoice(actor, input.id));
    }),
    recordPayment: protectedProcedure
      .input(z.object({ id: invoiceId, amountCents: z.number().int().positive().max(MAX_TOTAL_CENTS), method: z.enum(MANUAL_PAY_METHODS), reference: z.string().max(80).nullish(), paidOn: dateStr.nullish(), note: z.string().max(255).nullish() }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "invoices");
        return run(() => inv.recordPayment(actor, input));
      }),
    removePayment: protectedProcedure.input(z.object({ paymentId: invoiceId, reason: z.string().trim().min(3).max(255) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "invoices");
      return run(() => inv.removePayment(actor, input));
    }),
    void: protectedProcedure.input(z.object({ id: invoiceId, reason: z.string().trim().min(3).max(255) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "invoices");
      return run(() => inv.voidInvoice(actor, input));
    }),
    pdf: protectedProcedure.input(z.object({ id: invoiceId })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "invoices");
      return run(() => inv.staffInvoicePdf(actor, input.id));
    }),
    payLink: protectedProcedure.input(z.object({ id: invoiceId })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "invoices");
      return run(() => inv.createPayLink(actor, input.id));
    }),
    email: protectedProcedure.input(z.object({ id: invoiceId, to: z.string().trim().email().max(255) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "invoices");
      return run(() => inv.emailInvoice(actor, { ...input, origin: reqOrigin(ctx) }));
    }),
    text: protectedProcedure.input(z.object({ id: invoiceId, phone: z.string().max(32).nullish() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "invoices");
      return run(() => inv.textInvoice(actor, { ...input, origin: reqOrigin(ctx) }));
    }),
    link: protectedProcedure.input(z.object({ id: invoiceId })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "invoices");
      return run(() => inv.invoiceLink(actor, { ...input, origin: reqOrigin(ctx) }));
    }),
    // Admins: the price list, the settings and the providers' NPIs.
    saveItem: protectedProcedure
      .input(z.object({
        id: invoiceId.nullish(), business: invoiceBusiness, kind: z.enum(LINE_KIND_LIST as [LineKind, ...LineKind[]]),
        name: z.string().trim().min(1).max(160), nameEs: z.string().max(160).nullish(), code: z.string().max(16).nullish(),
        unitCents: z.number().int().min(0).max(MAX_UNIT_CENTS).nullable(), active: z.boolean(), sortOrder: z.number().int().min(0).max(100000).nullish(),
      }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "invoices");
        return run(() => inv.saveInvoiceItem(actor, input));
      }),
    saveSettings: protectedProcedure
      .input(z.object({
        business: invoiceBusiness, legalName: z.string().max(160).optional(), taxId: z.string().max(20).optional(), address: z.string().max(255).optional(),
        phone: z.string().max(32).optional(), email: z.string().max(255).optional(), dueDays: z.number().int().min(0).max(90).optional(),
        footerEn: z.string().max(400).optional(), footerEs: z.string().max(400).optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "invoices");
        return run(() => inv.saveInvoiceSettings(actor, input));
      }),
    setProviderNpi: protectedProcedure.input(z.object({ providerId: invoiceId, npi: z.string().max(20) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "invoices");
      return run(() => inv.setProviderNpi(actor, input));
    }),
  }),

  // Insurance eligibility through Availity (Patient 360 checks + the nightly check of the next day).
  eligibility: router({
    status: protectedProcedure.query(async ({ ctx }) => {
      await actorFor(ctx, "eligibility");
      const s = await availity.availityStatus();
      return ctx.user.role === "admin" ? s : { configured: s.configured, mode: s.mode, nightly: s.nightly };
    }),
    saveConfig: protectedProcedure
      .input(z.object({ clientId: z.string().max(200).nullish(), clientSecret: z.string().max(500).nullish(), mode: z.enum(["demo", "production"]), npi: z.string().max(20), orgName: z.string().max(60), scope: z.string().max(120).nullish(), nightly: z.boolean() }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "eligibility");
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can change the Availity connection." });
        return run(() => availity.saveAvailityConfig(actor, input));
      }),
    test: protectedProcedure.mutation(async ({ ctx }) => {
      await actorFor(ctx, "eligibility");
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can test the Availity connection." });
      return run(() => availity.testAvaility());
    }),
    payers: protectedProcedure.input(z.object({ q: z.string().max(80) })).query(async ({ ctx, input }) => {
      await actorFor(ctx, "eligibility");
      return run(() => availity.searchPayers(input.q));
    }),
    defaults: protectedProcedure.input(z.object({ subjectKey: z.string().min(3).max(120) })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "eligibility");
      return run(() => availity.checkDefaults(actor, input.subjectKey));
    }),
    check: protectedProcedure
      .input(z.object({
        subjectKey: z.string().min(3).max(120),
        payerId: z.string().trim().min(1).max(40),
        payerName: z.string().max(160).nullish(),
        memberId: z.string().trim().min(1).max(60),
        groupNumber: z.string().max(60).nullish(),
        firstName: z.string().trim().min(1).max(60),
        lastName: z.string().trim().min(1).max(60),
        dob: dateStr,
        sex: z.enum(["F", "M", "X", "U"]).nullish(),
        asOfDate: dateStr.nullish(),
      }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "eligibility");
        return run(() => availity.runCheck(actor, input));
      }),
    refresh: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "eligibility");
      return run(() => availity.getCheck(actor, input.id, true));
    }),
    history: protectedProcedure.input(z.object({ subjectKey: z.string().min(3).max(120) })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "eligibility");
      return run(() => availity.checkHistory(actor, input.subjectKey));
    }),
    raw: protectedProcedure.input(z.object({ id: z.number().int().positive() })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "eligibility");
      return run(() => availity.checkRaw(actor, input.id));
    }),
    removeCoverage: protectedProcedure.input(z.object({ subjectKey: z.string().min(3).max(120) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "eligibility");
      return run(() => availity.removeCoverage(actor, input.subjectKey));
    }),
    schedule: protectedProcedure.input(z.object({ date: dateStr.nullish() })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "eligibility");
      return run(() => availity.scheduleCoverage(actor, input.date));
    }),
  }),

  // Documents (our own DocuSign): upload a PDF, place and fill boxes, sign, send to teammates to co-sign.
  documents: router({
    list: protectedProcedure.input(z.object({ view: z.enum(["to_sign", "in_progress", "completed", "templates"]), q: z.string().max(100).nullish() })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "documents");
      return docs.listDocuments(actor, input.view, input.q);
    }),
    counts: protectedProcedure.query(async ({ ctx }) => {
      const actor = await actorFor(ctx, "documents");
      return { toSign: (await docs.listDocuments(actor, "to_sign")).length };
    }),
    signers: protectedProcedure.query(async ({ ctx }) => {
      await actorFor(ctx, "documents");
      return docs.signerChoices();
    }),
    searchPatients: protectedProcedure.input(z.object({ q: z.string().trim().min(2).max(100) })).query(async ({ ctx, input }) => {
      await actorFor(ctx, "documents");
      return ws.searchSubjects(input.q, 20, null); // any patient of the practice
    }),
    create: protectedProcedure.input(z.object({ title: z.string().max(255), fileName: z.string().min(1).max(255), size: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "documents");
      return run(() => docs.createDocument(actor, input));
    }),
    uploadLocal: protectedProcedure.input(z.object({ id: z.number().int().positive(), base64: z.string().max(36_000_000) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "documents");
      return run(() => docs.uploadLocal(actor, input.id, input.base64));
    }),
    uploaded: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "documents");
      return run(() => docs.fileUploaded(actor, input.id));
    }),
    get: protectedProcedure.input(z.object({ id: z.number().int().positive() })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "documents");
      return run(() => docs.getDocument(actor, input.id, docMeta(ctx)));
    }),
    file: protectedProcedure.input(z.object({ id: z.number().int().positive(), which: z.enum(["source", "final", "copy"]) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "documents");
      return run(() => docs.fileFor(actor, input.id, input.which, docMeta(ctx)));
    }),
    // Page tools (drafts): remove, move or turn a page; add pages from another PDF or a photo.
    changePages: protectedProcedure
      .input(z.object({
        id: z.number().int().positive(),
        change: z.discriminatedUnion("op", [
          z.object({ op: z.literal("remove"), page: z.number().int().min(0) }),
          z.object({ op: z.literal("move"), page: z.number().int().min(0), to: z.number().int().min(0) }),
          z.object({ op: z.literal("turn"), page: z.number().int().min(0), turn: z.union([z.literal(90), z.literal(180), z.literal(270)]) }),
        ]),
      }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "documents");
        return run(() => docs.changePages(actor, input.id, input.change));
      }),
    // "Read with AI": a picture of one page goes to the practice's AI model, which proposes where the boxes go.
    aiReadPage: protectedProcedure.input(z.object({ id: z.number().int().positive(), page: z.number().int().min(0), image: z.string().max(4_800_000) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "documents");
      return run(() => docs.aiReadPage(actor, input.id, { page: input.page, image: input.image }));
    }),
    addPagesStart: protectedProcedure.input(z.object({ id: z.number().int().positive(), size: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "documents");
      return run(() => docs.addPagesStart(actor, input.id, input.size));
    }),
    addPagesLocal: protectedProcedure.input(z.object({ id: z.number().int().positive(), part: z.string().max(40), base64: z.string().max(36_000_000) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "documents");
      return run(() => docs.addPagesLocal(actor, input.id, input.part, input.base64));
    }),
    addPagesFinish: protectedProcedure.input(z.object({ id: z.number().int().positive(), part: z.string().max(40), fileName: z.string().max(255) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "documents");
      return run(() => docs.addPagesFinish(actor, input.id, input.part, input.fileName));
    }),
    /** White-out for real: a picture of the page with the white-out painted in replaces the page (uploaded like an added page). */
    applyWhiteout: protectedProcedure.input(z.object({ id: z.number().int().positive(), part: z.string().max(40), page: z.number().int().min(0).max(500) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "documents");
      return run(() => docs.applyWhiteout(actor, input.id, input.part, input.page));
    }),
    save: protectedProcedure
      .input(z.object({
        id: z.number().int().positive(),
        title: z.string().max(255).optional(),
        fields: z.array(z.record(z.string(), z.unknown())).max(600).optional(),
        subjectKey: z.string().max(120).nullish(),
        message: z.string().max(1000).nullish(),
      }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "documents");
        const { id, ...rest } = input;
        return run(() => docs.saveDocument(actor, id, rest));
      }),
    prefill: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "documents");
      return run(() => docs.applyPrefill(actor, input.id));
    }),
    setSigners: protectedProcedure.input(z.object({ id: z.number().int().positive(), userIds: z.array(z.number().int().positive()).max(10) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "documents");
      return run(() => docs.setSigners(actor, input.id, input.userIds));
    }),
    signField: protectedProcedure
      .input(z.object({
        id: z.number().int().positive(), fieldId: z.string().max(40), png: z.string().max(820_000).nullish(), saveAsMine: z.boolean().optional(),
        onBehalfOf: z.object({ providerUserId: z.number().int().positive(), approval: z.enum(APPROVAL_METHODS), note: z.string().max(255).nullish() }).nullish(),
      }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "documents");
        return run(() => docs.signField(actor, input.id, input, docMeta(ctx)));
      }),
    // Provider signatures staff may apply with the provider's approval.
    providerSignatures: protectedProcedure.query(async ({ ctx }) => {
      const actor = await actorFor(ctx, "documents");
      return docs.providerSignatureOverview(actor);
    }),
    saveProviderSignature: protectedProcedure
      .input(z.object({ providerUserId: z.number().int().positive(), signaturePng: z.string().max(820_000).nullish(), initialsPng: z.string().max(820_000).nullish(), enabled: z.boolean().optional() }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "documents");
        const { providerUserId, ...rest } = input;
        return run(() => docs.saveProviderSignature(actor, providerUserId, rest));
      }),
    setProviderDelegates: protectedProcedure.input(z.object({ providerUserId: z.number().int().positive(), userIds: z.array(z.number().int().positive()).max(50) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "documents");
      return run(() => docs.setProviderDelegates(actor, input.providerUserId, input.userIds));
    }),
    signaturesICanApply: protectedProcedure.query(async ({ ctx }) => {
      const actor = await actorFor(ctx, "documents");
      return docs.signaturesICanApply(actor);
    }),
    signedForMe: protectedProcedure.query(async ({ ctx }) => {
      const actor = await actorFor(ctx, "documents");
      return docs.signedForMe(actor);
    }),
    send: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "documents");
      return run(() => docs.sendOrFinish(actor, input.id, docMeta(ctx)));
    }),
    finishSigning: protectedProcedure
      .input(z.object({ id: z.number().int().positive(), values: z.record(z.string().max(40), z.string().max(2000)) }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "documents");
        return run(() => docs.signerFinish(actor, input.id, input.values, docMeta(ctx)));
      }),
    cancel: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "documents");
      return run(() => docs.cancelDocument(actor, input.id));
    }),
    saveAsTemplate: protectedProcedure.input(z.object({ id: z.number().int().positive(), title: z.string().max(255) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "documents");
      return run(() => docs.saveAsTemplate(actor, input.id, input.title));
    }),
    fromTemplate: protectedProcedure.input(z.object({ templateId: z.number().int().positive(), subjectKey: z.string().max(120).nullish() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "documents");
      return run(() => docs.newFromTemplate(actor, input.templateId, input.subjectKey ?? null));
    }),
    /** Providers to pick for an excuse note (how each name prints on letters). */
    letterProviders: protectedProcedure.query(async ({ ctx }) => {
      await actorFor(ctx, "documents");
      return (await docs.letterProviders()).map((p) => ({ id: p.id, name: p.name, clinicId: p.clinicId }));
    }),
    /** A work / school excuse note on the provider's letterhead, optionally for a patient. */
    excuseNote: protectedProcedure.input(z.object({ providerId: z.number().int().positive(), subjectKey: z.string().max(120).nullish() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "documents");
      return run(() => docs.newExcuseNote(actor, { providerId: input.providerId, subjectKey: input.subjectKey ?? null }));
    }),
    mySignature: protectedProcedure.query(async ({ ctx }) => {
      const actor = await actorFor(ctx, "documents");
      return docs.mySignature(actor);
    }),
    saveMySignature: protectedProcedure
      .input(z.object({ signaturePng: z.string().max(820_000).nullish(), initialsPng: z.string().max(820_000).nullish() }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "documents");
        return run(() => docs.saveMySignature(actor, {
          ...(input.signaturePng !== undefined ? { signaturePng: input.signaturePng } : {}),
          ...(input.initialsPng !== undefined ? { initialsPng: input.initialsPng } : {}),
        }));
      }),
  }),

  // Patient forms (intake + consents, replacing BoldSign): send a private link, see what came back.
  intake: router({
    status: protectedProcedure.query(async ({ ctx }) => {
      await actorFor(ctx, "intakeForms");
      const { practiceMailSender } = await import("../gmailSync");
      return practiceMailSender();
    }),
    choices: protectedProcedure.query(async ({ ctx }) => {
      await actorFor(ctx, "intakeForms");
      return intake.formChoices();
    }),
    search: protectedProcedure.input(z.object({ q: z.string().trim().min(2).max(100) })).query(async ({ ctx, input }) => {
      await actorFor(ctx, "intakeForms");
      return ws.searchSubjects(input.q, 20, null); // any patient of the practice, whichever clinic
    }),
    contact: protectedProcedure.input(z.object({ subjectKey: z.string().min(3).max(120) })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "intakeForms");
      return run(() => intake.intakeContact(actor, input.subjectKey));
    }),
    create: protectedProcedure
      .input(z.object({
        subjectKey: z.string().max(120).nullish(),
        name: z.string().trim().min(2).max(255),
        dob: dateStr,
        phone: z.string().max(30).nullish(),
        email: z.string().max(320).nullish(),
        language: z.enum(INTAKE_LANGS),
        forms: z.array(z.string().max(40)).min(1).max(12),
        clinicId,
        bookingRequestId: z.number().int().positive().nullish(),
      }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "intakeForms");
        return run(() => intake.createPacket(actor, input, reqOrigin(ctx)));
      }),
    sendEmail: protectedProcedure.input(z.object({ id: z.number().int().positive(), to: z.string().max(320).nullish() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "intakeForms");
      return run(() => intake.sendByEmail(actor, input.id, reqOrigin(ctx), input.to));
    }),
    textMessage: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "intakeForms");
      return run(() => intake.textMessage(actor, input.id, reqOrigin(ctx)));
    }),
    copyLink: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "intakeForms");
      return run(() => intake.copyLink(actor, input.id, reqOrigin(ctx)));
    }),
    list: protectedProcedure.input(z.object({ filter: z.enum(["waiting", "to_file", "filed", "all"]).default("waiting"), q: z.string().max(100).nullish() })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "intakeForms");
      return intake.listPackets(actor, input.filter, input.q);
    }),
    /** Everyone who said Yes to a program on a consent form: enrolled automatically, or waiting (and why). */
    enrollments: protectedProcedure.input(z.object({ status: z.enum(["waiting", "enrolled", "all"]).default("waiting") })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "intakeForms");
      const { listEnrollments } = await import("../enrollDb");
      return listEnrollments(actor, input.status);
    }),
    /** Patient 360 → Forms: everything this person was sent or signed, and where each consent stands. */
    forSubject: protectedProcedure.input(z.object({ subjectKey: z.string().min(3).max(120) })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "intakeForms");
      return run(() => intake.subjectForms(actor, input.subjectKey));
    }),
    link: protectedProcedure.input(z.object({ id: z.number().int().positive(), subjectKey: z.string().min(3).max(120) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "intakeForms");
      return run(() => intake.linkPacket(actor, input.id, input.subjectKey));
    }),
    stats: protectedProcedure.query(async ({ ctx }) => {
      const actor = await actorFor(ctx, "intakeForms");
      return intake.packetStats(actor);
    }),
    detail: protectedProcedure.input(z.object({ id: z.number().int().positive() })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "intakeForms");
      return run(() => intake.packetDetail(actor, input.id));
    }),
    file: protectedProcedure.input(z.object({ id: z.number().int().positive(), fileId: z.number().int().positive() })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "intakeForms");
      return run(() => intake.packetFile(actor, input.id, input.fileId));
    }),
    markFiled: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "intakeForms");
      return run(() => intake.markFiled(actor, input.id));
    }),
    cancel: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "intakeForms");
      return run(() => intake.cancelPacket(actor, input.id));
    }),
    extend: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "intakeForms");
      return run(() => intake.extendPacket(actor, input.id));
    }),
    documents: protectedProcedure.query(async ({ ctx }) => {
      await actorFor(ctx, "intakeForms");
      return intake.listDocuments(ctx.user.role === "admin");
    }),
    saveDocument: protectedProcedure
      .input(z.object({
        id: z.number().int().positive().nullish(),
        title: z.record(z.string(), z.string().max(200).nullish()),
        body: z.record(z.string(), z.string().max(60_000).nullish()),
        active: z.boolean(),
        consentKind: z.enum(CONSENT_KINDS).nullish(),
        publicSlug: z.string().max(40).nullish(),
        choices: z.array(z.object({
          kind: z.enum(CONSENT_KINDS),
          title: z.record(z.string(), z.string().max(200).nullish()),
          body: z.record(z.string(), z.string().max(8000).nullish()),
        })).max(10).nullish(),
      }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "intakeForms");
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can change the forms." });
        return run(() => intake.saveDocument(actor, input));
      }),
  }),

  // Website bookings (mypcpdr.com booking wizard): call to confirm, record how it went.
  bookings: router({
    list: protectedProcedure.input(z.object({ filter: z.enum(["open", "scheduled", "closed", "earlier", "all"]).default("open") })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "bookings");
      return bookings.listBookings(actor, input.filter);
    }),
    stats: protectedProcedure.query(async ({ ctx }) => {
      const actor = await actorFor(ctx, "bookings");
      return bookings.bookingStats(actor);
    }),
    setStatus: protectedProcedure
      .input(z.object({ id: z.number().int().positive(), status: z.enum(["no_answer", "scheduled", "not_booked", "spam"]), note: z.string().max(500).nullish() }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "bookings");
        return run(() => bookings.setBookingStatus(actor, input));
      }),
    importEarlier: protectedProcedure.input(z.object({ pageToken: z.string().max(200).nullish() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "bookings");
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can load earlier bookings." });
      return run(() => bookings.importEarlierBookings(actor, input));
    }),
  }),

  // The Practice Fusion chart copy (read-only). Full for clinical roles; limited for the front desk.
  chart: router({
    get: protectedProcedure.input(z.string().regex(/^(p:\d+|s:.{1,110}|f:.{1,120})$/)).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "chartBasic");
      return run(() => chart.chartFor(actor, input));
    }),
    item: protectedProcedure.input(z.number().int().positive()).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "chartBasic");
      return run(() => chart.chartItem(actor, input));
    }),
    note: protectedProcedure.input(z.number().int().positive()).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "chartFull");
      return run(() => chart.chartNote(actor, input));
    }),
    search: protectedProcedure.input(z.string().trim().min(2).max(100)).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "chartBasic");
      return run(() => chart.chartSearch(actor, input));
    }),
    header: protectedProcedure.input(z.string().regex(/^(p:\d+|s:.{1,110}|f:.{1,120})$/)).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "chartBasic");
      return run(() => chart.chartHeader(actor, input));
    }),
  }),

  // Fax inbox: faxes arriving by email → patient match → "file in Practice Fusion" task.
  fax: router({
    list: protectedProcedure
      .input(z.object({ filter: z.enum(["needs_patient", "to_file", "filed", "not_patient", "all"]).default("needs_patient") }))
      .query(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "emailTriage");
        return fax.listFaxes(input.filter, actor.clinicIds);
      }),
    open: protectedProcedure.input(z.number().int().positive()).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "emailTriage");
      return run(() => fax.faxFile(actor, input));
    }),
    assign: protectedProcedure
      .input(z.object({ faxId: z.number().int().positive(), subjectKey: z.string().regex(/^(p:\d+|s:.{1,110})$/), docType: z.enum(FAX_DOC_TYPE_KEYS as [string, ...string[]]).nullish() }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "emailTriage");
        return run(() => fax.assignFax(actor, { ...input, docType: (input.docType ?? null) as Parameters<typeof fax.assignFax>[1]["docType"] }));
      }),
    notPatient: protectedProcedure.input(z.number().int().positive()).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "emailTriage");
      return run(() => fax.markNotPatient(actor, input));
    }),
    markFiled: protectedProcedure.input(z.number().int().positive()).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "emailTriage");
      return run(() => fax.markFiled(actor, input));
    }),
    reread: protectedProcedure.input(z.number().int().positive()).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "emailTriage");
      return run(() => fax.rereadFax(actor, input));
    }),
    status: protectedProcedure.query(async ({ ctx }) => {
      const actor = await actorFor(ctx, "emailTriage");
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can manage the fax inbox." });
      const people = await ws.assignableUsers(actor);
      return {
        settings: await fax.getFaxSettings(),
        counts: await fax.faxCounts(),
        faxMailbox: await gmail.faxMailboxStatus(),
        practiceMailbox: (await gmail.getGmailStatus()).mailbox,
        aiReady: !!process.env.BEDROCK_MODEL_ID,
        people,
      };
    }),
    saveSettings: protectedProcedure
      .input(z.object({ senders: z.array(z.string().max(200)).max(50), routing: z.enum(["front_desk", "care_team", "user"]), routeUserId: z.number().int().positive().nullable(), ai: z.boolean() }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "emailTriage");
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can change fax settings." });
        return run(() => fax.saveFaxSettings(actor, input));
      }),
    connectUrl: protectedProcedure.input(z.object({ origin: z.string().url() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "emailTriage");
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can connect the fax mailbox." });
      return run(() => gmail.gmailConnectUrl(actor, input.origin, "fax"));
    }),
    disconnect: protectedProcedure.mutation(async ({ ctx }) => {
      const actor = await actorFor(ctx, "emailTriage");
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can disconnect the fax mailbox." });
      return run(() => gmail.disconnectGmail(actor, "fax"));
    }),
    checkNow: protectedProcedure.mutation(async ({ ctx }) => {
      await actorFor(ctx, "emailTriage");
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can run the fax check." });
      const started = Date.now();
      const faxBox = await gmail.runGmailSync({ slot: "fax", maxMs: 6_000, manual: true });
      const practice = await gmail.runGmailSync({ maxMs: 6_000, manual: true });
      const read = await fax.readPendingFaxes({ deadline: started + 16_000 });
      return { faxBox, practice, read, counts: await fax.faxCounts() };
    }),
  }),

  // "My progress" in the top bar: today's counts for the signed-in employee (no patient details).
  metrics: router({
    mine: protectedProcedure.query(async ({ ctx }) => {
      await actorFor(ctx, "tasks");
      return metrics.myMetrics({ id: ctx.user.id, name: ctx.user.name, role: ctx.user.role });
    }),
    /** Team progress → credit a RingCentral line to a person (admins). */
    linkLine: protectedProcedure.input(z.object({ extensionId: z.string().min(1).max(64), userId: z.number().int().positive().nullable() })).mutation(async ({ ctx, input }) => {
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can link phone lines." });
      await metrics.setLineLink(input.extensionId, input.userId, ctx.user.id);
      return { success: true };
    }),
    /** Top callers (everyone sees the top 5 by calls made + answered; names and counts only). */
    leaderboard: protectedProcedure.input(z.object({ period: z.enum(["today", "week"]).default("today") })).query(async ({ ctx, input }) => {
      await actorFor(ctx, "tasks");
      return metrics.callLeaderboard(ctx.user.id, input.period);
    }),
    /** My progress → Providers: the providers this person works with — patients seen today vs their usual day. */
    providers: protectedProcedure.query(async ({ ctx }) => {
      const actor = await actorFor(ctx, "tasks");
      const scope = await ws.opportunityScope({ id: ctx.user.id, name: ctx.user.name, role: ctx.user.role });
      return daily.providerPace({ clinicIds: scope.clinicIds ?? actor.clinicIds, providerIds: scope.providerIds });
    }),
    /** My Work → My calls: the signed-in person's own phone numbers only (no one else's, any role). */
    myCalls: protectedProcedure.input(z.object({ date: dateStr.nullish() })).query(async ({ ctx, input }) => {
      await actorFor(ctx, "tasks");
      const today = localDateStr();
      const date = input.date && input.date <= today ? input.date : today;
      return metrics.myCalls({ id: ctx.user.id, name: ctx.user.name, role: ctx.user.role }, date);
    }),
    team: protectedProcedure.input(z.object({ date: dateStr })).query(async ({ ctx, input }) => {
      if (ctx.user.role === "office_manager") {
        const [office] = await ws.officeClinicIds(ctx.user.id);
        if (!office) throw new TRPCError({ code: "FORBIDDEN", message: "Your office isn't set yet. Ask an admin to set your home clinic in Workforce." });
        return metrics.teamMetrics(input.date, await ws.officeStaff(ctx.user.id, office));
      }
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin or office manager can see the team's numbers." });
      return metrics.teamMetrics(input.date);
    }),
    goals: protectedProcedure.query(async ({ ctx }) => {
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can see the daily goals." });
      return metrics.getDailyGoals();
    }),
    setGoals: protectedProcedure
      .input(z.record(z.string().max(30), z.record(z.string().max(30), z.number().int().min(0).max(1000))))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can set daily goals." });
        return metrics.setDailyGoals(ctx.user.id, input);
      }),
  }),

  // Testing & screenings: who's due (guideline reminders), what they've had, scheduling tasks.
  testing: router({
    overview: protectedProcedure
      .input(z.object({
        clinicId,
        test: z.enum(TEST_KEYS as [string, ...string[]]).nullish(),
        states: z.array(z.enum(["due", "no_record", "due_soon", "needs_info", "current", "declined", "not_applicable"])).min(1).default(["due", "due_soon"]),
        upcomingDays: z.number().int().min(0).max(60).nullish(),
        includeActioned: z.boolean().default(false),
        providerIds: providerFilter,
      }))
      .query(async ({ ctx, input }) => {
        const actor = await oppActor(ctx, "opportunitiesView", input.providerIds);
        return run(() => testing.testingOverview(actor, input as Parameters<typeof testing.testingOverview>[1]));
      }),
    person: protectedProcedure.input(z.string().regex(subjectKeyRe)).query(async ({ ctx, input }) => {
      await actorFor(ctx, "patientFull");
      return run(() => testing.personTesting(input));
    }),
    record: protectedProcedure
      .input(z.object({
        subjectKey: z.string().regex(subjectKeyRe),
        testKey: z.enum(TEST_KEYS as [string, ...string[]]),
        status: z.enum(["done", "not_applicable", "declined"]),
        performedOn: dateStr,
        method: z.string().max(40).nullish(),
        result: z.string().max(120).nullish(),
        note: z.string().max(1000).nullish(),
      }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "patientFull");
        return run(() => testing.recordTest(actor, { ...input, testKey: input.testKey as TestKey }));
      }),
    deleteRecord: protectedProcedure.input(z.number().int().positive()).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "patientFull");
      return run(() => testing.deleteTestRecord(actor, input));
    }),
    setSex: protectedProcedure.input(z.object({ subjectKey: z.string().regex(subjectKeyRe), sex: z.enum(["F", "M", "X"]).nullable() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "patientFull");
      return run(() => testing.setSex(actor, input));
    }),
    act: protectedProcedure
      .input(z.object({ keys: z.array(z.string().regex(subjectKeyRe)).min(1).max(500), action: z.enum(["reviewed", "task_created", "dismissed"]), assigneeId: z.number().int().positive().nullish() }))
      .mutation(async ({ ctx, input }) => {
        const actor = await oppActor(ctx, "opportunitiesAct");
        return run(() => testing.actOnTesting(actor, input));
      }),
    importResults: protectedProcedure.input(z.object({ csv: csvText })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "opportunitiesAct");
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can import test results." });
      return run(() => testing.importTestResults(actor, input.csv));
    }),
    importPatients: protectedProcedure.input(z.object({ csv: csvText })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "opportunitiesAct");
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can import the patient list." });
      return run(() => testing.importPatientList(actor, input.csv));
    }),
  }),

  opportunities: router({
    /** What this person's Opportunity Finder is limited to (for the note at the top of the page). */
    scope: protectedProcedure.query(async ({ ctx }) => {
      await actorFor(ctx, "opportunitiesView");
      const sc = await ws.opportunityScope({ id: ctx.user.id, name: ctx.user.name, role: ctx.user.role });
      return { label: sc.label, clinicIds: sc.clinicIds, limitedToProviders: !!sc.providerIds, canPickProviders: PROVIDER_FILTER_ROLES.includes(ctx.user.role) };
    }),
    /** The providers to pick from (admins and office managers). */
    providerOptions: protectedProcedure.query(async ({ ctx }) => {
      await actorFor(ctx, "opportunitiesView");
      if (!PROVIDER_FILTER_ROLES.includes(ctx.user.role)) return [];
      return run(() => ws.providerOptions());
    }),
    summary: protectedProcedure.input(z.object({ clinicId, providerIds: providerFilter })).query(async ({ ctx, input }) => {
      const actor = await oppActor(ctx, "opportunitiesView", input.providerIds);
      return run(() => ws.opportunitySummary(actor, input.clinicId));
    }),
    list: protectedProcedure
      .input(z.object({ category: z.enum(OPPORTUNITY_CATEGORY_LIST as [string, ...string[]]), clinicId, providerId: z.number().int().positive().nullish(), providerIds: providerFilter, status: z.enum(OUTREACH_STATUS_LIST as [string, ...string[]]).default("to_call"), ...listSort }))
      .query(async ({ ctx, input }) => {
        const actor = await oppActor(ctx, "opportunitiesView", input.providerIds);
        return run(() => ws.opportunityList(actor, input as Parameters<typeof ws.opportunityList>[1]));
      }),
    /** Search: find a patient and see every list they're on, their calls, visits and tests due. */
    search: protectedProcedure.input(z.object({ q: z.string().trim().min(2).max(100), providerIds: providerFilter })).query(async ({ ctx, input }) => {
      const actor = await oppActor(ctx, "opportunitiesView", input.providerIds);
      return run(() => ws.opportunitySearch(actor, input.q));
    }),
    // Fill a provider's schedule: who is most likely to book with them.
    fillProviders: protectedProcedure.input(z.object({ providerIds: providerFilter }).optional()).query(async ({ ctx, input }) => {
      const actor = await oppActor(ctx, "opportunitiesView", input?.providerIds);
      return run(() => ws.fillProviders(actor));
    }),
    fill: protectedProcedure
      .input(z.object({ providerId: z.number().int().positive(), includeOtherClinics: z.boolean().default(false), status: z.enum(OUTREACH_STATUS_LIST as [string, ...string[]]).default("to_call"), ...listSort }))
      .query(async ({ ctx, input }) => {
        const actor = await oppActor(ctx, "opportunitiesView");
        return run(() => ws.scheduleFill(actor, input as Parameters<typeof ws.scheduleFill>[1]));
      }),
    fillAct: protectedProcedure
      .input(
        z.object({
          providerId: z.number().int().positive(),
          keys: z.array(z.string().regex(/^(p:\d+|s:.{1,110})$/)).min(1).max(500),
          action: z.enum(["reviewed", "task_created", "dismissed"]),
          assigneeId: z.number().int().positive().nullish(),
          taskTitle: z.string().trim().min(1).max(200).default("Call to schedule"),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        const actor = await oppActor(ctx, "opportunitiesAct");
        return run(() => ws.scheduleFillAct(actor, input));
      }),
    act: protectedProcedure
      .input(
        z.object({
          category: z.enum(OPPORTUNITY_CATEGORY_LIST as [string, ...string[]]),
          keys: z.array(z.string().regex(/^(p:\d+|s:.{1,110})$/)).min(1).max(500),
          action: z.enum(["reviewed", "task_created", "dismissed"]),
          assigneeId: z.number().int().positive().nullish(),
          taskTitle: z.string().trim().min(1).max(200).default("Follow up"),
          taskCategory: z.enum(TASK_CATEGORIES as [string, ...string[]]).default("patient_call"),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        const actor = await oppActor(ctx, "opportunitiesAct");
        return run(() => ws.actOnOpportunities(actor, input as Parameters<typeof ws.actOnOpportunities>[1]));
      }),
  }),

  /** Providers' daily reports (admins; office managers for their office). */
  dailyReports: router({
    get: protectedProcedure.input(z.object({ date: dateStr, clinicId })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "dailyReports");
      return run(() => daily.dailyReports(actor, input));
    }),
  }),

  /** Provider report: patients seen as daily / weekly / monthly averages over a range (same people as daily reports). */
  providerReport: router({
    get: protectedProcedure.input(z.object({ from: dateStr, to: dateStr, clinicId })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "dailyReports");
      return run(() => daily.providerReport(actor, input));
    }),
  }),

  /** Injections given in the office (they count on the provider's daily report). */
  injections: router({
    context: protectedProcedure.input(z.object({ subjectKey: patientKey, date: dateStr })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "injections");
      return run(() => daily.injectionContext(actor, input));
    }),
    log: protectedProcedure
      .input(z.object({ subjectKey: patientKey, kind: z.enum(INJECTION_KIND_LIST as [InjectionKind, ...InjectionKind[]]), label: z.string().max(80).nullish(), seriesNumber: z.number().int().min(1).max(999).nullish(), givenOn: dateStr, providerId: z.number().int().positive().nullish(), note: z.string().max(255).nullish() }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "injections");
        return run(() => daily.logInjection(actor, input));
      }),
    remove: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "injections");
      return run(() => daily.removeInjection(actor, input.id));
    }),
  }),

  /** Sending faxes through RingCentral, from each clinic's fax number. */
  faxOut: router({
    setup: protectedProcedure.query(async ({ ctx }) => {
      adminOnly(ctx, "set up fax sending");
      return faxOut.faxSetup();
    }),
    numbers: protectedProcedure.query(async ({ ctx }) => {
      adminOnly(ctx, "set up fax sending");
      return run(() => faxOut.faxNumbers());
    }),
    saveClinic: protectedProcedure
      .input(z.object({ clinicId: z.number().int().positive(), extensionId: z.string().max(40).nullish(), extensionName: z.string().max(160).nullish(), fromNumber: z.string().max(20).nullish(), jwt: z.string().max(4000).nullish(), clearKey: z.boolean().optional() }))
      .mutation(async ({ ctx, input }) => {
        adminOnly(ctx, "set up fax sending");
        const actor = await actorFor(ctx, "sendFax");
        return run(() => faxOut.saveClinicFax(actor, input));
      }),
    /** Which clinics this person can send from, and their fax numbers. */
    from: protectedProcedure.query(async ({ ctx }) => {
      const actor = await actorFor(ctx, "sendFax");
      return (await faxOut.sendFrom()).map((c) => ({ ...c, allowed: !actor.clinicIds || actor.clinicIds.includes(c.id) }));
    }),
    contacts: protectedProcedure.input(z.object({ q: z.string().max(100).nullish() })).query(async ({ ctx, input }) => {
      await actorFor(ctx, "sendFax");
      return faxOut.listContacts(input.q);
    }),
    saveContact: protectedProcedure.input(z.object({ id: z.number().int().positive().nullish(), name: z.string().max(160), faxNumber: z.string().max(30), note: z.string().max(255).nullish() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "sendFax");
      return run(() => faxOut.saveContact(actor, input));
    }),
    removeContact: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "sendFax");
      return run(() => faxOut.removeContact(actor, input.id));
    }),
    startUpload: protectedProcedure.input(z.object({ fileName: z.string().min(1).max(255), mimeType: z.string().max(120), size: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "sendFax");
      return run(() => faxOut.startUpload(actor, input));
    }),
    uploadLocal: protectedProcedure.input(z.object({ key: z.string().max(200), base64: z.string().max(6_000_000) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "sendFax");
      return run(() => faxOut.uploadLocal(actor, input.key, input.base64));
    }),
    attachables: protectedProcedure.input(z.object({ subjectKey: patientKey })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "sendFax");
      return faxOut.attachables(actor, input.subjectKey);
    }),
    signedDocs: protectedProcedure.input(z.object({ q: z.string().max(100).nullish() })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "sendFax");
      return (await docs.listDocuments(actor, "completed", input.q)).map((d) => ({ id: d.id, title: d.title, patientName: d.patientName, completedAt: d.completedAt }));
    }),
    send: protectedProcedure
      .input(z.object({
        clinicId: z.number().int().positive(),
        toNumber: z.string().max(30),
        toName: z.string().max(160),
        saveContact: z.boolean().optional(),
        subjectKey: patientKey.nullish(),
        coverNote: z.string().max(2000).nullish(),
        attachments: z.array(z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("upload"), key: z.string().max(200), name: z.string().max(255), mimeType: z.string().max(120) }),
          z.object({ kind: z.literal("file"), id: z.number().int().positive() }),
          z.object({ kind: z.literal("document"), id: z.number().int().positive() }),
          z.object({ kind: z.literal("fax"), id: z.number().int().positive() }),
        ])).min(1).max(10),
      }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "sendFax");
        return run(() => faxOut.sendFax(actor, input));
      }),
    resend: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "sendFax");
      return run(() => faxOut.resendFax(actor, input.id));
    }),
    sent: protectedProcedure.input(z.object({ subjectKey: patientKey.nullish() })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "sendFax");
      return faxOut.listSent(actor, input);
    }),
  }),

  /** Call lists: log a call's result, hold a patient while calling, their call history, results. */
  outreach: router({
    record: protectedProcedure
      .input(z.object({
        subjectKey: z.string().regex(/^(p:\d+|s:.{1,110})$/),
        category: z.string().max(40).nullish(),
        outcome: z.enum(CALL_OUTCOME_LIST as [string, ...string[]]),
        note: z.string().max(1000).nullish(),
        callBackOn: dateStr.nullish(),
        callId: z.number().int().positive().nullish(),
      }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "opportunitiesView");
        return run(() => outreach.recordCall(actor, input as Parameters<typeof outreach.recordCall>[1]));
      }),
    claim: protectedProcedure.input(z.object({ subjectKey: z.string().regex(/^(p:\d+|s:.{1,110})$/) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "opportunitiesView");
      return outreach.claim(actor, input.subjectKey);
    }),
    release: protectedProcedure.input(z.object({ subjectKey: z.string().regex(/^(p:\d+|s:.{1,110})$/) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "opportunitiesView");
      return outreach.release(actor, input.subjectKey);
    }),
    history: protectedProcedure.input(z.object({ subjectKey: z.string().regex(/^(p:\d+|s:.{1,110})$/) })).query(async ({ ctx, input }) => {
      await actorFor(ctx, "opportunitiesView");
      return outreach.callHistory(input.subjectKey);
    }),
    results: protectedProcedure.input(z.object({ days: z.number().int().min(1).max(90).default(7) })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "opportunitiesView");
      return outreach.callResults(actor, input);
    }),
    clinicPhones: protectedProcedure.query(async ({ ctx }) => {
      await actorFor(ctx, "opportunitiesView");
      return outreach.clinicPhones();
    }),
  }),

  patients: router({
    /** Operational Patient 360: demographics, appointments and tasks. CCM detail stays on patients.getById. */
    summary: protectedProcedure.input(z.number().int().positive()).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "flowView");
      return run(() => ws.patientOperational(actor, input));
    }),
    /** Patient 360 for anyone: roster, schedule-only or Practice Fusion-only. */
    byKey: protectedProcedure.input(z.object({ key: patientKey })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "flowView");
      return run(() => directory.patient360(actor, input.key));
    }),
    /** "Ready for the next visit?": consent, insurance, screenings, tests, care plan (each part only for those allowed). */
    readiness: protectedProcedure.input(z.object({ key: patientKey })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "flowView");
      const { patientReadiness } = await import("../patientReadinessDb");
      return run(() => patientReadiness(actor, input.key));
    }),
    /** The checklist's "Check now": an insurance check with what's on file. */
    checkInsurance: protectedProcedure.input(z.object({ key: z.string().regex(subjectKeyRe) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "eligibility");
      const { quickInsuranceCheck } = await import("../patientReadinessDb");
      return run(() => quickInsuranceCheck(actor, input.key));
    }),
    /** Find anything: the patients this person opened last. */
    recent: protectedProcedure.query(async ({ ctx }) => {
      const actor = await actorFor(ctx, "flowView");
      const { recentPatients } = await import("../recentPatientsDb");
      return run(() => recentPatients(actor.id));
    }),
  }),

  /**
   * "High deductible: collect at check-in" (from the payment files in Master Billing): insurance applied
   * the deductible on 2+ visits in the last year. Staff get a yes and a visit count only, no amounts.
   */
  highDeductible: router({
    /** Patient Flow / Insurance schedule: who on that day's schedule has one (subject key → visits). */
    day: protectedProcedure.input(z.object({ date: dateStr })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "flowView");
      const { highDeductibleForDay } = await import("../masterBillingDb");
      return run(() => highDeductibleForDay(actor, input.date));
    }),
    /** Patient 360 header. */
    patient: protectedProcedure.input(z.object({ key: patientKey })).query(async ({ ctx, input }) => {
      await actorFor(ctx, "flowView");
      const { highDeductibleKeys } = await import("../masterBillingDb");
      const hit = (await highDeductibleKeys()).get(input.key);
      return hit ? { visits: hit.visits } : null;
    }),
  }),

  /**
   * What to expect at check-in (from the payment files in Master Billing): the patient's own past copay
   * and deductible, or for someone with no visits yet, what other patients on the same plan paid.
   * Estimates for the front desk; balances and totals stay in Master Billing.
   */
  visitCost: router({
    /** Patient Flow / Insurance schedule: subject key → the short note, for that day's schedule. */
    day: protectedProcedure.input(z.object({ date: dateStr })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "flowView");
      const { visitCostForDay } = await import("../visitCostDb");
      return run(() => visitCostForDay(actor, input.date));
    }),
    /** Patient 360: the note plus the visits and plan behind it (Insurance tab). */
    patient: protectedProcedure.input(z.object({ key: patientKey })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "eligibility");
      const { visitCostForPatient } = await import("../visitCostDb");
      return run(() => visitCostForPatient(actor, input.key));
    }),
    /** The Copays & deductibles search: what the picked patient will likely pay today, and what to say. */
    answer: protectedProcedure.input(z.object({ key: patientKey })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "eligibility");
      const { visitCostAnswer } = await import("../visitCostDb");
      return run(() => visitCostAnswer(actor, input.key));
    }),
    /** Read this patient's newest insurance card photo with the AI (the search asks when it hasn't been read yet). */
    readCard: protectedProcedure.input(z.object({ key: patientKey })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "eligibility");
      const [{ visitCostAllowed, invalidateVisitCost }, { readPatientCard }] = await Promise.all([import("../visitCostDb"), import("../insuranceCardDb")]);
      if (!(await visitCostAllowed(actor.role))) throw new TRPCError({ code: "FORBIDDEN", message: "Copays & deductibles isn't switched on for your role yet." });
      const read = await run(() => readPatientCard(actor, input.key));
      invalidateVisitCost();
      return { status: read.status };
    }),
    /** The front desk's "Snap card": a photo of the card's front goes in the patient's folder and is read right away. */
    snapCard: protectedProcedure.input(z.object({ key: patientKey, dataUrl: z.string().max(5_200_000) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "eligibility");
      const [{ visitCostAllowed, invalidateVisitCost }, { snapCard }] = await Promise.all([import("../visitCostDb"), import("../insuranceCardDb")]);
      if (!(await visitCostAllowed(actor.role))) throw new TRPCError({ code: "FORBIDDEN", message: "Copays & deductibles isn't switched on for your role yet." });
      const out = await run(() => snapCard(actor, input.key, input.dataUrl));
      invalidateVisitCost();
      return { saved: out.saved, status: out.read?.status ?? null };
    }),
  }),

  /** Program approvals: patients whose diagnoses qualify them for CCM / BHI / RPM / APCM (approvers only). */
  programs: router({
    list: protectedProcedure
      .input(z.object({
        status: z.enum(["pending", "approved", "rejected"]).default("pending"),
        program: z.enum(SUGGEST_PROGRAMS).nullish(),
        clinicId,
        q: z.string().trim().max(100).nullish(),
        page: z.number().int().min(1).max(10_000).default(1),
      }))
      .query(async ({ ctx, input }) => {
        const actor = await programActor(ctx);
        return run(() => programs.listSuggestions(actor, input));
      }),
    count: protectedProcedure.query(async ({ ctx }) => {
      if (!(await programs.isProgramApprover(ctx.user.id))) return { patients: 0 };
      const actor = await actorFor(ctx, "flowView");
      return { patients: await programs.pendingPatientCount(actor) };
    }),
    decide: protectedProcedure
      .input(z.object({
        decisions: z.array(z.object({ subjectKey: patientKey, approve: z.array(z.enum(SUGGEST_PROGRAMS)).max(4), reject: z.array(z.enum(SUGGEST_PROGRAMS)).max(4) })).min(1).max(25),
        note: z.string().trim().max(255).nullish(),
      }))
      .mutation(async ({ ctx, input }) => {
        const actor = await programActor(ctx);
        return run(() => programs.decideSuggestions(actor, input.decisions, input.note ?? null));
      }),
    /** Check everyone again now (it also runs every morning). */
    scan: protectedProcedure.mutation(async ({ ctx }) => {
      await programActor(ctx);
      return run(() => programs.scanProgramSuggestions());
    }),
  }),

  /** Condition library: patient handouts, CCM-call talking points and care-plan templates (providers approve). */
  library: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      const actor = await actorFor(ctx, "carePlans");
      return { conditions: await carePlans.libraryList(), canApprove: await carePlans.isSigningProvider(actor.id, actor.role) };
    }),
    get: protectedProcedure.input(z.object({ key: z.string().max(40) })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "carePlans");
      const r = await run(() => carePlans.libraryGet(input.key));
      return { ...r, canApprove: await carePlans.isSigningProvider(actor.id, actor.role), canEdit: can(actor.role, "libraryEdit") };
    }),
    save: protectedProcedure.input(z.object({ key: z.string().max(40), entry: libraryEntrySchema })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "libraryEdit");
      return run(() => carePlans.librarySave(actor, input.key, input.entry));
    }),
    approve: protectedProcedure.input(z.object({ key: z.string().max(40) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "carePlans");
      return run(() => carePlans.libraryApprove(actor, input.key));
    }),
  }),

  /** CCM care plans (one per roster patient), built from the approved templates and signed by a provider. */
  carePlans: router({
    queue: protectedProcedure.input(z.object({ filter: z.enum(["to_sign", "none", "signed", "all"]).default("to_sign"), mine: z.boolean().optional() })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "carePlans");
      return carePlans.planQueue(actor, input);
    }),
    get: protectedProcedure.input(z.object({ patientId: z.number().int().positive() })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "carePlans");
      return run(() => carePlans.planFor(actor, input.patientId));
    }),
    template: protectedProcedure.input(z.object({ key: z.string().max(40), diagnosis: z.string().max(300) })).query(async ({ ctx, input }) => {
      await actorFor(ctx, "carePlans");
      return run(() => carePlans.templateSection(input.key, input.diagnosis));
    }),
    build: protectedProcedure.input(z.object({ patientId: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "carePlans");
      return run(() => carePlans.buildDraft(actor, input.patientId));
    }),
    buildMissing: protectedProcedure.mutation(async ({ ctx }) => {
      const actor = await actorFor(ctx, "carePlans");
      return run(() => carePlans.buildMissingDrafts(actor, { deadline: Date.now() + 20_000 }));
    }),
    save: protectedProcedure.input(z.object({ patientId: z.number().int().positive(), version: z.number().int().positive(), plan: planSchema })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "carePlans");
      return run(() => carePlans.savePlan(actor, input.patientId, input.version, input.plan));
    }),
    sign: protectedProcedure.input(z.object({ patientId: z.number().int().positive(), version: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "carePlans");
      return run(() => carePlans.signPlan(actor, input.patientId, input.version));
    }),
    /** A provider signs every complete, unsigned plan of the CCM patients assigned to them. */
    signAllMine: protectedProcedure.mutation(async ({ ctx }) => {
      const actor = await actorFor(ctx, "carePlans");
      return run(() => carePlans.signAllMine(actor, { deadline: Date.now() + 20_000 }));
    }),
    /** The guided CCM call, condition by condition: plan goals, questions to ask, points to teach, readings. */
    forCall: protectedProcedure.input(z.object({ patientId: z.number().int().positive(), ccmTaskId: z.number().int().positive().optional() })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "carePlans");
      return run(() => carePlans.callContext(actor, input.patientId, input.ccmTaskId ?? null));
    }),
    /** The plan as a PDF: the whole clinical plan, or the patient's copy (English / Spanish). */
    pdf: protectedProcedure.input(z.object({ patientId: z.number().int().positive(), kind: z.enum(["full", "patient"]), lang: z.enum(["en", "es"]).optional() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "carePlans");
      const { carePlanPdf } = await import("../carePlanPdf");
      return run(async () => { const r = await carePlanPdf(actor, input.patientId, input); return { base64: r.bytes.toString("base64"), fileName: r.fileName }; });
    }),
    /** File that PDF in the patient's folder. */
    saveToFolder: protectedProcedure.input(z.object({ patientId: z.number().int().positive(), kind: z.enum(["full", "patient"]), lang: z.enum(["en", "es"]).optional() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "carePlans");
      const { saveCarePlanToFolder } = await import("../carePlanPdf");
      return run(() => saveCarePlanToFolder(actor, input.patientId, input));
    }),
  }),

  /** Patient education handouts: send (text / email / link), print, see what was given. */
  /** Prevention & wellness handouts: everyone with patient access sees approved ones; the admin edits and approves. */
  wellness: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      const actor = await actorFor(ctx, "education");
      return wellness.wellnessList(actor);
    }),
    get: protectedProcedure.input(z.object({ key: z.string().max(40) })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "education");
      return run(() => wellness.wellnessGet(actor, input.key));
    }),
    save: protectedProcedure.input(z.object({ key: z.string().max(40), entry: wellnessEntrySchema })).mutation(async ({ ctx, input }) => {
      adminOnly(ctx, "edit wellness handouts");
      const actor = await actorFor(ctx, "education");
      return run(() => wellness.wellnessSave(actor, input.key, input.entry as Parameters<typeof wellness.wellnessSave>[2]));
    }),
    approve: protectedProcedure.input(z.object({ key: z.string().max(40) })).mutation(async ({ ctx, input }) => {
      adminOnly(ctx, "approve wellness handouts");
      const actor = await actorFor(ctx, "education");
      return run(() => wellness.wellnessApprove(actor, input.key));
    }),
    forPatient: protectedProcedure.input(z.object({ subjectKey: patientKey })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "education");
      return run(() => wellness.wellnessForPatient(actor, input.subjectKey));
    }),
  }),

  education: router({
    forPatient: protectedProcedure.input(z.object({ subjectKey: patientKey })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "education");
      return run(() => carePlans.educationFor(actor, input.subjectKey));
    }),
    prepare: protectedProcedure.input(z.object({ subjectKey: patientKey, keys: z.array(z.string().max(40)).min(1).max(30), language: z.enum(LIBRARY_LANGS), channel: z.enum(["text", "link"]) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "education");
      return run(() => carePlans.prepareSend(actor, input, intake.publicBase(reqOrigin(ctx))));
    }),
    email: protectedProcedure.input(z.object({ subjectKey: patientKey, keys: z.array(z.string().max(40)).min(1).max(30), language: z.enum(LIBRARY_LANGS), to: z.string().trim().max(320) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "education");
      return run(() => carePlans.emailEducation(actor, input, intake.publicBase(reqOrigin(ctx))));
    }),
    printed: protectedProcedure.input(z.object({ subjectKey: patientKey, keys: z.array(z.string().max(40)).min(1).max(30), language: z.enum(LIBRARY_LANGS) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "education");
      return run(() => carePlans.recordEducation(actor, { ...input, channel: "print" }));
    }),
  }),

  /** Patient texts on the practice's main number: each person sees their clinic's conversations (and unmatched ones). */
  texts: router({
    status: protectedProcedure.query(async ({ ctx }) => {
      if (!can(ctx.user.role, "texts")) return { enabled: false, number: null, canUse: false };
      return { ...(await texts.textingStatus()), canUse: true };
    }),
    /** The inbox (brings in new texts first, at most every 15 seconds). */
    list: protectedProcedure.input(z.object({ filter: z.enum(Object.keys(TEXT_FILTERS) as [TextFilter, ...TextFilter[]]), q: z.string().max(80).nullish() })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "texts");
      await texts.syncTexts().catch(() => null);
      return texts.listThreads(actor, input);
    }),
    unread: protectedProcedure.query(async ({ ctx }) => {
      if (!can(ctx.user.role, "texts")) return { total: 0, newest: null };
      return texts.unreadTexts(await actorFor(ctx, "texts"));
    }),
    get: protectedProcedure.input(z.object({ id: z.number().int().positive() })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "texts");
      return run(() => texts.threadDetail(actor, input.id));
    }),
    send: protectedProcedure.input(z.object({ threadId: z.number().int().positive().nullish(), subjectKey: patientKey.nullish(), body: z.string().max(1000) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "texts");
      return run(() => texts.sendText(actor, input));
    }),
    note: protectedProcedure.input(z.object({ threadId: z.number().int().positive(), body: z.string().max(2000) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "texts");
      return run(() => texts.addNote(actor, input.threadId, input.body));
    }),
    assign: protectedProcedure.input(z.object({ threadId: z.number().int().positive(), userId: z.number().int().positive().nullable() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "texts");
      return run(() => texts.assignThread(actor, input.threadId, input.userId));
    }),
    setStatus: protectedProcedure.input(z.object({ threadId: z.number().int().positive(), status: z.enum(["open", "closed"]) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "texts");
      return run(() => texts.setThreadStatus(actor, input.threadId, input.status));
    }),
    match: protectedProcedure.input(z.object({ threadId: z.number().int().positive(), subjectKey: patientKey })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "texts");
      return run(() => texts.matchThread(actor, input.threadId, input.subjectKey));
    }),
    /** Open (or start) the conversation with a patient (Patient 360 / New text). */
    openForPatient: protectedProcedure.input(z.object({ subjectKey: patientKey })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "texts");
      return run(() => texts.openForPatient(actor, input.subjectKey));
    }),
    forPatient: protectedProcedure.input(z.object({ subjectKey: patientKey })).query(async ({ ctx, input }) => {
      if (!can(ctx.user.role, "texts")) return null;
      return texts.threadForSubject(await actorFor(ctx, "texts"), input.subjectKey);
    }),
    // Admin → Integrations
    setup: protectedProcedure.query(async ({ ctx }) => {
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can set up patient texting." });
      return texts.textingSetup();
    }),
    numbers: protectedProcedure.query(async ({ ctx }) => {
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can set up patient texting." });
      return run(() => texts.textingNumbers());
    }),
    save: protectedProcedure.input(z.object({
      enabled: z.boolean(), extensionId: z.string().max(40).nullish(), extensionName: z.string().max(120).nullish(), number: z.string().max(20).nullish(),
      jwt: z.string().max(5000).nullish(), clearKey: z.boolean().optional(),
      hours: z.object({ days: z.array(z.number().int().min(0).max(6)).max(7), start: z.string().max(5), end: z.string().max(5) }),
      autoReply: z.object({ enabled: z.boolean(), en: z.string().max(1000), es: z.string().max(1000) }),
    })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "texts");
      return run(() => texts.saveTextingSettings(actor, input));
    }),
    syncNow: protectedProcedure.mutation(async ({ ctx }) => {
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can do this." });
      return run(async () => {
        const r = await texts.syncTexts({ force: true });
        return { received: "received" in r ? r.received : 0, note: "skipped" in r ? r.skipped : null };
      });
    }),
  }),

  /** Internal messages between staff. Each person only ever sees conversations they're in. */
  chat: router({
    conversations: protectedProcedure.query(async ({ ctx }) => {
      const actor = await actorFor(ctx, "messages");
      return chat.myConversations(actor);
    }),
    unread: protectedProcedure.query(async ({ ctx }) => {
      if (!can(ctx.user.role, "messages")) return { total: 0, newest: null };
      return chat.unreadSummary(ctx.user);
    }),
    people: protectedProcedure.query(async ({ ctx }) => {
      await actorFor(ctx, "messages");
      return (await chat.staffDirectory()).map((u) => ({ id: u.id, name: u.name, role: u.role, clinicId: u.clinicId }));
    }),
    get: protectedProcedure.input(z.object({ id: z.number().int().positive(), focusId: z.number().int().positive().nullish() })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "messages");
      return run(() => chat.conversationDetail(actor, input.id, input.focusId));
    }),
    /** Search the messages in every conversation I'm in. */
    search: protectedProcedure.input(z.object({ q: z.string().trim().min(2).max(100) })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "messages");
      return chat.searchMessages(actor, input.q);
    }),
    edit: protectedProcedure.input(z.object({ messageId: z.number().int().positive(), body: z.string().max(4000) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "messages");
      return run(() => chat.editMessage(actor, input.messageId, input.body));
    }),
    pin: protectedProcedure.input(z.object({ messageId: z.number().int().positive(), pinned: z.boolean() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "messages");
      return run(() => chat.setPinned(actor, input.messageId, input.pinned));
    }),
    /** "I read this" on a must-read message. */
    ack: protectedProcedure.input(z.object({ messageId: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "messages");
      return run(() => chat.acknowledge(actor, input.messageId));
    }),
    ackStatus: protectedProcedure.input(z.object({ messageId: z.number().int().positive() })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "messages");
      return run(() => chat.ackStatus(actor, input.messageId));
    }),
    /** Announcements only (admins). */
    restrict: protectedProcedure.input(z.object({ conversationId: z.number().int().positive(), restricted: z.boolean() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "messages");
      return run(() => chat.setPostingRestricted(actor, input.conversationId, input.restricted));
    }),
    attachStart: protectedProcedure.input(z.object({ conversationId: z.number().int().positive(), fileName: z.string().trim().min(1).max(255), mimeType: z.string().max(80), size: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "messages");
      return run(() => chat.startAttachment(actor, input));
    }),
    attachLocal: protectedProcedure.input(z.object({ id: z.number().int().positive(), base64: z.string().max(36_000_000) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "messages");
      return run(() => chat.uploadAttachmentLocal(actor, input.id, input.base64));
    }),
    attachFinish: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "messages");
      return run(() => chat.finishAttachment(actor, input.id));
    }),
    /** A short-lived link to view a sent file (every view is logged). */
    attachment: protectedProcedure.input(z.object({ id: z.number().int().positive() })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "messages");
      return run(() => chat.openAttachment(actor, input.id));
    }),
    saveToFolder: protectedProcedure.input(z.object({
      attachmentId: z.number().int().positive(), subjectKey: patientKey,
      fileType: z.enum(PATIENT_FILE_TYPE_LIST as [PatientFileType, ...PatientFileType[]]), title: z.string().trim().max(255), note: z.string().max(500).nullish(),
    })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "messages");
      return run(() => chat.saveAttachmentToFolder(actor, input));
    }),
    /** Muted: only @mentions of me count on the badge / pop up. */
    mute: protectedProcedure.input(z.object({ conversationId: z.number().int().positive(), muted: z.boolean() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "messages");
      return run(() => chat.setMuted(actor, input.conversationId, input.muted));
    }),
    react: protectedProcedure.input(z.object({ messageId: z.number().int().positive(), emoji: z.string().min(1).max(16) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "messages");
      return run(() => chat.react(actor, input.messageId, input.emoji));
    }),
    /** Who's in today (time clock, shifts, time off): a dot next to each name. */
    presence: protectedProcedure.query(async ({ ctx }) => {
      await actorFor(ctx, "messages");
      return chat.presence();
    }),
    send: protectedProcedure.input(z.object({
      conversationId: z.number().int().positive(), body: z.string().max(4000), subjectKey: patientKey.nullish(),
      replyToId: z.number().int().positive().nullish(), requiresAck: z.boolean().optional(), attachmentIds: z.array(z.number().int().positive()).max(5).optional(),
    })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "messages");
      return run(() => chat.sendMessage(actor, input));
    }),
    direct: protectedProcedure.input(z.object({ userId: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "messages");
      return run(() => chat.openDirect(actor, input.userId));
    }),
    createGroup: protectedProcedure.input(z.object({ title: z.string().trim().max(160).nullish(), memberIds: z.array(z.number().int().positive()).min(1).max(100), subjectKey: patientKey.nullish() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "messages");
      return run(() => chat.createGroup(actor, input));
    }),
    addPeople: protectedProcedure.input(z.object({ conversationId: z.number().int().positive(), userIds: z.array(z.number().int().positive()).min(1).max(100) })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "messages");
      return run(() => chat.addPeople(actor, input.conversationId, input.userIds));
    }),
    leave: protectedProcedure.input(z.object({ conversationId: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "messages");
      return run(() => chat.leave(actor, input.conversationId));
    }),
    remove: protectedProcedure.input(z.object({ messageId: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "messages");
      return run(() => chat.removeMessage(actor, input.messageId));
    }),
    linkTask: protectedProcedure.input(z.object({ messageId: z.number().int().positive(), taskId: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "messages");
      return run(() => chat.linkTask(actor, input.messageId, input.taskId));
    }),
    forPatient: protectedProcedure.input(z.object({ subjectKey: patientKey })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "messages");
      return chat.patientConversations(actor, input.subjectKey);
    }),
  }),

  /** Record matching (admins): CCM-roster patients and Practice Fusion records that need a person to confirm they're the same. */
  recordMatching: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can match records." });
      return rosterMatch.matchingOverview();
    }),
    searchPf: protectedProcedure.input(z.object({ q: z.string().trim().min(2).max(100) })).query(async ({ ctx, input }) => {
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can match records." });
      return rosterMatch.searchUnlinkedPf(input.q);
    }),
    confirm: protectedProcedure.input(z.object({ rosterId: z.number().int().positive(), pfId: z.string().min(1).max(128) })).mutation(async ({ ctx, input }) => {
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can match records." });
      const actor = await actorFor(ctx, "flowView");
      return run(() => rosterMatch.confirmPair(actor, input.rosterId, input.pfId));
    }),
    reject: protectedProcedure.input(z.object({ rosterId: z.number().int().positive(), pfId: z.string().min(1).max(128) })).mutation(async ({ ctx, input }) => {
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can match records." });
      const actor = await actorFor(ctx, "flowView");
      return run(() => rosterMatch.rejectPair(actor, input.rosterId, input.pfId));
    }),
    /** The same person on the roster twice (one copy linked to Practice Fusion): merge them into one record. */
    mergeDuplicate: protectedProcedure.input(z.object({ rosterId: z.number().int().positive(), intoId: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can merge records." });
      const actor = await actorFor(ctx, "flowView");
      return run(() => rosterMerge.mergeIntoLinked(actor, input.rosterId, input.intoId));
    }),
  }),

  /** The start date for Program approvals and the Testing tab (patients seen on or after it). */
  seenSince: router({
    get: protectedProcedure.query(async ({ ctx }) => {
      await actorFor(ctx, "flowView");
      return { date: await seenSince.getSeenSince() };
    }),
    set: protectedProcedure.input(z.object({ date: dateStr })).mutation(async ({ ctx, input }) => {
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin can change the start date." });
      if (input.date > localDateStr()) throw new TRPCError({ code: "BAD_REQUEST", message: "The start date can't be in the future." });
      const actor = await actorFor(ctx, "flowView");
      await seenSince.setSeenSince(ctx.user.id, input.date);
      await ws.audit(actor, "manage_access", { entityType: "setting", description: `Program approvals / Testing start date set to ${input.date}` });
      const scan = await programs.scanProgramSuggestions();
      return { date: input.date, scan };
    }),
  }),

  /** The Testing tab: in-office tests (ABI-Q, PFT, RMR) by the practice's criteria. */
  officeTests: router({
    list: protectedProcedure
      .input(z.object({
        test: z.enum(OFFICE_TESTS).nullish(),
        state: z.enum(["eligible", "scheduled", "missed", "done", "declined", "not_needed"]).default("eligible"),
        clinicId,
        providerId: z.number().int().positive().nullish(),
        comingWithinDays: z.number().int().min(1).max(90).nullish(),
        q: z.string().trim().max(100).nullish(),
        page: z.number().int().min(1).max(10_000).default(1),
      }))
      .query(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "flowView");
        return run(() => officeTests.listOfficeTesting(actor, input));
      }),
    forPatient: protectedProcedure.input(z.object({ key: patientKey })).query(async ({ ctx, input }) => {
      await actorFor(ctx, "flowView");
      return run(() => officeTests.officeTestingFor(input.key));
    }),
    record: protectedProcedure
      .input(z.object({
        subjectKey: patientKey, tests: z.array(z.enum(OFFICE_TESTS)).min(1).max(3), status: z.enum(["scheduled", "done", "declined", "not_applicable"]), date: dateStr, note: z.string().max(1000).nullish(),
        results: z.object({ abi_q: officeTestResults.nullish(), pft: officeTestResults.nullish(), rmr: officeTestResults.nullish() }).nullish(), performedByUserId: z.number().int().positive().nullish(),
      }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "flowView");
        return run(() => officeTests.recordOfficeTest(actor, input));
      }),
    /** A done test: the numbers, who did it, the report in the folder. */
    saveDetails: protectedProcedure
      .input(z.object({ id: z.number().int().positive(), results: officeTestResults.nullish(), performedByUserId: z.number().int().positive().nullish(), fileId: z.number().int().positive().nullish(), note: z.string().max(1000).nullish() }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "flowView");
        return run(() => officeTests.saveOfficeTestDetails(actor, input));
      }),
    /** Who's on the schedule that day with a test to do (Testing → Today). */
    day: protectedProcedure.input(z.object({ date: dateStr })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "flowView");
      return run(() => officeTests.officeTestsDay(actor, input));
    }),
    /** Patient Flow card badges for that day. */
    badges: protectedProcedure.input(z.object({ date: dateStr })).query(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "flowView");
      return run(() => officeTests.officeTestBadges(actor, input));
    }),
    /** Seen in the last week with a test still open: was it done? */
    checks: protectedProcedure.query(async ({ ctx }) => {
      const actor = await actorFor(ctx, "flowView");
      return run(() => officeTests.officeTestChecks(actor));
    }),
    answerChecks: protectedProcedure
      .input(z.object({ items: z.array(z.object({ subjectKey: patientKey, date: dateStr })).min(1).max(100) }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "flowView");
        return run(() => officeTests.answerOfficeTestChecks(actor, input));
      }),
    /** Monthly testing report per clinic and provider. */
    report: protectedProcedure
      .input(z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/), clinicId }))
      .query(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "flowView");
        return run(() => officeTests.officeTestingReport(actor, input));
      }),
    undo: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "flowView");
      return run(() => officeTests.undoOfficeTest(actor, input.id));
    }),
    createTasks: protectedProcedure
      .input(z.object({ items: z.array(z.object({ subjectKey: patientKey, tests: z.array(z.enum(OFFICE_TESTS)).min(1).max(3) })).min(1).max(50), assigneeId: z.number().int().positive().nullish() }))
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "tasks");
        if (input.assigneeId && input.assigneeId !== ctx.user.id && !can(ctx.user.role, "assignTasks")) throw new TRPCError({ code: "FORBIDDEN", message: "You can only create tasks for yourself." });
        return run(() => officeTests.createOfficeTestTasks(actor, input));
      }),
  }),

  /** The Patients tab: every patient of the practice (clinic-limited staff see their clinic's). */
  directory: router({
    list: protectedProcedure
      .input(z.object({
        q: z.string().trim().max(100).nullish(),
        status: z.enum(DIRECTORY_STATUSES).default("active"),
        clinicId: z.union([z.number().int().positive(), z.literal("none")]).nullish(),
        providerId: z.number().int().positive().nullish(),
        program: z.enum(DIRECTORY_PROGRAMS).nullish(),
        sort: z.enum(DIRECTORY_SORTS).default("name"),
        page: z.number().int().min(1).max(10_000).default(1),
      }))
      .query(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "flowView");
        return run(() => directory.listDirectory(actor, input));
      }),
  }),

  playbooks: router({
    list: protectedProcedure.input(z.object({ q: z.string().max(100).optional() })).query(async ({ ctx, input }) => {
      await actorFor(ctx, "playbooksView");
      return ws.listPlaybooks(input.q);
    }),
    get: protectedProcedure.input(z.string().min(1).max(120)).query(async ({ ctx, input }) => {
      await actorFor(ctx, "playbooksView");
      return run(() => ws.getPlaybook(input));
    }),
    save: protectedProcedure
      .input(
        z.object({
          slug: z.string().max(120).nullish(),
          title: z.string().trim().min(1).max(255),
          category: z.string().trim().min(1).max(80),
          description: z.string().max(2000).nullish(),
          steps: z.array(z.object({ title: z.string().trim().min(1).max(255), detail: z.string().max(4000) })).min(1).max(50),
          changeNote: z.string().max(500).nullish(),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        const actor = await actorFor(ctx, "playbooksEdit");
        return run(() => ws.savePlaybook(actor, input));
      }),
    archive: protectedProcedure.input(z.string().min(1).max(120)).mutation(async ({ ctx, input }) => {
      const actor = await actorFor(ctx, "playbooksEdit");
      await run(() => ws.archivePlaybook(actor, input));
      return { success: true };
    }),
  }),
});
