import {
  int,
  mysqlEnum,
  mysqlTable,
  text,
  timestamp,
  varchar,
  boolean,
  decimal,
  json,
  datetime,
  index,
  uniqueIndex,
  mediumtext,
  double,
} from "drizzle-orm/mysql-core";

/**
 * Core user table backing auth flow.
 * Extended with role-based access control for CCM program.
 */
export const users = mysqlTable("users", {
  id: int("id").autoincrement().primaryKey(),
  openId: varchar("openId", { length: 64 }).notNull().unique(),
  name: text("name"),
  email: varchar("email", { length: 320 }),
  loginMethod: varchar("loginMethod", { length: 64 }),
  passwordHash: varchar("passwordHash", { length: 255 }),
  passwordSetAt: timestamp("passwordSetAt"),
  mustChangePassword: boolean("mustChangePassword").default(false).notNull(),
  // medical_assistant is a workforce-only role: it can use the schedule / time
  // clock / My Day pages but is blocked from every patient (PHI) endpoint.
  role: mysqlEnum("role", ["admin", "staff", "provider", "billing", "front_desk", "user", "medical_assistant", "office_manager"]).default("user").notNull(),
  // How many days per week this coordinator works — used to compute per-work-day
  // CCM averages and goal pacing on their dashboard.
  workDaysPerWeek: int("workDaysPerWeek").default(5),
  clinicLocation: varchar("clinicLocation", { length: 255 }),
  languagesSpoken: json("languagesSpoken").$type<string[]>().default([]),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  lastSignedIn: timestamp("lastSignedIn").defaultNow().notNull(),
});

export type User = typeof users.$inferSelect;
export type InsertUser = typeof users.$inferInsert;

/**
 * Clinic locations for multi-location support
 */
export const clinics = mysqlTable("clinics", {
  id: int("id").autoincrement().primaryKey(),
  name: varchar("name", { length: 255 }).notNull(),
  location: varchar("location", { length: 255 }).notNull(),
  address: text("address"),
  phone: varchar("phone", { length: 20 }),
  /** Where the clinic is, for the clock-in location check (set by a manager standing at the clinic, or typed in). */
  lat: double("lat"),
  lng: double("lng"),
  /** Clock-ins within this many metres count as at the clinic (null = 300). */
  clockRadiusM: int("clockRadiusM"),
  /** The clinic's internet connections (public addresses); clocking in on one counts as at the clinic. */
  clockNetworks: json("clockNetworks").$type<string[]>(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
});

export type Clinic = typeof clinics.$inferSelect;
export type InsertClinic = typeof clinics.$inferInsert;

/**
 * Providers (physicians, NPs, PAs)
 */
export const providers = mysqlTable("providers", {
  id: int("id").autoincrement().primaryKey(),
  userId: int("userId").references(() => users.id),
  name: varchar("name", { length: 255 }).notNull(),
  title: varchar("title", { length: 100 }),
  clinicId: int("clinicId").references(() => clinics.id),
  // Alternate names this provider is known by (e.g. on imported sheets), so a
  // patient import can resolve "Dr. Sudad" -> "Al Hadad" or "Magdalene" -> "Maggie".
  aliases: json("aliases").$type<string[]>().default([]),
  /** NPI (added 2026-11-11 for Master Billing): filled the first time a payment file's rendering provider is matched by name. */
  npi: varchar("npi", { length: 10 }),
  /** How the name prints on letterheads and excuse notes ("Sudad Al Hadad, MD"); added 2026-11-16. */
  letterName: varchar("letterName", { length: 120 }),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
});

export type Provider = typeof providers.$inferSelect;
export type InsertProvider = typeof providers.$inferInsert;

/**
 * Pending team invitations for onboarding workers before first sign-in.
 */
export const teamInvites = mysqlTable("teamInvites", {
  id: int("id").autoincrement().primaryKey(),
  email: varchar("email", { length: 320 }).notNull(),
  role: mysqlEnum("role", ["admin", "staff", "provider", "billing", "front_desk", "user", "medical_assistant", "office_manager"]).default("staff").notNull(),
  clinicLocation: varchar("clinicLocation", { length: 255 }),
  invitedByUserId: int("invitedByUserId").references(() => users.id),
  status: mysqlEnum("status", ["pending", "accepted", "revoked"]).default("pending").notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

export type TeamInvite = typeof teamInvites.$inferSelect;
export type InsertTeamInvite = typeof teamInvites.$inferInsert;

/**
 * Patients enrolled in CCM program
 */
export const patients = mysqlTable("patients", {
  id: int("id").autoincrement().primaryKey(),
  name: varchar("name", { length: 255 }).notNull(),
  dateOfBirth: datetime("dateOfBirth"),
  phoneNumber: varchar("phoneNumber", { length: 20 }).notNull(),
  clinicId: int("clinicId").references(() => clinics.id),
  providerId: int("providerId").references(() => providers.id),
  preferredLanguage: varchar("preferredLanguage", { length: 50 }).default("English"),
  chronicConditions: json("chronicConditions").$type<string[]>().default([]),
  insurance: text("insurance"),
  ccmEnrollmentStatus: mysqlEnum("ccmEnrollmentStatus", ["active", "inactive", "declined", "transferred"]).default("active"),
  consentStatus: mysqlEnum("consentStatus", ["consented", "pending", "declined"]).default("pending"),
  /** When CCM consent was given (e.g. on a signed consent form). */
  ccmConsentDate: datetime("ccmConsentDate"),
  // Behavioral Health Integration (BHI, CPT 99484) — enrollment is independent of
  // CCM: a patient can be in CCM, BHI, or both. Defaults to not_enrolled since BHI
  // is opt-in and requires a behavioral-health condition + its own consent.
  bhiEnrollmentStatus: mysqlEnum("bhiEnrollmentStatus", ["not_enrolled", "active", "inactive", "declined", "transferred"]).default("not_enrolled"),
  // The behavioral-health conditions that qualify the patient for BHI (depression,
  // anxiety, substance use disorder, etc.), kept separate from chronicConditions.
  bhiConditions: json("bhiConditions").$type<string[]>().default([]),
  // BHI requires its own documented consent (cost-sharing/copay applies; only one
  // practitioner bills per month) — tracked separately from CCM consent.
  bhiConsentStatus: mysqlEnum("bhiConsentStatus", ["consented", "pending", "declined"]).default("pending"),
  bhiConsentDate: datetime("bhiConsentDate"),
  // The qualifying initiating visit (E/M, AWV, or IPPE) required before BHI can be
  // billed for new patients or anyone not seen in the prior 12 months.
  bhiInitiatingVisitDate: datetime("bhiInitiatingVisitDate"),
  // The behavioral-health care plan (condition, goals, interventions, follow-up) —
  // the documentation foundation CMS requires for 99484.
  bhiCarePlan: text("bhiCarePlan"),
  // Advanced Primary Care Management (APCM, HCPCS G0556/G0557/G0558) — a bundled,
  // NON-time-based monthly service billed by patient complexity. Enrollment is
  // independent of CCM/BHI but MUTUALLY EXCLUSIVE with CCM (can't bill both for the
  // same patient in the same month), enforced in updatePatientAPCM/recomputeBilling.
  apcmEnrollmentStatus: mysqlEnum("apcmEnrollmentStatus", ["not_enrolled", "active", "inactive", "declined", "transferred"]).default("not_enrolled"),
  // Complexity level → G-code: level_1=G0556 (1 chronic condition), level_2=G0557
  // (2+ conditions), level_3=G0558 (2+ conditions AND a Qualified Medicare Beneficiary).
  apcmLevel: mysqlEnum("apcmLevel", ["level_1", "level_2", "level_3"]).default("level_1"),
  // Qualified Medicare Beneficiary status — drives APCM Level 3 (G0558).
  isQMB: boolean("isQMB").default(false),
  apcmConsentStatus: mysqlEnum("apcmConsentStatus", ["consented", "pending", "declined"]).default("pending"),
  apcmConsentDate: datetime("apcmConsentDate"),
  // Initiating visit required for new patients or anyone not seen within 3 years.
  apcmInitiatingVisitDate: datetime("apcmInitiatingVisitDate"),
  // The comprehensive electronic care plan CMS requires for APCM.
  apcmCarePlan: text("apcmCarePlan"),
  riskLevel: mysqlEnum("riskLevel", ["high", "medium", "low"]).default("medium"),
  priorityLevel: mysqlEnum("priorityLevel", ["high", "medium", "low"]).default("medium"),
  assignedStaffId: int("assignedStaffId").references(() => users.id),
  lastOfficeVisit: datetime("lastOfficeVisit"),
  nextAppointment: datetime("nextAppointment"),
  lastCCMDate: datetime("lastCCMDate"),
  lastCalledAt: datetime("lastCalledAt"),
  notes: text("notes"),
  // Remote Patient Monitoring (RPM) enrollment
  rpmEnrolled: boolean("rpmEnrolled").default(false),
  rpmStatus: mysqlEnum("rpmStatus", ["not_enrolled", "eligible", "enrolled", "active", "declined", "inactive"]).default("not_enrolled"),
  rpmDeviceType: varchar("rpmDeviceType", { length: 100 }),
  rpmConsentStatus: mysqlEnum("rpmConsentStatus", ["consented", "pending", "declined"]).default("pending"),
  rpmConsentDate: datetime("rpmConsentDate"),
  /** Enrolled from a diagnosis-based program approval: CCM bills only once consent is signed. */
  ccmConsentRequired: boolean("ccmConsentRequired").default(false),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  // Speeds up the patient list's "active/inactive" filter and worklist generation.
  enrollmentStatusIdx: index("patients_enrollmentStatus_idx").on(t.ccmEnrollmentStatus),
}));

export type Patient = typeof patients.$inferSelect;
export type InsertPatient = typeof patients.$inferInsert;

/**
 * Monthly CCM tasks/worklist items
 */
export const ccmTasks = mysqlTable("ccmTasks", {
  id: int("id").autoincrement().primaryKey(),
  patientId: int("patientId").references(() => patients.id).notNull(),
  month: varchar("month", { length: 7 }).notNull(), // YYYY-MM format
  // Which care-management program this monthly task belongs to. A patient enrolled
  // in both CCM and BHI has TWO tasks per month (one per program), each tracked and
  // billed independently (99490 vs 99484) so their time never double-counts.
  program: mysqlEnum("program", ["ccm", "bhi", "apcm"]).default("ccm").notNull(),
  assignedStaffId: int("assignedStaffId").references(() => users.id),
  priorityLevel: mysqlEnum("priorityLevel", ["high", "medium", "low"]).default("medium"),
  status: mysqlEnum("status", [
    "not_started",
    "assigned",
    "called_no_answer",
    "voicemail_left",
    "wrong_number",
    "needs_callback",
    "in_progress",
    "completed",
    "needs_provider_review",
    "needs_appointment",
    "documentation_incomplete",
    "ready_for_billing",
    "billed",
    "cancelled",
    "unable_to_reach",
    "declined_ccm",
    "inactive",
  ]).default("not_started"),
  dateContacted: datetime("dateContacted"),
  timeSpentMinutes: int("timeSpentMinutes").default(0),
  // How many times the patient was called this month and didn't answer.
  noAnswerCount: int("noAnswerCount").default(0),
  ccmNoteCompleted: boolean("ccmNoteCompleted").default(false),
  completedAt: datetime("completedAt"),
  completedByStaffId: int("completedByStaffId").references(() => users.id),
  providerReviewNeeded: boolean("providerReviewNeeded").default(false),
  followUpAppointmentNeeded: boolean("followUpAppointmentNeeded").default(false),
  appointmentScheduled: boolean("appointmentScheduled").default(false),
  labsReferralsPending: json("labsReferralsPending").$type<string[]>().default([]),
  billingReady: boolean("billingReady").default(false),
  comments: text("comments"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  // The worklist is queried by month every load; without this it's a full scan.
  monthIdx: index("ccmTasks_month_idx").on(t.month),
  monthStatusIdx: index("ccmTasks_month_status_idx").on(t.month, t.status),
  // Worklists and reports are scoped by program, so index (month, program).
  monthProgramIdx: index("ccmTasks_month_program_idx").on(t.month, t.program),
}));

export type CCMTask = typeof ccmTasks.$inferSelect;
export type InsertCCMTask = typeof ccmTasks.$inferInsert;

/**
 * CCM call workflow responses and documentation
 */
export const ccmNotes = mysqlTable("ccmNotes", {
  id: int("id").autoincrement().primaryKey(),
  ccmTaskId: int("ccmTaskId").references(() => ccmTasks.id).notNull(),
  patientId: int("patientId").references(() => patients.id).notNull(),
  staffId: int("staffId").references(() => users.id).notNull(),
  
  // Workflow responses
  howFeeling: text("howFeeling"),
  newSymptoms: text("newSymptoms"),
  medicationAdherence: text("medicationAdherence"),
  refillsNeeded: text("refillsNeeded"),
  erHospitalizationSince: text("erHospitalizationSince"),
  recentSpecialistVisits: text("recentSpecialistVisits"),
  bloodPressureReading: varchar("bloodPressureReading", { length: 20 }),
  bloodSugarReading: varchar("bloodSugarReading", { length: 20 }),
  upcomingAppointments: text("upcomingAppointments"),
  followUpNeeded: text("followUpNeeded"),
  patientConcerns: text("patientConcerns"),
  
  // Generated note
  generatedNote: text("generatedNote"),
  aiGeneratedAt: datetime("aiGeneratedAt"),
  
  // Escalation
  escalationReason: text("escalationReason"),
  escalationFlag: boolean("escalationFlag").default(false),
  
  // Follow-up actions
  followUpActions: json("followUpActions").$type<string[]>().default([]),

  // ---- Behavioral Health Integration (BHI, CPT 99484) assessment ----
  // Populated on BHI calls only. Validated rating scales are the documentation
  // foundation for 99484: PHQ-9 (depression, 0-27) and GAD-7 (anxiety, 0-21).
  phq9Score: int("phq9Score"),
  gad7Score: int("gad7Score"),
  // Any additional validated tool used (AUDIT-C alcohol, DAST-10 drugs, etc.).
  assessmentToolOther: varchar("assessmentToolOther", { length: 50 }),
  assessmentScoreOther: int("assessmentScoreOther"),
  // Behavioral trajectory since last contact, and whether the behavioral care plan
  // was revised this month (CMS requires revision when the patient isn't progressing).
  behavioralStatus: mysqlEnum("behavioralStatus", ["improved", "unchanged", "worsening", "new"]),
  carePlanUpdated: boolean("carePlanUpdated").default(false),
  // Safety flag (e.g. PHQ-9 item 9 / suicidal ideation) — routes to provider review.
  bhiRiskFlag: boolean("bhiRiskFlag").default(false),
  // CCM: the comprehensive care plan was reviewed with the patient on this call, and which
  // conditions' teaching points were covered (condition keys). Added 2026-10-01.
  carePlanReviewed: boolean("carePlanReviewed").default(false),
  educationCovered: json("educationCovered").$type<string[]>(),
  // CCM: the care-plan goals checked with the patient on this call (shared/carePlanProgress GoalCheck[]),
  // and the condition-shaped part of the call: readings + each condition's questions (shared/ccmCall CallExtras).
  // Added 2026-11-17.
  goalChecks: json("goalChecks").$type<unknown[]>(),
  callExtras: json("callExtras").$type<Record<string, unknown>>(),

  timeSpentMinutes: int("timeSpentMinutes").default(0),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

export type CCMNote = typeof ccmNotes.$inferSelect;
export type InsertCCMNote = typeof ccmNotes.$inferInsert;

/**
 * Provider escalations and reviews
 */
export const providerEscalations = mysqlTable("providerEscalations", {
  id: int("id").autoincrement().primaryKey(),
  ccmNoteId: int("ccmNoteId").references(() => ccmNotes.id).notNull(),
  patientId: int("patientId").references(() => patients.id).notNull(),
  providerId: int("providerId").references(() => providers.id).notNull(),
  reason: text("reason").notNull(),
  escalationStatus: mysqlEnum("escalationStatus", ["pending", "reviewed", "action_needed", "completed"]).default("pending"),
  recommendedAction: text("recommendedAction"),
  providerNotes: text("providerNotes"),
  reviewedAt: datetime("reviewedAt"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

export type ProviderEscalation = typeof providerEscalations.$inferSelect;
export type InsertProviderEscalation = typeof providerEscalations.$inferInsert;

/**
 * Follow-up appointments and services
 */
export const followUpItems = mysqlTable("followUpItems", {
  id: int("id").autoincrement().primaryKey(),
  ccmTaskId: int("ccmTaskId").references(() => ccmTasks.id).notNull(),
  patientId: int("patientId").references(() => patients.id).notNull(),
  type: mysqlEnum("type", [
    "office_visit",
    "telemedicine_visit",
    "lab_work",
    "medication_refill",
    "referral",
    "imaging",
    "testing",
    "rpm_enrollment",
    "dexa",
    "abi",
    "pft",
    "balance_test",
    "vaccination",
    "annual_wellness",
  ]).notNull(),
  status: mysqlEnum("status", ["pending", "scheduled", "completed"]).default("pending"),
  scheduledDate: datetime("scheduledDate"),
  completedDate: datetime("completedDate"),
  notes: text("notes"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

export type FollowUpItem = typeof followUpItems.$inferSelect;
export type InsertFollowUpItem = typeof followUpItems.$inferInsert;

/**
 * Billing records and readiness tracking
 */
export const billingRecords = mysqlTable("billingRecords", {
  id: int("id").autoincrement().primaryKey(),
  ccmTaskId: int("ccmTaskId").references(() => ccmTasks.id).notNull(),
  patientId: int("patientId").references(() => patients.id).notNull(),
  month: varchar("month", { length: 7 }).notNull(),
  // Which program this claim is for, and the CPT it bills under (CCM 99490 vs BHI
  // 99484) — so the ready-to-bill export separates the two cleanly.
  program: mysqlEnum("program", ["ccm", "bhi", "apcm"]).default("ccm").notNull(),
  cptCode: varchar("cptCode", { length: 10 }).default("99490"),
  timeThresholdMet: boolean("timeThresholdMet").default(false),
  documentationComplete: boolean("documentationComplete").default(false),
  providerAssociated: boolean("providerAssociated").default(false),
  carePlanReviewed: boolean("carePlanReviewed").default(false),
  noMissingFields: boolean("noMissingFields").default(false),
  providerReviewCompleted: boolean("providerReviewCompleted").default(false),
  // BHI (99484) compliance gates — documented consent + a qualifying initiating
  // visit are prerequisites to billing (mirror CCM's requirements for BHI).
  consentObtained: boolean("consentObtained").default(false),
  initiatingVisitOnFile: boolean("initiatingVisitOnFile").default(false),
  billingStatus: mysqlEnum("billingStatus", [
    "not_started",
    "in_progress",
    "documentation_incomplete",
    "provider_review_pending",
    "ready_for_billing",
    "billed",
    "denied",
    "needs_correction",
  ]).default("not_started"),
  claimSubmittedDate: datetime("claimSubmittedDate"),
  claimDenialReason: text("claimDenialReason"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

export type BillingRecord = typeof billingRecords.$inferSelect;
export type InsertBillingRecord = typeof billingRecords.$inferInsert;

/**
 * Notifications sent to users
 */
export const notifications = mysqlTable("notifications", {
  id: int("id").autoincrement().primaryKey(),
  userId: int("userId").references(() => users.id).notNull(),
  type: mysqlEnum("type", ["urgent_symptom", "escalation", "missing_documentation", "not_reached", "billing_ready", "refill_request", "refill_decision", "workforce", "task"]).notNull(),
  title: varchar("title", { length: 255 }).notNull(),
  content: text("content"),
  relatedPatientId: int("relatedPatientId").references(() => patients.id),
  relatedCCMTaskId: int("relatedCCMTaskId").references(() => ccmTasks.id),
  read: boolean("read").default(false),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
});

export type Notification = typeof notifications.$inferSelect;
export type InsertNotification = typeof notifications.$inferInsert;

/**
 * Monthly productivity metrics
 */
export const productivityMetrics = mysqlTable("productivityMetrics", {
  id: int("id").autoincrement().primaryKey(),
  month: varchar("month", { length: 7 }).notNull(),
  staffId: int("staffId").references(() => users.id),
  providerId: int("providerId").references(() => providers.id),
  clinicId: int("clinicId").references(() => clinics.id),
  totalCCMsCompleted: int("totalCCMsCompleted").default(0),
  totalCCMsAssigned: int("totalCCMsAssigned").default(0),
  totalTimeSpentMinutes: int("totalTimeSpentMinutes").default(0),
  patientsNotReached: int("patientsNotReached").default(0),
  patientsNeedingReview: int("patientsNeedingReview").default(0),
  patientsReadyForBilling: int("patientsReadyForBilling").default(0),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

export type ProductivityMetrics = typeof productivityMetrics.$inferSelect;
export type InsertProductivityMetrics = typeof productivityMetrics.$inferInsert;

/**
 * HIPAA audit log â€” records access and modifications to Protected Health Information (PHI).
 * Append-only; never updated or deleted.
 */
export const auditLogs = mysqlTable("auditLogs", {
  id: int("id").autoincrement().primaryKey(),
  userId: int("userId").references(() => users.id),
  userName: varchar("userName", { length: 255 }),
  userRole: varchar("userRole", { length: 50 }),
  action: mysqlEnum("action", [
    "view_patient",
    "list_patients",
    "create_patient",
    "update_patient",
    "bulk_import_patients",
    "update_rpm",
    "view_worklist",
    "complete_ccm_note",
    "view_billing",
    "export_data",
    "login",
    "login_failed",
    "logout",
    "change_password",
    "reset_password",
    "manage_access",
    // Workspace (clinic operations) — appended; see server/workspaceMigration.ts
    "create_task",
    "update_task",
    "view_schedule",
    "import_schedule",
    "update_appointment",
    "opportunity_action",
    "manage_playbook",
    // Documents (our own DocuSign), added 2026-09-30
    "view_document",
    "manage_document",
    // Square payments, added 2026-09-30
    "view_payments",
    "manage_payment",
    // Master Billing (owner only), added 2026-11-11
    "view_master_billing",
    "import_bills",
    "remove_bill_import",
    "link_bill_patient",
    // Payroll in Master Billing (owner only), added 2026-11-12
    "view_payroll",
    "set_pay_rate",
    // ZocDoc in Master Billing (owner only), added 2026-11-13
    "view_zocdoc",
    "import_zocdoc",
    // Costs in Master Billing (owner only), added 2026-11-15
    "view_costs",
    "set_cost",
    // Plan copays in Master Billing (owner only), added 2026-11-17
    "set_plan_copay",
    // Ads in Master Billing (owner only), added 2026-11-20
    "view_ads",
    "manage_ads",
  ]).notNull(),
  entityType: varchar("entityType", { length: 50 }),
  entityId: int("entityId"),
  description: text("description"),
  ipAddress: varchar("ipAddress", { length: 64 }),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  // The audit log lists newest-first; index the sort column.
  createdAtIdx: index("auditLogs_createdAt_idx").on(t.createdAt),
}));

export type AuditLog = typeof auditLogs.$inferSelect;
export type InsertAuditLog = typeof auditLogs.$inferInsert;

/**
 * Per-coordinator monthly CCM completion goal, set by an admin at the start of
 * each month. One row per (user, month).
 */
export const monthlyGoals = mysqlTable("monthlyGoals", {
  id: int("id").autoincrement().primaryKey(),
  userId: int("userId").references(() => users.id).notNull(),
  month: varchar("month", { length: 7 }).notNull(), // YYYY-MM
  goal: int("goal").notNull().default(0),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  userMonthIdx: index("monthlyGoals_user_month_idx").on(t.userId, t.month),
}));

export type MonthlyGoal = typeof monthlyGoals.$inferSelect;

/**
 * Medication refill requests: a care coordinator collects the medications a patient
 * asked to refill during a call and sends them to the patient's provider, who then
 * approves, asks to schedule a visit, or declines to refill. Closes the loop between
 * coordinators and providers on-platform.
 */
export const refillRequests = mysqlTable("refillRequests", {
  id: int("id").autoincrement().primaryKey(),
  patientId: int("patientId").references(() => patients.id).notNull(),
  // The provider this request is routed to (the patient's provider at send time).
  providerId: int("providerId").references(() => providers.id),
  // The coordinator who sent it, and the call it came from (if any).
  requestedByUserId: int("requestedByUserId").references(() => users.id),
  ccmTaskId: int("ccmTaskId").references(() => ccmTasks.id),
  // Medications picked from the search dropdown (name + optional note per med).
  medications: json("medications").$type<{ name: string; note?: string }[]>().default([]),
  note: text("note"), // coordinator's overall note to the provider
  status: mysqlEnum("status", ["pending", "approved", "schedule_visit", "denied"]).default("pending").notNull(),
  providerNote: text("providerNote"), // provider's note back to the coordinator
  decidedByUserId: int("decidedByUserId").references(() => users.id),
  decidedAt: datetime("decidedAt"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  // The provider portal queries pending requests by provider; the patient page by patient.
  providerStatusIdx: index("refillRequests_provider_status_idx").on(t.providerId, t.status),
  patientIdx: index("refillRequests_patient_idx").on(t.patientId),
}));

export type RefillRequest = typeof refillRequests.$inferSelect;
export type InsertRefillRequest = typeof refillRequests.$inferInsert;

/**
 * "Reach Out" — outbound appointment-scheduling call campaign. A standalone list
 * (kept separate from CCM `patients`) of insurance patients we cold-call to ask if
 * they'd like to schedule a visit. Two independent tracking dimensions per contact:
 *   • callStatus — the connection result of the attempt (did we reach them?)
 *   • outcome     — what they said once reached (do they want an appointment?)
 * Worked as a shared pool: any coordinator calls the next un-called contact, and
 * each logged call stamps who called + when and increments the attempt count.
 */
export const reachOutContacts = mysqlTable("reachOutContacts", {
  id: int("id").autoincrement().primaryKey(),
  name: varchar("name", { length: 255 }).notNull(),
  phoneNumber: varchar("phoneNumber", { length: 20 }).notNull(),
  dateOfBirth: datetime("dateOfBirth"),
  insurance: varchar("insurance", { length: 255 }),
  language: varchar("language", { length: 50 }),
  callStatus: mysqlEnum("callStatus", [
    "not_called", "no_answer", "voicemail", "wrong_number", "callback", "reached", "do_not_call",
  ]).default("not_called").notNull(),
  outcome: mysqlEnum("outcome", [
    "pending", "wants_appointment", "appointment_scheduled", "already_scheduled", "not_interested", "declined",
  ]).default("pending").notNull(),
  attempts: int("attempts").default(0).notNull(),
  lastCalledAt: datetime("lastCalledAt"),
  lastCalledByStaffId: int("lastCalledByStaffId").references(() => users.id),
  notes: text("notes"),
  campaign: varchar("campaign", { length: 100 }).default("insurance-outreach"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  // The pool view sorts un-called first and filters by status/outcome constantly.
  callStatusIdx: index("reachOut_callStatus_idx").on(t.callStatus),
  outcomeIdx: index("reachOut_outcome_idx").on(t.outcome),
}));

export type ReachOutContact = typeof reachOutContacts.$inferSelect;
export type InsertReachOutContact = typeof reachOutContacts.$inferInsert;

// ============================================================================
// Workforce — employee roles, scheduling, time clock, and performance.
// Contains NO patient data. Calendar dates are stored as "YYYY-MM-DD" strings and
// shift times as "HH:MM" in clinic-local time (America/Chicago) so a shift never
// drifts across a day boundary; only clock punches are real UTC timestamps.
// ============================================================================

/** A job definition (e.g. "Medical Assistant") — what the role is responsible for. */
export const jobRoles = mysqlTable("jobRoles", {
  id: int("id").autoincrement().primaryKey(),
  name: varchar("name", { length: 120 }).notNull(),
  summary: text("summary"),
  active: boolean("active").default(true).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

export type JobRole = typeof jobRoles.$inferSelect;

/**
 * One responsibility within a job role. Recurring duties (daily/weekly/monthly)
 * show up on the employee's "My Day" as a check-off; "as_needed" duties are
 * reference-only (part of the job description, not tracked).
 */
export const jobDuties = mysqlTable("jobDuties", {
  id: int("id").autoincrement().primaryKey(),
  jobRoleId: int("jobRoleId").references(() => jobRoles.id).notNull(),
  category: varchar("category", { length: 80 }).notNull().default("General"),
  title: varchar("title", { length: 255 }).notNull(),
  detail: text("detail"),
  frequency: mysqlEnum("frequency", ["daily", "weekly", "monthly", "as_needed"]).default("daily").notNull(),
  sortOrder: int("sortOrder").default(0).notNull(),
  active: boolean("active").default(true).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  roleIdx: index("jobDuties_role_idx").on(t.jobRoleId),
}));

export type JobDuty = typeof jobDuties.$inferSelect;

/** Employment details for a user: which job they hold and where they're based. */
export const staffProfiles = mysqlTable("staffProfiles", {
  id: int("id").autoincrement().primaryKey(),
  userId: int("userId").references(() => users.id).notNull().unique(),
  jobRoleId: int("jobRoleId").references(() => jobRoles.id),
  homeClinicId: int("homeClinicId").references(() => clinics.id),
  // Willing/able to cover shifts at other clinics — drives the coverage finder.
  canFloat: boolean("canFloat").default(false).notNull(),
  // Hourly staff who clock in and out. Only they can use the time clock.
  usesTimeClock: boolean("usesTimeClock").default(false).notNull(),
  // Attendance (late / no-show) is judged from this clinic-local date on — e.g. a new
  // hire's first day, or the day the clock rolls out. Null = from the start.
  clockStartDate: varchar("clockStartDate", { length: 10 }),
  hoursPerWeek: int("hoursPerWeek").default(40),
  hireDate: varchar("hireDate", { length: 10 }),
  /** Their own cell (10 digits), for shift reminder texts — only if they turned textReminders on themselves. */
  mobilePhone: varchar("mobilePhone", { length: 10 }),
  textReminders: boolean("textReminders").default(false).notNull(),
  /** The secret in their personal calendar link (/api/calendar/<token>.ics); null until they turn it on. */
  calendarToken: varchar("calendarToken", { length: 40 }).unique(),
  active: boolean("active").default(true).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

export type StaffProfile = typeof staffProfiles.$inferSelect;

/** A scheduled shift: one person, one clinic, one day. */
export const shifts = mysqlTable("shifts", {
  id: int("id").autoincrement().primaryKey(),
  userId: int("userId").references(() => users.id).notNull(),
  // Null = a remote shift (e.g. a care coordinator working from home).
  clinicId: int("clinicId").references(() => clinics.id),
  date: varchar("date", { length: 10 }).notNull(), // YYYY-MM-DD (clinic-local)
  startTime: varchar("startTime", { length: 5 }).notNull(), // HH:MM
  endTime: varchar("endTime", { length: 5 }).notNull(),
  // called_out = the employee can't work it; the shift stays on the board as a
  // coverage need until another shift points at it via coversShiftId.
  status: mysqlEnum("status", ["scheduled", "called_out"]).default("scheduled").notNull(),
  coversShiftId: int("coversShiftId"),
  note: text("note"),
  createdByUserId: int("createdByUserId").references(() => users.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  dateIdx: index("shifts_date_idx").on(t.date),
  userDateIdx: index("shifts_user_date_idx").on(t.userId, t.date),
}));

export type Shift = typeof shifts.$inferSelect;

export const timeOffRequests = mysqlTable("timeOffRequests", {
  id: int("id").autoincrement().primaryKey(),
  userId: int("userId").references(() => users.id).notNull(),
  startDate: varchar("startDate", { length: 10 }).notNull(),
  endDate: varchar("endDate", { length: 10 }).notNull(),
  type: mysqlEnum("type", ["pto", "sick", "unpaid", "other"]).default("pto").notNull(),
  reason: text("reason"),
  status: mysqlEnum("status", ["pending", "approved", "denied", "cancelled"]).default("pending").notNull(),
  managerNote: text("managerNote"),
  decidedByUserId: int("decidedByUserId").references(() => users.id),
  decidedAt: datetime("decidedAt"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  userIdx: index("timeOff_user_idx").on(t.userId),
  statusIdx: index("timeOff_status_idx").on(t.status),
}));

export type TimeOffRequest = typeof timeOffRequests.$inferSelect;

/** Clock in / clock out. An open punch has clockOutAt = null. */
export const timePunches = mysqlTable("timePunches", {
  id: int("id").autoincrement().primaryKey(),
  userId: int("userId").references(() => users.id).notNull(),
  clinicId: int("clinicId").references(() => clinics.id),
  shiftId: int("shiftId").references(() => shifts.id),
  workDate: varchar("workDate", { length: 10 }).notNull(), // clinic-local date of clock-in
  clockInAt: datetime("clockInAt").notNull(),
  clockOutAt: datetime("clockOutAt"),
  // Minutes past the scheduled start at clock-in (0 if on time / unscheduled).
  minutesLate: int("minutesLate").default(0).notNull(),
  /** Why the punch ended: "lunch" (Start lunch) or null (clocked out). */
  outReason: varchar("outReason", { length: 10 }),
  /** Where they clocked in / out (shared/clockLocation ClockCheck) and how far from their clinic, in metres. No coordinates are kept. */
  inCheck: varchar("inCheck", { length: 12 }),
  inDistanceM: int("inDistanceM"),
  inNearClinicId: int("inNearClinicId"),
  outCheck: varchar("outCheck", { length: 12 }),
  outDistanceM: int("outDistanceM"),
  note: text("note"),
  // Set when a manager corrected this punch (missed clock-out, etc.).
  editedByUserId: int("editedByUserId").references(() => users.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  userDateIdx: index("timePunches_user_date_idx").on(t.userId, t.workDate),
  dateIdx: index("timePunches_date_idx").on(t.workDate),
}));

export type TimePunch = typeof timePunches.$inferSelect;

/**
 * A duty checked off for a period. periodKey is the date for daily duties, the
 * Monday of the week for weekly duties, and YYYY-MM for monthly duties.
 */
export const dutyCompletions = mysqlTable("dutyCompletions", {
  id: int("id").autoincrement().primaryKey(),
  userId: int("userId").references(() => users.id).notNull(),
  dutyId: int("dutyId").references(() => jobDuties.id).notNull(),
  periodKey: varchar("periodKey", { length: 10 }).notNull(),
  completedAt: timestamp("completedAt").defaultNow().notNull(),
}, (t) => ({
  userPeriodIdx: index("dutyCompletions_user_period_idx").on(t.userId, t.periodKey),
}));

export type DutyCompletion = typeof dutyCompletions.$inferSelect;

/** Manager feedback on an employee: kudos, coaching, or a formal review (1-5). */
export const performanceNotes = mysqlTable("performanceNotes", {
  id: int("id").autoincrement().primaryKey(),
  userId: int("userId").references(() => users.id).notNull(),
  authorUserId: int("authorUserId").references(() => users.id),
  kind: mysqlEnum("kind", ["kudos", "coaching", "review"]).default("review").notNull(),
  rating: int("rating"),
  note: text("note").notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  userIdx: index("performanceNotes_user_idx").on(t.userId),
}));

export type PerformanceNote = typeof performanceNotes.$inferSelect;

// =============================================================================
// WORKSPACE — clinic operations (tasks, appointments / patient flow,
// opportunity actions, playbooks). Purely additive: created by
// server/workspaceMigration.ts. Appointments deliberately do NOT create patient
// rows (the patients table is the CCM roster — a new row would join the CCM
// worklist); they carry the schedule's own name/DOB/phone and link to an
// existing patient when name + DOB match.
// =============================================================================

export const WORK_TASK_PRIORITIES = ["low", "normal", "high", "urgent"] as const;
export const WORK_TASK_STATUSES = ["open", "in_progress", "waiting", "completed", "cancelled"] as const;
export const WORK_TASK_CATEGORIES = [
  "patient_call", "referral", "prior_auth", "lab_followup", "form", "medication_request",
  "care_management", "rpm", "front_desk", "provider_request", "administrative", "other", "patient_email", "fax_filing",
] as const;

/** A general work item for any role (not the monthly CCM worklist). */
export const workTasks = mysqlTable("workTasks", {
  id: int("id").autoincrement().primaryKey(),
  title: varchar("title", { length: 255 }).notNull(),
  description: text("description"),
  patientId: int("patientId").references(() => patients.id),
  /** A patient who isn't on the CCM roster ("s:" schedule, "f:" Practice Fusion only), and their name. */
  subjectKey: varchar("subjectKey", { length: 120 }),
  subjectName: varchar("subjectName", { length: 255 }),
  clinicId: int("clinicId").references(() => clinics.id),
  assignedUserId: int("assignedUserId").references(() => users.id),
  /** Role queue (e.g. "front_desk") when not assigned to a person. */
  assignedRole: varchar("assignedRole", { length: 40 }),
  priority: mysqlEnum("priority", WORK_TASK_PRIORITIES).default("normal").notNull(),
  status: mysqlEnum("status", WORK_TASK_STATUSES).default("open").notNull(),
  category: mysqlEnum("category", WORK_TASK_CATEGORIES).default("other").notNull(),
  /** Clinic-local calendar date "YYYY-MM-DD". */
  dueDate: varchar("dueDate", { length: 10 }),
  createdByUserId: int("createdByUserId").references(() => users.id).notNull(),
  completedAt: datetime("completedAt"),
  /** Where the task came from: "opportunity", "appointment", "manual"... */
  sourceType: varchar("sourceType", { length: 40 }),
  sourceRef: varchar("sourceRef", { length: 64 }),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  assigneeStatusIdx: index("workTasks_assignee_status_idx").on(t.assignedUserId, t.status),
  statusDueIdx: index("workTasks_status_due_idx").on(t.status, t.dueDate),
  patientIdx: index("workTasks_patient_idx").on(t.patientId),
  subjectIdx: index("workTasks_subject_idx").on(t.subjectKey),
}));

export type WorkTask = typeof workTasks.$inferSelect;

export const workTaskActivities = mysqlTable("workTaskActivities", {
  id: int("id").autoincrement().primaryKey(),
  taskId: int("taskId").references(() => workTasks.id).notNull(),
  userId: int("userId").references(() => users.id).notNull(),
  type: mysqlEnum("type", ["created", "status_changed", "assigned", "due_date_changed", "priority_changed", "comment"]).notNull(),
  body: text("body"),
  meta: json("meta").$type<Record<string, string | null>>(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  taskIdx: index("workTaskActivities_task_idx").on(t.taskId),
}));

export type WorkTaskActivity = typeof workTaskActivities.$inferSelect;

export const APPOINTMENT_STATUSES = [
  "scheduled", "arrived", "checked_in", "roomed", "with_provider", "checkout", "completed", "no_show", "cancelled",
] as const;

/** One scheduled visit, imported from the Practice Fusion schedule export. */
export const appointments = mysqlTable("appointments", {
  id: int("id").autoincrement().primaryKey(),
  clinicId: int("clinicId").references(() => clinics.id),
  /** Linked when the schedule's name + DOB match an existing patient. */
  patientId: int("patientId").references(() => patients.id),
  patientName: varchar("patientName", { length: 255 }).notNull(),
  dateOfBirth: datetime("dateOfBirth"),
  phoneNumber: varchar("phoneNumber", { length: 30 }),
  providerId: int("providerId").references(() => providers.id),
  providerName: varchar("providerName", { length: 255 }),
  /** Clinic-local calendar date "YYYY-MM-DD" (fast per-day lookups). */
  date: varchar("date", { length: 10 }).notNull(),
  startsAt: datetime("startsAt").notNull(),
  durationMin: int("durationMin").default(20).notNull(),
  visitType: varchar("visitType", { length: 120 }),
  reason: varchar("reason", { length: 255 }),
  status: mysqlEnum("status", APPOINTMENT_STATUSES).default("scheduled").notNull(),
  room: varchar("room", { length: 40 }),
  arrivedAt: datetime("arrivedAt"),
  checkedInAt: datetime("checkedInAt"),
  roomedAt: datetime("roomedAt"),
  withProviderAt: datetime("withProviderAt"),
  checkoutAt: datetime("checkoutAt"),
  completedAt: datetime("completedAt"),
  /** Stable key from clinic + start + patient + provider: re-imports update, never duplicate. */
  externalKey: varchar("externalKey", { length: 64 }).notNull().unique(),
  importId: int("importId"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  clinicDateIdx: index("appointments_clinic_date_idx").on(t.clinicId, t.date),
  patientIdx: index("appointments_patient_idx").on(t.patientId),
  dateStatusIdx: index("appointments_date_status_idx").on(t.date, t.status),
}));

export type Appointment = typeof appointments.$inferSelect;

export const appointmentStatusEvents = mysqlTable("appointmentStatusEvents", {
  id: int("id").autoincrement().primaryKey(),
  appointmentId: int("appointmentId").references(() => appointments.id).notNull(),
  fromStatus: varchar("fromStatus", { length: 20 }).notNull(),
  toStatus: varchar("toStatus", { length: 20 }).notNull(),
  changedByUserId: int("changedByUserId").references(() => users.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  apptIdx: index("appointmentStatusEvents_appt_idx").on(t.appointmentId),
}));

/** One schedule upload (who, when, what it contained). */
export const scheduleImports = mysqlTable("scheduleImports", {
  id: int("id").autoincrement().primaryKey(),
  fileName: varchar("fileName", { length: 255 }),
  importedByUserId: int("importedByUserId").references(() => users.id).notNull(),
  firstDate: varchar("firstDate", { length: 10 }),
  lastDate: varchar("lastDate", { length: 10 }),
  rowCount: int("rowCount").default(0).notNull(),
  createdCount: int("createdCount").default(0).notNull(),
  updatedCount: int("updatedCount").default(0).notNull(),
  linkedCount: int("linkedCount").default(0).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
});

/** A human action on an Opportunity Finder suggestion (the rules run live). */
export const opportunityActions = mysqlTable("opportunityActions", {
  id: int("id").autoincrement().primaryKey(),
  // CCM-roster patient, when there is one; schedule-only patients are identified by subjectKey.
  patientId: int("patientId").references(() => patients.id),
  // "p:<patientId>" or "s:<normalized name>|<YYYY-MM-DD DOB>"
  subjectKey: varchar("subjectKey", { length: 120 }),
  category: varchar("category", { length: 40 }).notNull(),
  action: mysqlEnum("action", ["reviewed", "task_created", "dismissed"]).notNull(),
  userId: int("userId").references(() => users.id).notNull(),
  taskId: int("taskId"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  patientCategoryIdx: index("opportunityActions_patient_cat_idx").on(t.patientId, t.category),
  subjectCategoryIdx: index("opportunityActions_subject_cat_idx").on(t.subjectKey, t.category),
}));

/**
 * Emails that arrived in the practice mailbox (Gmail) and what MyPCP did with them.
 * Keeps a short preview only; the email itself stays in Gmail.
 */
export const emailMessages = mysqlTable("emailMessages", {
  id: int("id").autoincrement().primaryKey(),
  gmailId: varchar("gmailId", { length: 64 }).notNull().unique(),
  threadId: varchar("threadId", { length: 64 }),
  messageIdHeader: varchar("messageIdHeader", { length: 255 }),
  fromEmail: varchar("fromEmail", { length: 320 }),
  fromName: varchar("fromName", { length: 255 }),
  subject: varchar("subject", { length: 255 }),
  preview: text("preview"),
  receivedAt: datetime("receivedAt").notNull(),
  patientId: int("patientId").references(() => patients.id),
  subjectKey: varchar("subjectKey", { length: 120 }),
  patientName: varchar("patientName", { length: 255 }),
  /** address | name | phone | manual */
  matchMethod: varchar("matchMethod", { length: 20 }),
  status: mysqlEnum("status", ["assigned", "needs_patient", "ignored"]).notNull(),
  taskId: int("taskId"),
  assignedUserId: int("assignedUserId").references(() => users.id),
  /** Loaded from before the mailbox was connected ("Load the last 30 days"): shown, but no task. */
  historical: boolean("historical").default(false).notNull(),
  // AI read of an unmatched email (who it is about) and the patient it points to (2026-10-02).
  aiPatientName: varchar("aiPatientName", { length: 255 }),
  aiDob: varchar("aiDob", { length: 10 }),
  aiAt: datetime("aiAt"),
  aiError: varchar("aiError", { length: 255 }),
  suggestedKey: varchar("suggestedKey", { length: 120 }),
  suggestedName: varchar("suggestedName", { length: 255 }),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  statusIdx: index("emailMessages_status_idx").on(t.status, t.receivedAt),
  fromIdx: index("emailMessages_from_idx").on(t.fromEmail),
}));

/** Email addresses MyPCP knows: a patient's (imported or linked by staff), or a non-patient to ignore. */
export const emailContacts = mysqlTable("emailContacts", {
  id: int("id").autoincrement().primaryKey(),
  email: varchar("email", { length: 320 }).notNull().unique(),
  kind: mysqlEnum("kind", ["patient", "ignore"]).notNull(),
  patientId: int("patientId").references(() => patients.id),
  subjectKey: varchar("subjectKey", { length: 120 }),
  name: varchar("name", { length: 255 }),
  /** import | linked */
  source: varchar("source", { length: 20 }).notNull(),
  createdByUserId: int("createdByUserId").references(() => users.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
});

/**
 * Tests and screenings a patient has had (imported from Practice Fusion or recorded by staff),
 * plus "not needed" / "declined" decisions. Keyed like the Opportunity Finder ("p:<id>" /
 * "s:<name>|<dob>") so people who aren't on the CCM roster are covered too.
 */
export const patientTests = mysqlTable("patientTests", {
  id: int("id").autoincrement().primaryKey(),
  subjectKey: varchar("subjectKey", { length: 120 }).notNull(),
  patientId: int("patientId").references(() => patients.id),
  testKey: varchar("testKey", { length: 40 }).notNull(),
  method: varchar("method", { length: 40 }),
  performedOn: varchar("performedOn", { length: 10 }).notNull(),
  /** "scheduled" is for the in-office tests (ABI-Q, PFT, RMR): performedOn is then the appointment date. */
  status: mysqlEnum("status", ["done", "not_applicable", "declined", "scheduled"]).default("done").notNull(),
  result: varchar("result", { length: 120 }),
  note: text("note"),
  /** import | manual */
  source: varchar("source", { length: 20 }).notNull(),
  createdByUserId: int("createdByUserId").references(() => users.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  /** In-office tests marked done: the machine's numbers (shared/officeTests.ts OFFICE_TEST_RESULT_FIELDS). */
  results: json("results").$type<Record<string, number | string>>(),
  /** Who performed the in-office test. */
  performedByUserId: int("performedByUserId"),
  /** The machine's report in the patient's folder (patientFiles, type test_result). */
  fileId: int("fileId"),
  /** A scheduled in-office test whose day passed: the call task made to rebook it. */
  rebookTaskId: int("rebookTaskId"),
}, (t) => ({
  subjectIdx: index("patientTests_subject_idx").on(t.subjectKey),
  oneRecord: uniqueIndex("patientTests_one_record").on(t.subjectKey, t.testKey, t.performedOn, t.status),
}));

/** Sex for screening rules (mammograms, cervical, bone density), from the Practice Fusion patient list or staff. */
export const personDemographics = mysqlTable("personDemographics", {
  subjectKey: varchar("subjectKey", { length: 120 }).primaryKey(),
  patientId: int("patientId").references(() => patients.id),
  sex: mysqlEnum("sex", ["F", "M", "X"]),
  source: varchar("source", { length: 20 }).notNull(),
  updatedByUserId: int("updatedByUserId").references(() => users.id),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

/** Practice-wide settings (e.g. the RingCentral connection), one JSON value per key. */
export const appSettings = mysqlTable("appSettings", {
  key: varchar("key", { length: 80 }).primaryKey(),
  value: json("value").notNull(),
  updatedByUserId: int("updatedByUserId").references(() => users.id),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

/**
 * Phone calls made or taken through the RingCentral phone built into the app,
 * matched to a patient when the number is known. The outcome is what staff record.
 */
export const phoneCalls = mysqlTable("phoneCalls", {
  id: int("id").autoincrement().primaryKey(),
  /** MyPCP user who made/took it; null when the call came from the RingCentral sync and the extension isn't a MyPCP user. */
  userId: int("userId").references(() => users.id),
  direction: mysqlEnum("direction", ["outbound", "inbound"]).notNull(),
  /** Last 10 digits of the other party's number. */
  phoneNumber: varchar("phoneNumber", { length: 20 }).notNull(),
  patientId: int("patientId").references(() => patients.id),
  /** Same key the Opportunity Finder uses: "p:<patientId>" or "s:<name>|<dob>". */
  subjectKey: varchar("subjectKey", { length: 120 }),
  contactName: varchar("contactName", { length: 255 }),
  startedAt: datetime("startedAt").notNull(),
  durationSec: int("durationSec").default(0).notNull(),
  /** RingCentral's result, e.g. "Call connected", "Voicemail", "Missed". */
  result: varchar("result", { length: 60 }),
  outcome: varchar("outcome", { length: 30 }),
  /** "Asked to call back": the day they asked for (YYYY-MM-DD, clinic-local). */
  callBackOn: varchar("callBackOn", { length: 10 }),
  note: text("note"),
  /** Where the call was started from, e.g. "schedule_fill", "reach_out", "patient". */
  source: varchar("source", { length: 40 }),
  rcSessionId: varchar("rcSessionId", { length: 120 }).unique(),
  /** Name of the RingCentral extension, for calls pulled in by the call-log sync. */
  rcExtensionName: varchar("rcExtensionName", { length: 120 }),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  phoneIdx: index("phoneCalls_phone_idx").on(t.phoneNumber),
  patientIdx: index("phoneCalls_patient_idx").on(t.patientId),
  subjectIdx: index("phoneCalls_subject_idx").on(t.subjectKey),
}));

/**
 * Every RingCentral call (not just patient calls), reduced to what the productivity numbers need:
 * which extension handled it, direction, result and length. No outside phone numbers are kept.
 */
export const rcCallStats = mysqlTable("rcCallStats", {
  id: int("id").autoincrement().primaryKey(),
  rcId: varchar("rcId", { length: 120 }).notNull().unique(),
  startedAt: datetime("startedAt").notNull(),
  /** Clinic-local calendar date "YYYY-MM-DD". */
  workDate: varchar("workDate", { length: 10 }).notNull(),
  direction: mysqlEnum("direction", ["outbound", "inbound"]).notNull(),
  durationSec: int("durationSec").default(0).notNull(),
  result: varchar("result", { length: 60 }),
  answered: boolean("answered").default(false).notNull(),
  missed: boolean("missed").default(false).notNull(),
  extensionId: varchar("extensionId", { length: 40 }),
  extensionName: varchar("extensionName", { length: 120 }),
  extensionEmail: varchar("extensionEmail", { length: 320 }),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  dateIdx: index("rcCallStats_date_idx").on(t.workDate),
  extDateIdx: index("rcCallStats_ext_date_idx").on(t.extensionId, t.workDate),
}));

/**
 * Incoming faxes (arriving by email). The fax itself stays in the mailbox; this keeps where it
 * is, who it's for, and whether it's been filed in Practice Fusion.
 */
export const faxes = mysqlTable("faxes", {
  id: int("id").autoincrement().primaryKey(),
  /** Which connected mailbox it came from: "practice" or "fax". */
  mailbox: varchar("mailbox", { length: 10 }).notNull(),
  gmailId: varchar("gmailId", { length: 64 }).notNull().unique(),
  threadId: varchar("threadId", { length: 64 }),
  messageIdHeader: varchar("messageIdHeader", { length: 255 }),
  fromEmail: varchar("fromEmail", { length: 320 }),
  fromName: varchar("fromName", { length: 255 }),
  fromNumber: varchar("fromNumber", { length: 20 }),
  subject: varchar("subject", { length: 255 }),
  receivedAt: datetime("receivedAt").notNull(),
  attachmentId: text("attachmentId"),
  filename: varchar("filename", { length: 255 }),
  mimeType: varchar("mimeType", { length: 80 }),
  sizeBytes: int("sizeBytes"),
  pages: int("pages"),
  status: mysqlEnum("status", ["new", "needs_patient", "to_file", "filed", "not_patient"]).notNull(),
  docType: varchar("docType", { length: 30 }),
  aiPatientName: varchar("aiPatientName", { length: 255 }),
  aiDob: varchar("aiDob", { length: 10 }),
  aiSender: varchar("aiSender", { length: 255 }),
  aiSummary: varchar("aiSummary", { length: 255 }),
  aiError: varchar("aiError", { length: 255 }),
  aiAt: datetime("aiAt"),
  /** A name-only match the AI found; staff confirm it. */
  suggestedKey: varchar("suggestedKey", { length: 120 }),
  suggestedName: varchar("suggestedName", { length: 255 }),
  subjectKey: varchar("subjectKey", { length: 120 }),
  patientId: int("patientId").references(() => patients.id),
  patientName: varchar("patientName", { length: 255 }),
  /** ai (name + DOB) | manual */
  matchMethod: varchar("matchMethod", { length: 20 }),
  taskId: int("taskId"),
  filedByUserId: int("filedByUserId").references(() => users.id),
  filedAt: datetime("filedAt"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  statusIdx: index("faxes_status_idx").on(t.status, t.receivedAt),
}));

/**
 * Practice Fusion patients (FHIR Patient) and how each maps to a MyPCP person
 * ("p:<id>" roster patient, "s:<name>|<dob>" schedule patient, or "f:<fhirId>" chart-only).
 */
export const fhirPatients = mysqlTable("fhirPatients", {
  fhirId: varchar("fhirId", { length: 128 }).primaryKey(),
  subjectKey: varchar("subjectKey", { length: 120 }).notNull(),
  patientId: int("patientId").references(() => patients.id),
  name: varchar("name", { length: 255 }),
  dob: varchar("dob", { length: 10 }),
  sex: mysqlEnum("sex", ["F", "M", "X"]),
  phone: varchar("phone", { length: 40 }),
  email: varchar("email", { length: 320 }),
  address: varchar("address", { length: 255 }),
  mrn: varchar("mrn", { length: 64 }),
  syncedAt: datetime("syncedAt").notNull(),
}, (t) => ({
  subjectIdx: index("fhirPatients_subject_idx").on(t.subjectKey),
  nameIdx: index("fhirPatients_name_idx").on(t.name),
}));

/**
 * A read-only copy of each chart item from Practice Fusion (one FHIR resource per row): the
 * readable line the Chart shows, plus the full resource (gzip, base64) for detail views.
 */
export const fhirResources = mysqlTable("fhirResources", {
  id: int("id").autoincrement().primaryKey(),
  resourceType: varchar("resourceType", { length: 40 }).notNull(),
  /** Chart grouping, e.g. "Condition", "Observation:laboratory". */
  section: varchar("section", { length: 60 }).notNull(),
  fhirId: varchar("fhirId", { length: 128 }).notNull(),
  patientFhirId: varchar("patientFhirId", { length: 128 }),
  subjectKey: varchar("subjectKey", { length: 120 }),
  title: varchar("title", { length: 255 }),
  value: varchar("value", { length: 255 }),
  status: varchar("status", { length: 40 }),
  date: varchar("date", { length: 10 }),
  code: varchar("code", { length: 80 }),
  raw: mediumtext("raw"),
  lastUpdated: datetime("lastUpdated"),
  syncedAt: datetime("syncedAt").notNull(),
}, (t) => ({
  oneResource: uniqueIndex("fhirResources_type_id_unique").on(t.resourceType, t.fhirId),
  subjectIdx: index("fhirResources_subject_idx").on(t.subjectKey, t.section, t.date),
  syncedIdx: index("fhirResources_synced_idx").on(t.syncedAt),
  sectionIdx: index("fhirResources_section_idx").on(t.section, t.subjectKey),
}));

/**
 * Program suggestions from diagnoses (shared/programRules.ts): a patient whose Practice Fusion problem
 * list qualifies them for CCM / BHI / RPM / APCM waits here until an approver (named people only)
 * approves (they're enrolled) or says not now (it stands until their qualifying diagnoses change).
 */
export const programSuggestions = mysqlTable("programSuggestions", {
  id: int("id").autoincrement().primaryKey(),
  subjectKey: varchar("subjectKey", { length: 120 }).notNull(),
  patientId: int("patientId").references(() => patients.id),
  name: varchar("name", { length: 255 }).notNull(),
  dob: varchar("dob", { length: 10 }),
  clinicId: int("clinicId").references(() => clinics.id),
  program: varchar("program", { length: 10 }).notNull(),
  /** pending | approved | rejected | withdrawn (no longer qualifies, or enrolled another way) */
  status: varchar("status", { length: 12 }).default("pending").notNull(),
  reason: varchar("reason", { length: 500 }).notNull(),
  diagnoses: json("diagnoses").$type<{ category: string; label: string; title: string; icd: string | null }[]>(),
  fingerprint: varchar("fingerprint", { length: 255 }).notNull(),
  lastVisit: varchar("lastVisit", { length: 10 }),
  decidedByUserId: int("decidedByUserId").references(() => users.id),
  decidedAt: datetime("decidedAt"),
  decisionNote: varchar("decisionNote", { length: 255 }),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  statusIdx: index("programSuggestions_status_idx").on(t.status, t.clinicId),
  subjectIdx: index("programSuggestions_subject_idx").on(t.subjectKey, t.program),
}));

/**
 * The latest smoking status and BMI from each Practice Fusion chart (kept up to date as the chart
 * copy loads), so testing rules don't have to search every observation.
 */
export const chartFacts = mysqlTable("chartFacts", {
  patientFhirId: varchar("patientFhirId", { length: 128 }).primaryKey(),
  smokingValue: varchar("smokingValue", { length: 160 }),
  smokingDate: varchar("smokingDate", { length: 10 }),
  bmiValue: varchar("bmiValue", { length: 60 }),
  bmiDate: varchar("bmiDate", { length: 10 }),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

/** Appointment requests from the mypcpdr.com booking wizard (the front desk calls to confirm). */
export const bookingRequests = mysqlTable("bookingRequests", {
  id: int("id").autoincrement().primaryKey(),
  receivedAt: datetime("receivedAt").notNull(),
  /** website | email (loaded from an earlier booking email) */
  source: varchar("source", { length: 20 }).notNull(),
  name: varchar("name", { length: 120 }).notNull(),
  phone: varchar("phone", { length: 30 }).notNull(),
  phoneKey: varchar("phoneKey", { length: 10 }),
  location: varchar("location", { length: 60 }),
  clinicId: int("clinicId").references(() => clinics.id),
  provider: varchar("provider", { length: 80 }),
  visitType: varchar("visitType", { length: 80 }),
  preferred: varchar("preferred", { length: 100 }),
  preferredDate: varchar("preferredDate", { length: 10 }),
  spanish: boolean("spanish").default(false).notNull(),
  status: mysqlEnum("status", ["new", "no_answer", "scheduled", "not_booked", "spam", "earlier"]).notNull(),
  attempts: int("attempts").default(0).notNull(),
  subjectKey: varchar("subjectKey", { length: 120 }),
  patientId: int("patientId").references(() => patients.id),
  patientName: varchar("patientName", { length: 255 }),
  taskId: int("taskId"),
  assignedUserId: int("assignedUserId").references(() => users.id),
  firstContactAt: datetime("firstContactAt"),
  /** When the "waited 15 minutes for a call" alert went out (it goes once). */
  waitAlertAt: datetime("waitAlertAt"),
  handledByUserId: int("handledByUserId").references(() => users.id),
  handledAt: datetime("handledAt"),
  note: text("note"),
  gmailId: varchar("gmailId", { length: 64 }).unique(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  statusIdx: index("bookingRequests_status_idx").on(t.status, t.receivedAt),
}));

/**
 * Patient forms library: agreements / consents the practice sends (wording pasted in by an admin,
 * per language). Editing bumps the version; every signature keeps the exact text that was signed.
 */
export const intakeDocuments = mysqlTable("intakeDocuments", {
  id: int("id").autoincrement().primaryKey(),
  title: json("title").$type<Record<string, string>>().notNull(),
  body: json("body").$type<Record<string, string>>().notNull(),
  version: int("version").default(1).notNull(),
  active: boolean("active").default(true).notNull(),
  sortOrder: int("sortOrder").default(0).notNull(),
  /** A consent MyPCP records (communications | ccm | bhi | apcm): the patient may agree or decline. */
  consentKind: varchar("consentKind", { length: 20 }),
  /** Open link for the website (mypcpcare.com/sign/<slug>): anyone can fill it in without a sent link. */
  publicSlug: varchar("publicSlug", { length: 40 }).unique(),
  /** Yes/No consent questions inside this form (ConsentChoice[]), e.g. texting, CCM, APCM, BHI, RPM. */
  choices: json("choices").$type<{ kind: string; title: Record<string, string>; body: Record<string, string> }[]>(),
  updatedByUserId: int("updatedByUserId").references(() => users.id),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
});

/** Forms sent to one patient: a private link (DOB-checked) that they fill in and sign. */
export const intakePackets = mysqlTable("intakePackets", {
  id: int("id").autoincrement().primaryKey(),
  /** SHA-256 of the link token (the token itself is only kept sealed, for "copy link"). */
  tokenHash: varchar("tokenHash", { length: 64 }).notNull().unique(),
  tokenSealed: text("tokenSealed").notNull(),
  subjectKey: varchar("subjectKey", { length: 120 }),
  patientId: int("patientId").references(() => patients.id),
  name: varchar("name", { length: 255 }).notNull(),
  /** YYYY-MM-DD; the patient must enter it to open the forms. */
  dob: varchar("dob", { length: 10 }).notNull(),
  phone: varchar("phone", { length: 30 }),
  email: varchar("email", { length: 320 }),
  language: varchar("language", { length: 2 }).default("en").notNull(),
  /** "medical_intake" and/or "doc:<intakeDocuments.id>", in order. */
  forms: json("forms").$type<string[]>().notNull(),
  clinicId: int("clinicId").references(() => clinics.id),
  status: mysqlEnum("status", ["waiting", "opened", "in_progress", "completed", "filed", "cancelled"]).default("waiting").notNull(),
  /** email | text | link */
  sentVia: varchar("sentVia", { length: 10 }),
  sentAt: datetime("sentAt"),
  sendCount: int("sendCount").default(0).notNull(),
  openedAt: datetime("openedAt"),
  completedAt: datetime("completedAt"),
  expiresAt: datetime("expiresAt").notNull(),
  failedDobAttempts: int("failedDobAttempts").default(0).notNull(),
  lockedUntil: datetime("lockedUntil"),
  /** Questionnaire answers by form key (saved as the patient goes). */
  answers: json("answers").$type<Record<string, Record<string, unknown>>>(),
  taskId: int("taskId"),
  bookingRequestId: int("bookingRequestId"),
  /** staff (a link staff sent) | website (filled in from an open link on the website) */
  source: varchar("source", { length: 10 }).default("staff").notNull(),
  filedAt: datetime("filedAt"),
  filedByUserId: int("filedByUserId").references(() => users.id),
  createdByUserId: int("createdByUserId").references(() => users.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  statusIdx: index("intakePackets_status_idx").on(t.status, t.createdAt),
  subjectIdx: index("intakePackets_subject_idx").on(t.subjectKey),
}));

/** One signed form in a packet: who signed, how, when, from where, and the exact text (hashed). */
export const intakeSignatures = mysqlTable("intakeSignatures", {
  id: int("id").autoincrement().primaryKey(),
  packetId: int("packetId").notNull().references(() => intakePackets.id),
  formKey: varchar("formKey", { length: 40 }).notNull(),
  formTitle: varchar("formTitle", { length: 255 }).notNull(),
  language: varchar("language", { length: 2 }).notNull(),
  formVersion: int("formVersion").notNull(),
  /** What was signed: the agreement text, or the questionnaire answers + attestation (JSON). */
  snapshot: mediumtext("snapshot").notNull(),
  textHash: varchar("textHash", { length: 64 }).notNull(),
  signerName: varchar("signerName", { length: 160 }).notNull(),
  /** self | spouse | child | parent | caregiver | guardian | other */
  signerRelation: varchar("signerRelation", { length: 20 }).notNull(),
  /** Someone else answering for the patient on an agreement: their legal authority (poa | guardian | parent_minor | other). */
  signerAuthority: varchar("signerAuthority", { length: 20 }),
  authorityNote: varchar("authorityNote", { length: 160 }),
  /** signed | declined (only consents can be declined) */
  decision: varchar("decision", { length: 10 }).default("signed").notNull(),
  /** The consent this records, as the form was set up when signed (communications | ccm | apcm | bhi | rpm). */
  consentKind: varchar("consentKind", { length: 20 }),
  /** Answers to the form's Yes/No consent questions, by kind ({ ccm: "yes", rpm: "no", … }). */
  choices: json("choices").$type<Record<string, "yes" | "no">>(),
  /** typed | drawn */
  method: varchar("method", { length: 10 }).notNull(),
  signatureFileId: int("signatureFileId"),
  signedAt: datetime("signedAt").notNull(),
  ip: varchar("ip", { length: 64 }),
  userAgent: varchar("userAgent", { length: 255 }),
  /** SHA-256 over everything above: changes if any of it is altered. */
  docHash: varchar("docHash", { length: 64 }).notNull(),
}, (t) => ({
  packetFormUnique: uniqueIndex("intakeSignatures_packet_form_unique").on(t.packetId, t.formKey),
}));

/** Photos (insurance card, ID) and drawn signatures, base64. */
export const intakeFiles = mysqlTable("intakeFiles", {
  id: int("id").autoincrement().primaryKey(),
  packetId: int("packetId").notNull().references(() => intakePackets.id),
  /** insurance_front | insurance_back | photo_id | signature */
  kind: varchar("kind", { length: 30 }).notNull(),
  mime: varchar("mime", { length: 40 }).notNull(),
  data: mediumtext("data").notNull(),
  size: int("size").notNull(),
  sha256: varchar("sha256", { length: 64 }).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  packetIdx: index("intakeFiles_packet_idx").on(t.packetId),
}));

/**
 * A patient said Yes to a program (CCM / APCM / BHI / RPM) on a consent form. Enrolled automatically as
 * soon as they're on the roster and their diagnoses on file qualify; until then it waits (re-checked
 * on a schedule). A later No cancels it.
 */
export const consentEnrollments = mysqlTable("consentEnrollments", {
  id: int("id").autoincrement().primaryKey(),
  subjectKey: varchar("subjectKey", { length: 120 }),
  patientId: int("patientId").references(() => patients.id),
  /** From the form, to find them on the roster later. */
  name: varchar("name", { length: 255 }).notNull(),
  dob: varchar("dob", { length: 10 }),
  program: varchar("program", { length: 10 }).notNull(),
  /** waiting | enrolled | cancelled */
  status: varchar("status", { length: 12 }).default("waiting").notNull(),
  packetId: int("packetId").references(() => intakePackets.id),
  consentedAt: datetime("consentedAt").notNull(),
  enrolledAt: datetime("enrolledAt"),
  lastCheckedAt: datetime("lastCheckedAt"),
  /** Why it's still waiting ("Needs 2 or more chronic conditions on file"), or what happened. */
  note: varchar("note", { length: 255 }),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  statusIdx: index("consentEnrollments_status_idx").on(t.status),
  subjectIdx: index("consentEnrollments_subject_idx").on(t.subjectKey),
}));

/** Audit trail for a packet (sent, opened, date-of-birth checks, signed, filed…). */
export const intakeEvents = mysqlTable("intakeEvents", {
  id: int("id").autoincrement().primaryKey(),
  packetId: int("packetId").notNull().references(() => intakePackets.id),
  at: datetime("at").notNull(),
  type: varchar("type", { length: 30 }).notNull(),
  userId: int("userId").references(() => users.id),
  ip: varchar("ip", { length: 64 }),
  userAgent: varchar("userAgent", { length: 255 }),
  detail: varchar("detail", { length: 255 }),
}, (t) => ({
  packetIdx: index("intakeEvents_packet_idx").on(t.packetId, t.at),
}));

/**
 * Documents (our own DocuSign): a PDF with boxes placed on it, filled in by whoever prepares it and then
 * signed by teammates. The PDFs themselves live in the document store (private S3 bucket); this row holds
 * where they are, the boxes, and who has signed.
 */
export const documents = mysqlTable("documents", {
  id: int("id").autoincrement().primaryKey(),
  title: varchar("title", { length: 255 }).notNull(),
  isTemplate: boolean("isTemplate").default(false).notNull(),
  templateId: int("templateId"),
  /** draft | signing | completed | cancelled */
  status: varchar("status", { length: 12 }).default("draft").notNull(),
  fileKey: varchar("fileKey", { length: 255 }),
  fileName: varchar("fileName", { length: 255 }),
  fileSize: int("fileSize"),
  fileSha256: varchar("fileSha256", { length: 64 }),
  pages: json("pages").$type<{ w: number; h: number; rotate: number }[]>(),
  fields: json("fields").$type<unknown[]>(),
  finalKey: varchar("finalKey", { length: 255 }),
  finalSha256: varchar("finalSha256", { length: 64 }),
  subjectKey: varchar("subjectKey", { length: 120 }),
  patientId: int("patientId").references(() => patients.id),
  clinicId: int("clinicId").references(() => clinics.id),
  message: varchar("message", { length: 1000 }),
  /** Sent to the patient to fill and sign on their phone (in a patient forms link): waiting | signed. */
  patientStatus: varchar("patientStatus", { length: 12 }),
  /** The patient forms link (intakePackets.id) it went out in. */
  patientPacketId: int("patientPacketId"),
  patientSignedAt: datetime("patientSignedAt"),
  /** The name the patient (or their representative) signed with. */
  patientSignerName: varchar("patientSignerName", { length: 160 }),
  createdByUserId: int("createdByUserId").notNull().references(() => users.id),
  updatedByUserId: int("updatedByUserId").references(() => users.id),
  sentAt: datetime("sentAt"),
  completedAt: datetime("completedAt"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  statusIdx: index("documents_status_idx").on(t.status, t.updatedAt),
  creatorIdx: index("documents_creator_idx").on(t.createdByUserId, t.status),
  subjectIdx: index("documents_subject_idx").on(t.subjectKey),
}));

/** Teammates asked to sign a document. */
export const documentSigners = mysqlTable("documentSigners", {
  id: int("id").autoincrement().primaryKey(),
  documentId: int("documentId").notNull().references(() => documents.id),
  userId: int("userId").notNull().references(() => users.id),
  sortOrder: int("sortOrder").default(0).notNull(),
  /** pending | signed */
  status: varchar("status", { length: 10 }).default("pending").notNull(),
  taskId: int("taskId"),
  signedAt: datetime("signedAt"),
  ip: varchar("ip", { length: 64 }),
  userAgent: varchar("userAgent", { length: 255 }),
}, (t) => ({
  userIdx: index("documentSigners_user_idx").on(t.userId, t.status),
  docIdx: index("documentSigners_doc_idx").on(t.documentId),
}));

/** A signature or initials stamped into a document box (PNG), with who / when / from where. */
export const documentSignatures = mysqlTable("documentSignatures", {
  id: int("id").autoincrement().primaryKey(),
  documentId: int("documentId").notNull().references(() => documents.id),
  fieldId: varchar("fieldId", { length: 40 }).notNull(),
  /** The staff member who signed; null when the patient signed through their forms link (see signerName). */
  userId: int("userId").references(() => users.id),
  /** Who signed when it isn't a staff account (the patient, or their representative). */
  signerName: varchar("signerName", { length: 160 }),
  kind: varchar("kind", { length: 10 }).notNull(),
  /** The signature picture (base64 PNG); empty when the patient typed their name instead of drawing. */
  png: mediumtext("png").notNull(),
  sha256: varchar("sha256", { length: 64 }).notNull(),
  /** A provider's stored signature applied by staff (userId) with the provider's approval. */
  onBehalfOfUserId: int("onBehalfOfUserId").references(() => users.id),
  /** in_person | phone | text | other */
  approvalMethod: varchar("approvalMethod", { length: 20 }),
  approvalNote: varchar("approvalNote", { length: 255 }),
  signedAt: datetime("signedAt").notNull(),
  ip: varchar("ip", { length: 64 }),
  userAgent: varchar("userAgent", { length: 255 }),
}, (t) => ({
  docIdx: index("documentSignatures_doc_idx").on(t.documentId),
}));

/** Audit trail for a document (uploaded, sent, viewed, signed, completed, downloaded…). */
export const documentEvents = mysqlTable("documentEvents", {
  id: int("id").autoincrement().primaryKey(),
  documentId: int("documentId").notNull().references(() => documents.id),
  at: datetime("at").notNull(),
  type: varchar("type", { length: 30 }).notNull(),
  userId: int("userId").references(() => users.id),
  ip: varchar("ip", { length: 64 }),
  userAgent: varchar("userAgent", { length: 255 }),
  detail: varchar("detail", { length: 255 }),
}, (t) => ({
  docIdx: index("documentEvents_doc_idx").on(t.documentId, t.at),
}));

/**
 * Providers' signatures that chosen staff may apply to administrative documents after the provider
 * approves (never for Medicare orders, prescriptions or medical-record entries). Admins add them;
 * each provider can replace their own.
 */
export const providerSignatures = mysqlTable("providerSignatures", {
  providerUserId: int("providerUserId").primaryKey().references(() => users.id),
  signaturePng: mediumtext("signaturePng"),
  initialsPng: mediumtext("initialsPng"),
  /** Staff may use it (the provider or an admin can switch it off any time). */
  enabled: boolean("enabled").default(true).notNull(),
  updatedByUserId: int("updatedByUserId").references(() => users.id),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

/** Who may apply a provider's signature (each provider, or an admin, picks). */
export const providerSignatureDelegates = mysqlTable("providerSignatureDelegates", {
  id: int("id").autoincrement().primaryKey(),
  providerUserId: int("providerUserId").notNull().references(() => users.id),
  delegateUserId: int("delegateUserId").notNull().references(() => users.id),
  createdByUserId: int("createdByUserId").references(() => users.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  pairUnique: uniqueIndex("providerSignatureDelegates_pair_unique").on(t.providerUserId, t.delegateUserId),
  delegateIdx: index("providerSignatureDelegates_delegate_idx").on(t.delegateUserId),
}));

/** Each person's saved signature and initials (drawn once, reused with one tap). */
export const userSignatures = mysqlTable("userSignatures", {
  userId: int("userId").primaryKey().references(() => users.id),
  signaturePng: mediumtext("signaturePng"),
  initialsPng: mediumtext("initialsPng"),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

/** A patient's insurance as MyPCP knows it (for eligibility checks): Availity payer + member ID. */
export const coverageOnFile = mysqlTable("coverageOnFile", {
  subjectKey: varchar("subjectKey", { length: 120 }).primaryKey(),
  patientId: int("patientId").references(() => patients.id),
  /** Availity payer ID (from Availity's payer list). */
  payerId: varchar("payerId", { length: 40 }).notNull(),
  payerName: varchar("payerName", { length: 160 }),
  memberId: varchar("memberId", { length: 60 }).notNull(),
  groupNumber: varchar("groupNumber", { length: 60 }),
  /** manual | check */
  source: varchar("source", { length: 20 }).notNull(),
  updatedByUserId: int("updatedByUserId").references(() => users.id),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

/** Eligibility checks sent to Availity (by staff, or the nightly check of the next day's schedule). */
export const eligibilityChecks = mysqlTable("eligibilityChecks", {
  id: int("id").autoincrement().primaryKey(),
  subjectKey: varchar("subjectKey", { length: 120 }).notNull(),
  patientId: int("patientId").references(() => patients.id),
  patientName: varchar("patientName", { length: 255 }),
  payerId: varchar("payerId", { length: 40 }).notNull(),
  payerName: varchar("payerName", { length: 160 }),
  memberId: varchar("memberId", { length: 60 }).notNull(),
  /** Date of service asked about (YYYY-MM-DD). */
  asOfDate: varchar("asOfDate", { length: 10 }).notNull(),
  /** manual | nightly */
  trigger: varchar("trigger", { length: 10 }).notNull(),
  /** demo | production */
  mode: varchar("mode", { length: 12 }).notNull(),
  clinicId: int("clinicId").references(() => clinics.id),
  availityId: varchar("availityId", { length: 64 }),
  status: mysqlEnum("status", ["pending", "complete", "error"]).default("pending").notNull(),
  statusCode: varchar("statusCode", { length: 4 }),
  /** CoverageSummary (shared/eligibility.ts). */
  summary: json("summary"),
  /** Availity's full answer, gzip + base64. */
  raw: mediumtext("raw"),
  error: varchar("error", { length: 500 }),
  requestedByUserId: int("requestedByUserId").references(() => users.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  subjectIdx: index("eligibilityChecks_subject_idx").on(t.subjectKey, t.createdAt),
  dateIdx: index("eligibilityChecks_date_idx").on(t.asOfDate, t.trigger),
  pendingIdx: index("eligibilityChecks_status_idx").on(t.status, t.createdAt),
}));

/** Practice knowledge base (SOPs / workflows). */
export const playbooks = mysqlTable("playbooks", {
  id: int("id").autoincrement().primaryKey(),
  slug: varchar("slug", { length: 120 }).notNull().unique(),
  title: varchar("title", { length: 255 }).notNull(),
  category: varchar("category", { length: 80 }).notNull(),
  description: text("description"),
  ownerUserId: int("ownerUserId").references(() => users.id),
  currentVersion: int("currentVersion").default(1).notNull(),
  archived: boolean("archived").default(false).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

export type Playbook = typeof playbooks.$inferSelect;

export const playbookVersions = mysqlTable("playbookVersions", {
  id: int("id").autoincrement().primaryKey(),
  playbookId: int("playbookId").references(() => playbooks.id).notNull(),
  version: int("version").notNull(),
  steps: json("steps").$type<{ title: string; detail: string }[]>().notNull(),
  changeNote: varchar("changeNote", { length: 255 }),
  createdByUserId: int("createdByUserId").references(() => users.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  playbookIdx: index("playbookVersions_playbook_idx").on(t.playbookId),
}));

// ---------------------------------------------------------------------------
// Square payments (added 2026-09-30). Square is the source of truth for the money; MyPCP adds who
// the patient is, what the payment was for, and which office took it. Square doesn't sign a BAA,
// so nothing clinical is sent to Square: the reason for a payment stays here.
// ---------------------------------------------------------------------------

/** Square customers (the payer as Square knows them), and the patient MyPCP matched them to. */
export const squareCustomers = mysqlTable("squareCustomers", {
  id: varchar("id", { length: 64 }).primaryKey(),
  givenName: varchar("givenName", { length: 120 }),
  familyName: varchar("familyName", { length: 120 }),
  phone: varchar("phone", { length: 40 }),
  email: varchar("email", { length: 320 }),
  subjectKey: varchar("subjectKey", { length: 120 }),
  patientName: varchar("patientName", { length: 255 }),
  /** phone | email | manual */
  matchedBy: varchar("matchedBy", { length: 12 }),
  /** A likely patient by name only: shown for one-tap confirmation, never linked automatically. */
  suggestKey: varchar("suggestKey", { length: 120 }),
  suggestName: varchar("suggestName", { length: 255 }),
  syncedAt: datetime("syncedAt").notNull(),
}, (t) => ({
  subjectIdx: index("squareCustomers_subject_idx").on(t.subjectKey),
}));

export const squarePayments = mysqlTable("squarePayments", {
  id: varchar("id", { length: 64 }).primaryKey(),
  /** When Square took the payment. */
  createdAt: datetime("createdAt").notNull(),
  updatedAtSq: datetime("updatedAtSq"),
  /** COMPLETED | APPROVED | PENDING | CANCELED | FAILED */
  status: varchar("status", { length: 20 }).notNull(),
  /** CARD | CASH | WALLET | EXTERNAL | BANK_ACCOUNT | … */
  sourceType: varchar("sourceType", { length: 30 }),
  amountCents: int("amountCents").notNull().default(0),
  tipCents: int("tipCents").notNull().default(0),
  totalCents: int("totalCents").notNull().default(0),
  refundedCents: int("refundedCents").notNull().default(0),
  feeCents: int("feeCents").notNull().default(0),
  cardBrand: varchar("cardBrand", { length: 30 }),
  cardLast4: varchar("cardLast4", { length: 4 }),
  customerId: varchar("customerId", { length: 64 }),
  orderId: varchar("orderId", { length: 64 }),
  locationId: varchar("locationId", { length: 64 }),
  deviceId: varchar("deviceId", { length: 64 }),
  deviceName: varchar("deviceName", { length: 120 }),
  teamMemberId: varchar("teamMemberId", { length: 64 }),
  /** What was rung up in Square (item names), for sorting. */
  items: varchar("items", { length: 500 }),
  /** Square's note on the payment. */
  note: varchar("note", { length: 500 }),
  receiptUrl: varchar("receiptUrl", { length: 500 }),
  receiptNumber: varchar("receiptNumber", { length: 20 }),
  category: varchar("category", { length: 20 }),
  /** auto | request | manual */
  categorySource: varchar("categorySource", { length: 10 }),
  subjectKey: varchar("subjectKey", { length: 120 }),
  patientId: int("patientId").references(() => patients.id),
  patientName: varchar("patientName", { length: 255 }),
  /** customer | request | manual */
  matchSource: varchar("matchSource", { length: 10 }),
  clinicId: int("clinicId").references(() => clinics.id),
  /** request | device | patient | manual */
  clinicSource: varchar("clinicSource", { length: 10 }),
  requestId: int("requestId"),
  /** Staff's own note (MyPCP only). */
  memo: varchar("memo", { length: 500 }),
  linkedByUserId: int("linkedByUserId").references(() => users.id),
  linkedAt: datetime("linkedAt"),
  syncedAt: datetime("syncedAt").notNull(),
}, (t) => ({
  createdIdx: index("squarePayments_created_idx").on(t.createdAt),
  subjectIdx: index("squarePayments_subject_idx").on(t.subjectKey, t.createdAt),
  customerIdx: index("squarePayments_customer_idx").on(t.customerId),
  orderIdx: index("squarePayments_order_idx").on(t.orderId),
  clinicIdx: index("squarePayments_clinic_idx").on(t.clinicId, t.createdAt),
  deviceIdx: index("squarePayments_device_idx").on(t.deviceId),
}));

export const squareRefunds = mysqlTable("squareRefunds", {
  id: varchar("id", { length: 64 }).primaryKey(),
  paymentId: varchar("paymentId", { length: 64 }).notNull(),
  /** PENDING | COMPLETED | REJECTED | FAILED */
  status: varchar("status", { length: 20 }).notNull(),
  amountCents: int("amountCents").notNull().default(0),
  reason: varchar("reason", { length: 255 }),
  createdAt: datetime("createdAt").notNull(),
  syncedAt: datetime("syncedAt").notNull(),
}, (t) => ({
  paymentIdx: index("squareRefunds_payment_idx").on(t.paymentId),
  createdIdx: index("squareRefunds_created_idx").on(t.createdAt),
}));

/** Payment links and Square Terminal charges started from MyPCP. */
export const squareRequests = mysqlTable("squareRequests", {
  id: int("id").autoincrement().primaryKey(),
  kind: mysqlEnum("kind", ["link", "terminal"]).notNull(),
  /** Square's payment-link id or Terminal checkout id. */
  squareId: varchar("squareId", { length: 64 }),
  orderId: varchar("orderId", { length: 64 }),
  url: varchar("url", { length: 500 }),
  amountCents: int("amountCents").notNull(),
  category: varchar("category", { length: 20 }).notNull(),
  /** What it's for (MyPCP only, never sent to Square). */
  purpose: varchar("purpose", { length: 255 }),
  subjectKey: varchar("subjectKey", { length: 120 }),
  patientId: int("patientId").references(() => patients.id),
  patientName: varchar("patientName", { length: 255 }),
  clinicId: int("clinicId").references(() => clinics.id),
  deviceId: varchar("deviceId", { length: 64 }),
  /** open | paid | canceled | failed */
  status: varchar("status", { length: 12 }).notNull().default("open"),
  squareStatus: varchar("squareStatus", { length: 24 }),
  paymentId: varchar("paymentId", { length: 64 }),
  /** text | email | copy */
  sentVia: varchar("sentVia", { length: 8 }),
  sentTo: varchar("sentTo", { length: 64 }),
  createdByUserId: int("createdByUserId").references(() => users.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  paidAt: datetime("paidAt"),
}, (t) => ({
  subjectIdx: index("squareRequests_subject_idx").on(t.subjectKey, t.createdAt),
  statusIdx: index("squareRequests_status_idx").on(t.status, t.createdAt),
  orderIdx: index("squareRequests_order_idx").on(t.orderId),
  squareIdx: index("squareRequests_square_idx").on(t.squareId),
}));

/**
 * A provider's team (added 2026-09-30): the people who work with that provider (their MAs etc.).
 * Patient emails for the provider's patients go to the team's shared queue ("team:<providerId>"),
 * and the provider's own login is always on the team. A provider with no members set up keeps the
 * old routing (care coordinator → front desk).
 */
export const providerTeamMembers = mysqlTable("providerTeamMembers", {
  id: int("id").autoincrement().primaryKey(),
  providerId: int("providerId").notNull().references(() => providers.id),
  userId: int("userId").notNull().references(() => users.id),
  createdByUserId: int("createdByUserId").references(() => users.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  pairUnique: uniqueIndex("providerTeamMembers_pair_unique").on(t.providerId, t.userId),
  userIdx: index("providerTeamMembers_user_idx").on(t.userId),
}));

/**
 * Files staff put in a patient's folder (added 2026-09-30): scans, insurance card / ID photos, outside
 * records. The bytes live in the private documents bucket (documents/patient-files/…); removing a file
 * hides it (kept for the record).
 */
export const patientFiles = mysqlTable("patientFiles", {
  id: int("id").autoincrement().primaryKey(),
  subjectKey: varchar("subjectKey", { length: 120 }).notNull(),
  patientId: int("patientId").references(() => patients.id),
  clinicId: int("clinicId").references(() => clinics.id),
  fileType: varchar("fileType", { length: 24 }).notNull(),
  title: varchar("title", { length: 255 }).notNull(),
  note: varchar("note", { length: 500 }),
  storageKey: varchar("storageKey", { length: 200 }).notNull(),
  fileName: varchar("fileName", { length: 255 }),
  mimeType: varchar("mimeType", { length: 80 }).notNull(),
  sizeBytes: int("sizeBytes"),
  /** uploading | ready */
  status: varchar("status", { length: 12 }).notNull().default("uploading"),
  uploadedByUserId: int("uploadedByUserId").references(() => users.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  removedAt: datetime("removedAt"),
  removedByUserId: int("removedByUserId").references(() => users.id),
}, (t) => ({
  subjectIdx: index("patientFiles_subject_idx").on(t.subjectKey, t.createdAt),
  patientIdx: index("patientFiles_patient_idx").on(t.patientId),
}));

/**
 * The condition library as the providers approved it: one row per condition (handout EN/ES, CCM-call
 * talking points, care-plan template). No row = the built-in draft (shared/conditionLibrary). Any edit
 * returns it to draft; approving stamps who and when and keeps a copy in conditionContentHistory.
 */
export const conditionContent = mysqlTable("conditionContent", {
  id: int("id").autoincrement().primaryKey(),
  conditionKey: varchar("conditionKey", { length: 40 }).notNull().unique(),
  content: json("content").notNull(),
  /** draft | approved */
  status: varchar("status", { length: 12 }).notNull().default("draft"),
  version: int("version").notNull().default(1),
  approvedByUserId: int("approvedByUserId").references(() => users.id),
  approvedByName: varchar("approvedByName", { length: 255 }),
  approvedAt: datetime("approvedAt"),
  updatedByUserId: int("updatedByUserId").references(() => users.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

/** Every approved version of a condition's content (what patients were given at the time). */
export const conditionContentHistory = mysqlTable("conditionContentHistory", {
  id: int("id").autoincrement().primaryKey(),
  conditionKey: varchar("conditionKey", { length: 40 }).notNull(),
  version: int("version").notNull(),
  content: json("content").notNull(),
  approvedByUserId: int("approvedByUserId").references(() => users.id),
  approvedByName: varchar("approvedByName", { length: 255 }),
  approvedAt: datetime("approvedAt").notNull(),
}, (t) => ({
  keyIdx: index("conditionContentHistory_key_idx").on(t.conditionKey, t.version),
}));

/**
 * A CCM patient's comprehensive care plan (one living plan per roster patient). Built from the
 * approved condition templates, individualized by the care team, signed by a provider. Edits after
 * signing raise `version` above `signedVersion` ("changed since signed").
 */
export const patientCarePlans = mysqlTable("patientCarePlans", {
  id: int("id").autoincrement().primaryKey(),
  patientId: int("patientId").references(() => patients.id).notNull().unique(),
  problems: json("problems").notNull(),
  general: json("general").notNull(),
  version: int("version").notNull().default(1),
  signedVersion: int("signedVersion"),
  signedByUserId: int("signedByUserId").references(() => users.id),
  signedByName: varchar("signedByName", { length: 255 }),
  signedAt: datetime("signedAt"),
  lastReviewedAt: datetime("lastReviewedAt"),
  lastReviewedByUserId: int("lastReviewedByUserId").references(() => users.id),
  lastReviewedMonth: varchar("lastReviewedMonth", { length: 7 }),
  createdByUserId: int("createdByUserId").references(() => users.id),
  updatedByUserId: int("updatedByUserId").references(() => users.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

/** Signed copies of each care plan (the record of what the provider signed, and when). */
export const patientCarePlanSignatures = mysqlTable("patientCarePlanSignatures", {
  id: int("id").autoincrement().primaryKey(),
  planId: int("planId").references(() => patientCarePlans.id).notNull(),
  patientId: int("patientId").references(() => patients.id).notNull(),
  version: int("version").notNull(),
  snapshot: json("snapshot").notNull(),
  signedByUserId: int("signedByUserId").references(() => users.id).notNull(),
  signedByName: varchar("signedByName", { length: 255 }).notNull(),
  signedAt: datetime("signedAt").notNull(),
}, (t) => ({
  planIdx: index("patientCarePlanSignatures_plan_idx").on(t.planId),
}));

/**
 * Education given to a patient: handouts sent (text / email / link), printed, or covered on a CCM
 * call. A sent set opens at /learn/s/<code> (the code names no condition).
 */
export const educationSends = mysqlTable("educationSends", {
  id: int("id").autoincrement().primaryKey(),
  code: varchar("code", { length: 16 }).unique(),
  subjectKey: varchar("subjectKey", { length: 120 }).notNull(),
  patientId: int("patientId").references(() => patients.id),
  conditionKeys: json("conditionKeys").$type<string[]>().notNull(),
  versions: json("versions").$type<Record<string, number>>(),
  language: varchar("language", { length: 5 }).notNull().default("en"),
  /** text | email | link | print | call */
  channel: varchar("channel", { length: 8 }).notNull(),
  ccmTaskId: int("ccmTaskId").references(() => ccmTasks.id),
  sentByUserId: int("sentByUserId").references(() => users.id),
  openedAt: datetime("openedAt"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  subjectIdx: index("educationSends_subject_idx").on(t.subjectKey, t.createdAt),
}));

/**
 * Staff "usual week" submissions. The first one (kind "first") applies right away; after that each
 * change (kind "change") is pending until the office manager / time-off approver approves it.
 */
export const scheduleRequests = mysqlTable("scheduleRequests", {
  id: int("id").autoincrement().primaryKey(),
  userId: int("userId").references(() => users.id).notNull(),
  pattern: json("pattern").notNull(),
  effectiveFrom: varchar("effectiveFrom", { length: 10 }).notNull(),
  /** first | change */
  kind: varchar("kind", { length: 8 }).notNull(),
  /** applied (first) | pending | approved | denied | cancelled */
  status: varchar("status", { length: 10 }).notNull(),
  note: varchar("note", { length: 500 }),
  approverUserId: int("approverUserId").references(() => users.id),
  managerNote: varchar("managerNote", { length: 500 }),
  decidedByUserId: int("decidedByUserId").references(() => users.id),
  decidedAt: datetime("decidedAt"),
  shiftsRemoved: int("shiftsRemoved"),
  shiftsAdded: int("shiftsAdded"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  userIdx: index("scheduleRequests_user_idx").on(t.userId, t.createdAt),
  statusIdx: index("scheduleRequests_status_idx").on(t.status),
}));

/**
 * Internal messaging (2026-10-02). A conversation is a direct message (dm), a group, a conversation
 * about a patient (patient), or a built-in channel: everyone, a clinic's staff (clinic), or a
 * provider's team (team). Built-in channels' members are worked out from Workforce / provider teams;
 * chatMembers then only keeps each person's read position there.
 */
export const chatConversations = mysqlTable("chatConversations", {
  id: int("id").autoincrement().primaryKey(),
  /** dm | group | patient | everyone | clinic | team */
  kind: varchar("kind", { length: 10 }).notNull(),
  title: varchar("title", { length: 160 }),
  /** One conversation per key: "dm:<smaller user id>:<larger user id>", "everyone", "clinic:<id>", "team:<providerId>".
   *  Null for groups and conversations about a patient. */
  uniqueKey: varchar("uniqueKey", { length: 40 }).unique(),
  clinicId: int("clinicId").references(() => clinics.id),
  providerId: int("providerId").references(() => providers.id),
  subjectKey: varchar("subjectKey", { length: 120 }),
  patientId: int("patientId").references(() => patients.id),
  createdByUserId: int("createdByUserId").references(() => users.id),
  lastMessageAt: datetime("lastMessageAt"),
  /** Announcements only: just admins / office managers post (everyone can react and mark "I read this"). */
  postingRestricted: boolean("postingRestricted").default(false).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  kindIdx: index("chatConversations_kind_idx").on(t.kind),
  subjectIdx: index("chatConversations_subject_idx").on(t.subjectKey),
}));

export const chatMembers = mysqlTable("chatMembers", {
  id: int("id").autoincrement().primaryKey(),
  conversationId: int("conversationId").references(() => chatConversations.id).notNull(),
  userId: int("userId").references(() => users.id).notNull(),
  /** When they last opened it. Null = never opened: unread counts from createdAt. */
  lastReadAt: datetime("lastReadAt"),
  /** The newest message they've seen (unread = anything after it; read receipts). Times are only to the second. */
  lastReadMessageId: int("lastReadMessageId"),
  /** Left a group / patient conversation (kept for history). */
  leftAt: datetime("leftAt"),
  /** Muted: only @mentions of them count as unread / pop up. */
  muted: boolean("muted").default(false).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  pairIdx: uniqueIndex("chatMembers_pair_unique").on(t.conversationId, t.userId),
  userIdx: index("chatMembers_user_idx").on(t.userId),
}));

export const chatMessages = mysqlTable("chatMessages", {
  id: int("id").autoincrement().primaryKey(),
  conversationId: int("conversationId").references(() => chatConversations.id).notNull(),
  userId: int("userId").references(() => users.id).notNull(),
  body: text("body").notNull(),
  /** text, or flow (posted by Patient Flow: "James S. is roomed, ready for the provider"). */
  kind: varchar("kind", { length: 10 }).default("text").notNull(),
  /** A patient the message is about (shown as a link to their Patient 360). */
  subjectKey: varchar("subjectKey", { length: 120 }),
  patientId: int("patientId").references(() => patients.id),
  patientName: varchar("patientName", { length: 255 }),
  /** The task made from this message. */
  taskId: int("taskId"),
  /** A reply to another message in the same conversation (shown quoted above it). */
  replyToId: int("replyToId"),
  /** Last edited by its sender (earlier wording kept in chatMessageEdits). */
  editedAt: datetime("editedAt"),
  pinnedAt: datetime("pinnedAt"),
  pinnedByUserId: int("pinnedByUserId").references(() => users.id),
  /** Must read: everyone is asked to tap "I read this" (chatAcks). */
  requiresAck: boolean("requiresAck").default(false).notNull(),
  deletedAt: datetime("deletedAt"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  convIdx: index("chatMessages_conv_idx").on(t.conversationId, t.id),
}));

/** Files sent in Messages (PDFs, photos), in the private documents bucket. A copy can be filed in a patient's folder. */
export const chatAttachments = mysqlTable("chatAttachments", {
  id: int("id").autoincrement().primaryKey(),
  conversationId: int("conversationId").references(() => chatConversations.id).notNull(),
  /** Null until the message is sent. */
  messageId: int("messageId").references(() => chatMessages.id),
  storageKey: varchar("storageKey", { length: 200 }).notNull(),
  fileName: varchar("fileName", { length: 255 }).notNull(),
  mimeType: varchar("mimeType", { length: 80 }).notNull(),
  sizeBytes: int("sizeBytes").notNull(),
  /** uploading | ready */
  status: varchar("status", { length: 12 }).default("uploading").notNull(),
  uploadedByUserId: int("uploadedByUserId").references(() => users.id).notNull(),
  /** The patient-folder copy, once filed. */
  savedFileId: int("savedFileId").references(() => patientFiles.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  messageIdx: index("chatAttachments_message_idx").on(t.messageId),
}));

/** "I read this" on a must-read message. */
export const chatAcks = mysqlTable("chatAcks", {
  id: int("id").autoincrement().primaryKey(),
  messageId: int("messageId").references(() => chatMessages.id).notNull(),
  userId: int("userId").references(() => users.id).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  pairIdx: uniqueIndex("chatAcks_pair_unique").on(t.messageId, t.userId),
}));

/** A message's wording before each edit (kept for the record). */
export const chatMessageEdits = mysqlTable("chatMessageEdits", {
  id: int("id").autoincrement().primaryKey(),
  messageId: int("messageId").references(() => chatMessages.id).notNull(),
  previousBody: text("previousBody").notNull(),
  editedAt: datetime("editedAt").notNull(),
}, (t) => ({
  messageIdx: index("chatMessageEdits_message_idx").on(t.messageId),
}));

/**
 * Injections given in the office (2026-10-02), logged by staff for the providers' daily reports.
 * seriesNumber is the patient's Nth injection of that kind ("WL #11"), filled in automatically.
 */
export const injections = mysqlTable("injections", {
  id: int("id").autoincrement().primaryKey(),
  subjectKey: varchar("subjectKey", { length: 120 }).notNull(),
  patientId: int("patientId").references(() => patients.id),
  patientName: varchar("patientName", { length: 255 }).notNull(),
  dob: varchar("dob", { length: 10 }),
  clinicId: int("clinicId").references(() => clinics.id),
  /** The provider the patient saw (whose daily report it counts on). */
  providerId: int("providerId").references(() => providers.id),
  /** wl | b12 | testosterone | toradol | other */
  kind: varchar("kind", { length: 20 }).notNull(),
  /** For "other": what it was. */
  label: varchar("label", { length: 80 }),
  seriesNumber: int("seriesNumber"),
  givenOn: varchar("givenOn", { length: 10 }).notNull(),
  note: varchar("note", { length: 255 }),
  givenByUserId: int("givenByUserId").references(() => users.id).notNull(),
  removedAt: datetime("removedAt"),
  removedByUserId: int("removedByUserId").references(() => users.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  dayIdx: index("injections_day_idx").on(t.givenOn),
  subjectIdx: index("injections_subject_idx").on(t.subjectKey, t.kind),
}));

/**
 * Faxes sent from MyPCP through RingCentral (2026-10-02), from the sending clinic's fax number. The files
 * themselves aren't copied: uploads stay in the private documents bucket, the rest are read from where
 * they live (folder files, signed documents, received faxes) — so a fax can be sent again.
 */
export const outboundFaxes = mysqlTable("outboundFaxes", {
  id: int("id").autoincrement().primaryKey(),
  clinicId: int("clinicId").references(() => clinics.id).notNull(),
  toNumber: varchar("toNumber", { length: 10 }).notNull(),
  toName: varchar("toName", { length: 160 }).notNull(),
  subjectKey: varchar("subjectKey", { length: 120 }),
  patientId: int("patientId").references(() => patients.id),
  patientName: varchar("patientName", { length: 255 }),
  coverNote: text("coverNote"),
  /** What was attached (FaxAttachmentRef[] plus a display name each). */
  attachments: json("attachments").$type<{ ref: unknown; name: string }[]>().notNull(),
  pages: int("pages"),
  /** sending | queued | sent | failed */
  status: varchar("status", { length: 10 }).default("sending").notNull(),
  rcMessageId: varchar("rcMessageId", { length: 40 }),
  rcExtensionId: varchar("rcExtensionId", { length: 40 }),
  error: varchar("error", { length: 255 }),
  sentByUserId: int("sentByUserId").references(() => users.id).notNull(),
  resendOfId: int("resendOfId"),
  sentAt: datetime("sentAt"),
  checkedAt: datetime("checkedAt"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  createdIdx: index("outboundFaxes_created_idx").on(t.createdAt),
  statusIdx: index("outboundFaxes_status_idx").on(t.status),
  subjectIdx: index("outboundFaxes_subject_idx").on(t.subjectKey),
}));

/** Fax numbers the practice sends to often (specialists, pharmacies, hospitals). */
export const faxContacts = mysqlTable("faxContacts", {
  id: int("id").autoincrement().primaryKey(),
  name: varchar("name", { length: 160 }).notNull(),
  faxNumber: varchar("faxNumber", { length: 10 }).notNull(),
  note: varchar("note", { length: 255 }),
  createdByUserId: int("createdByUserId").references(() => users.id),
  lastUsedAt: datetime("lastUsedAt"),
  removedAt: datetime("removedAt"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  numberIdx: index("faxContacts_number_idx").on(t.faxNumber),
}));

/** Call lists: a patient someone is calling right now is held for them (15 minutes) so nobody else calls. */
export const outreachLocks = mysqlTable("outreachLocks", {
  id: int("id").autoincrement().primaryKey(),
  subjectKey: varchar("subjectKey", { length: 120 }).notNull().unique(),
  userId: int("userId").references(() => users.id).notNull(),
  lockedUntil: datetime("lockedUntil").notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
});

/** Who a message @mentions (counted as unread for them even in a muted conversation). */
export const chatMentions = mysqlTable("chatMentions", {
  id: int("id").autoincrement().primaryKey(),
  messageId: int("messageId").references(() => chatMessages.id).notNull(),
  conversationId: int("conversationId").references(() => chatConversations.id).notNull(),
  userId: int("userId").references(() => users.id).notNull(),
  createdAt: datetime("createdAt").notNull(),
}, (t) => ({
  pairIdx: uniqueIndex("chatMentions_pair_unique").on(t.messageId, t.userId),
  userIdx: index("chatMentions_user_idx").on(t.userId, t.conversationId, t.createdAt),
}));

/** Quick reactions (👍 ✅ 🙏 ❤️ 😂) on a message. */
export const chatReactions = mysqlTable("chatReactions", {
  id: int("id").autoincrement().primaryKey(),
  messageId: int("messageId").references(() => chatMessages.id).notNull(),
  userId: int("userId").references(() => users.id).notNull(),
  emoji: varchar("emoji", { length: 16 }).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  oneIdx: uniqueIndex("chatReactions_one_unique").on(t.messageId, t.userId, t.emoji),
}));

/**
 * Patient texts (2026-10-04): one conversation per patient phone number on the practice's main texting
 * number. It goes to the matched patient's clinic; a number shared by more than one patient waits for
 * staff to pick who it is (candidates). STOP / START from the patient is remembered (optedOutAt).
 */
export const textThreads = mysqlTable("textThreads", {
  id: int("id").autoincrement().primaryKey(),
  /** The patient's number, 10 digits. */
  phone: varchar("phone", { length: 10 }).notNull().unique(),
  subjectKey: varchar("subjectKey", { length: 120 }),
  patientId: int("patientId").references(() => patients.id),
  patientName: varchar("patientName", { length: 255 }),
  /** Whose inbox it's in (the patient's clinic). Null = not matched yet: every texting person sees it. */
  clinicId: int("clinicId").references(() => clinics.id),
  /** More than one patient has this number: who it might be ({ key, name }[]). */
  candidates: json("candidates").$type<{ key: string; name: string }[]>(),
  assignedUserId: int("assignedUserId").references(() => users.id),
  /** open | closed (a new text from the patient reopens it). */
  status: varchar("status", { length: 10 }).default("open").notNull(),
  lastMessageAt: datetime("lastMessageAt"),
  lastInboundAt: datetime("lastInboundAt"),
  /** When someone at the practice last read it (shared: the inbox is a team inbox). */
  readAt: datetime("readAt"),
  optedOutAt: datetime("optedOutAt"),
  lastAutoReplyAt: datetime("lastAutoReplyAt"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  clinicIdx: index("textThreads_clinic_idx").on(t.clinicId, t.status, t.lastMessageAt),
  subjectIdx: index("textThreads_subject_idx").on(t.subjectKey),
}));

export const textMessages = mysqlTable("textMessages", {
  id: int("id").autoincrement().primaryKey(),
  threadId: int("threadId").references(() => textThreads.id).notNull(),
  /** in (from the patient) | out (to the patient) | note (staff only, never sent). */
  direction: varchar("direction", { length: 4 }).notNull(),
  body: text("body").notNull(),
  /** sending | sent | delivered | failed | received (shared/texts.ts). */
  status: varchar("status", { length: 10 }).notNull(),
  rcMessageId: varchar("rcMessageId", { length: 40 }).unique(),
  /** Who sent it from MyPCP (null: the automatic reply, or sent from the RingCentral app). */
  sentByUserId: int("sentByUserId").references(() => users.id),
  autoReply: boolean("autoReply").default(false).notNull(),
  /** A picture message (MMS): the picture stays in RingCentral. */
  hasMedia: boolean("hasMedia").default(false).notNull(),
  error: varchar("error", { length: 255 }),
  /** When it was sent / received. */
  at: datetime("at").notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  threadIdx: index("textMessages_thread_idx").on(t.threadId, t.id),
  statusIdx: index("textMessages_status_idx").on(t.status, t.at),
}));

/**
 * "Fix my punch" (2026-10-04): an employee asks to correct a punch (a forgotten clock-out, a wrong time,
 * or a day they forgot to clock in at all); their office manager (else the time-off approver, else the
 * admins) approves it on a task, and the punch is changed then.
 */
export const punchRequests = mysqlTable("punchRequests", {
  id: int("id").autoincrement().primaryKey(),
  userId: int("userId").references(() => users.id).notNull(),
  workDate: varchar("workDate", { length: 10 }).notNull(),
  /** The punch to change; null = add one they forgot entirely. */
  punchId: int("punchId").references(() => timePunches.id),
  clockInAt: datetime("clockInAt"),
  clockOutAt: datetime("clockOutAt"),
  reason: varchar("reason", { length: 500 }).notNull(),
  /** pending | approved | denied | cancelled */
  status: varchar("status", { length: 10 }).default("pending").notNull(),
  approverUserId: int("approverUserId").references(() => users.id),
  decidedByUserId: int("decidedByUserId").references(() => users.id),
  decidedAt: datetime("decidedAt"),
  managerNote: varchar("managerNote", { length: 500 }),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  userIdx: index("punchRequests_user_idx").on(t.userId, t.createdAt),
  statusIdx: index("punchRequests_status_idx").on(t.status),
}));

/** Reminders and manager alerts already sent (so each goes once): one row per person, day and kind. */
export const workforceAlerts = mysqlTable("workforceAlerts", {
  id: int("id").autoincrement().primaryKey(),
  userId: int("userId").references(() => users.id).notNull(),
  date: varchar("date", { length: 10 }).notNull(),
  /** e.g. "in:123" (clock-in reminder for shift 123), "late:123", "nolunch", "ot" … */
  ref: varchar("ref", { length: 40 }).notNull(),
  taskId: int("taskId"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  oneIdx: uniqueIndex("workforceAlerts_one_unique").on(t.userId, t.date, t.ref),
}));

/**
 * A shift up for grabs (2026-10-04): offered by the person who holds it (swap), or after they called out
 * (callout). A coworker with the same job takes it (claimed); the manager approves (the shift moves to them
 * for a swap; for a call-out they get a coverage shift) or denies (it's open again).
 */
export const shiftOffers = mysqlTable("shiftOffers", {
  id: int("id").autoincrement().primaryKey(),
  shiftId: int("shiftId").references(() => shifts.id).notNull(),
  /** swap | callout */
  kind: varchar("kind", { length: 8 }).notNull(),
  offeredByUserId: int("offeredByUserId").references(() => users.id).notNull(),
  note: varchar("note", { length: 300 }),
  /** open | claimed | approved | denied | cancelled */
  status: varchar("status", { length: 10 }).default("open").notNull(),
  claimedByUserId: int("claimedByUserId").references(() => users.id),
  claimedAt: datetime("claimedAt"),
  decidedByUserId: int("decidedByUserId").references(() => users.id),
  decidedAt: datetime("decidedAt"),
  managerNote: varchar("managerNote", { length: 300 }),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  shiftIdx: index("shiftOffers_shift_idx").on(t.shiftId),
  statusIdx: index("shiftOffers_status_idx").on(t.status),
}));

/** Pay period sign-off (2026-10-04, every 2 weeks): the employee confirms their hours, the manager approves. */
export const payPeriodSignoffs = mysqlTable("payPeriodSignoffs", {
  id: int("id").autoincrement().primaryKey(),
  userId: int("userId").references(() => users.id).notNull(),
  /** The period's first day (a Monday). */
  periodStart: varchar("periodStart", { length: 10 }).notNull(),
  confirmedAt: datetime("confirmedAt"),
  /** Minutes they confirmed (if hours change afterwards, it needs confirming again). */
  confirmedMinutes: int("confirmedMinutes"),
  approvedByUserId: int("approvedByUserId").references(() => users.id),
  approvedAt: datetime("approvedAt"),
  approvedMinutes: int("approvedMinutes"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  oneIdx: uniqueIndex("payPeriodSignoffs_one_unique").on(t.userId, t.periodStart),
}));

/** Punch problems a manager marked as fine ("Wasn't in", "Looks right", "Keep"): one row per person, day and problem. */
export const timeClockReviews = mysqlTable("timeClockReviews", {
  id: int("id").autoincrement().primaryKey(),
  userId: int("userId").references(() => users.id).notNull(),
  date: varchar("date", { length: 10 }).notNull(),
  /** The problem (shared/punchFixes ref), e.g. "no_punch:123", "long_day". */
  ref: varchar("ref", { length: 40 }).notNull(),
  reviewedByUserId: int("reviewedByUserId").references(() => users.id).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  oneIdx: uniqueIndex("timeClockReviews_one_unique").on(t.userId, t.date, t.ref),
}));

// ---------------------------------------------------------------------------
// Master Billing (owner only, 2026-11-11): bills that come back from the clearinghouse.
// Uploads → claim events (raw facts, one per claim per file) → one claim each (recomputed from
// its events) → its CPT lines (what every breakdown adds up). Money in cents. See shared/masterBilling.ts.
// ---------------------------------------------------------------------------

/** One uploaded file. */
export const billImports = mysqlTable("billImports", {
  id: int("id").autoincrement().primaryKey(),
  /** era835 | pdf | sheet */
  kind: varchar("kind", { length: 10 }).notNull(),
  fileName: varchar("fileName", { length: 255 }).notNull(),
  /** SHA-256 of the file: the same file isn't saved twice (unless the first upload was removed). */
  sha256: varchar("sha256", { length: 64 }).notNull(),
  /** The original file in private storage. */
  s3Key: varchar("s3Key", { length: 255 }),
  uploadedByUserId: int("uploadedByUserId").references(() => users.id).notNull(),
  /** saving | saved | removed */
  status: varchar("status", { length: 10 }).default("saving").notNull(),
  /** The payments in the file (835 / PDF): payer, check #, date, amount, check adjustments, adds up? */
  checks: json("checks"),
  claimCount: int("claimCount").default(0).notNull(),
  billedCents: int("billedCents").default(0).notNull(),
  paidCents: int("paidCents").default(0).notNull(),
  matchedCount: int("matchedCount").default(0).notNull(),
  removedAt: datetime("removedAt"),
  removedByUserId: int("removedByUserId").references(() => users.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  shaIdx: index("billImports_sha_idx").on(t.sha256),
}));

/** One claim as one file reported it (a claim in three files = three events). */
export const billClaimEvents = mysqlTable("billClaimEvents", {
  id: int("id").autoincrement().primaryKey(),
  importId: int("importId").references(() => billImports.id).notNull(),
  /** Which claim this is (shared/masterBilling claimRefOf). */
  claimRef: varchar("claimRef", { length: 120 }).notNull(),
  /** Patient + first date of service + billed (matches a report row to its payment). */
  altKey: varchar("altKey", { length: 120 }).notNull(),
  /** Same payment in two files (e.g. a re-downloaded zip) = same key, counted once. */
  eventKey: varchar("eventKey", { length: 64 }).notNull(),
  source: varchar("source", { length: 10 }).notNull(),
  claimNo: varchar("claimNo", { length: 60 }),
  payerClaimNo: varchar("payerClaimNo", { length: 60 }),
  clpStatus: varchar("clpStatus", { length: 4 }),
  sheetStatus: varchar("sheetStatus", { length: 20 }),
  payerName: varchar("payerName", { length: 160 }),
  payerId: varchar("payerId", { length: 40 }),
  filingIndicator: varchar("filingIndicator", { length: 4 }),
  patientName: varchar("patientName", { length: 255 }),
  patientDob: varchar("patientDob", { length: 10 }),
  memberId: varchar("memberId", { length: 60 }),
  providerName: varchar("providerName", { length: 255 }),
  providerNpi: varchar("providerNpi", { length: 10 }),
  serviceFrom: varchar("serviceFrom", { length: 10 }),
  serviceTo: varchar("serviceTo", { length: 10 }),
  paidDate: varchar("paidDate", { length: 10 }),
  checkNumber: varchar("checkNumber", { length: 60 }),
  billedCents: int("billedCents").default(0).notNull(),
  paidCents: int("paidCents").default(0).notNull(),
  patientRespCents: int("patientRespCents").default(0).notNull(),
  claimAdjustments: json("claimAdjustments"),
  lines: json("lines"),
  note: varchar("note", { length: 500 }),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  refIdx: index("billClaimEvents_ref_idx").on(t.claimRef),
  importIdx: index("billClaimEvents_import_idx").on(t.importId),
  altIdx: index("billClaimEvents_alt_idx").on(t.altKey),
  oneIdx: uniqueIndex("billClaimEvents_one_unique").on(t.importId, t.eventKey),
}));

/** One claim: all its events joined (recomputed after every upload / removal). */
export const billClaims = mysqlTable("billClaims", {
  id: int("id").autoincrement().primaryKey(),
  claimRef: varchar("claimRef", { length: 120 }).notNull().unique(),
  altKey: varchar("altKey", { length: 120 }).notNull(),
  /** A report row whose payment came in under another claim number: hidden, counted there. */
  supersededBy: varchar("supersededBy", { length: 120 }),
  status: varchar("status", { length: 20 }).notNull(),
  sourceUsed: varchar("sourceUsed", { length: 10 }).notNull(),
  billedCents: int("billedCents").default(0).notNull(),
  allowedCents: int("allowedCents").default(0).notNull(),
  paidCents: int("paidCents").default(0).notNull(),
  laterPayersPaidCents: int("laterPayersPaidCents").default(0).notNull(),
  patientOwesCents: int("patientOwesCents").default(0).notNull(),
  writtenOffCents: int("writtenOffCents").default(0).notNull(),
  deniedCents: int("deniedCents").default(0).notNull(),
  payerName: varchar("payerName", { length: 160 }),
  payerType: varchar("payerType", { length: 40 }),
  filingIndicator: varchar("filingIndicator", { length: 4 }),
  otherPayers: json("otherPayers"),
  claimNo: varchar("claimNo", { length: 60 }),
  payerClaimNo: varchar("payerClaimNo", { length: 60 }),
  patientName: varchar("patientName", { length: 255 }),
  patientDob: varchar("patientDob", { length: 10 }),
  memberId: varchar("memberId", { length: 60 }),
  /** The patient in MyPCP ("p:<id>" / "s:<name>|<dob>"), when matched. */
  subjectKey: varchar("subjectKey", { length: 120 }),
  patientId: int("patientId").references(() => patients.id),
  /** member | visit | name | manual */
  matchSource: varchar("matchSource", { length: 10 }),
  providerName: varchar("providerName", { length: 255 }),
  providerNpi: varchar("providerNpi", { length: 10 }),
  providerId: int("providerId").references(() => providers.id),
  clinicId: int("clinicId").references(() => clinics.id),
  firstServiceDate: varchar("firstServiceDate", { length: 10 }),
  lastPaidDate: varchar("lastPaidDate", { length: 10 }),
  denialCodes: json("denialCodes"),
  eventCount: int("eventCount").default(0).notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  serviceIdx: index("billClaims_service_idx").on(t.firstServiceDate),
  paidIdx: index("billClaims_paid_idx").on(t.lastPaidDate),
  altIdx: index("billClaims_alt_idx").on(t.altKey),
  subjectIdx: index("billClaims_subject_idx").on(t.subjectKey),
}));

/** One CPT line of a claim (what the breakdowns add up). */
export const billLines = mysqlTable("billLines", {
  id: int("id").autoincrement().primaryKey(),
  claimId: int("claimId").references(() => billClaims.id).notNull(),
  lineNo: int("lineNo").notNull(),
  code: varchar("code", { length: 16 }).notNull(),
  modifiers: varchar("modifiers", { length: 20 }),
  units: int("units").default(1).notNull(),
  serviceDate: varchar("serviceDate", { length: 10 }),
  billedCents: int("billedCents").default(0).notNull(),
  allowedCents: int("allowedCents").default(0).notNull(),
  paidCents: int("paidCents").default(0).notNull(),
  patientOwesCents: int("patientOwesCents").default(0).notNull(),
  writtenOffCents: int("writtenOffCents").default(0).notNull(),
  deniedCents: int("deniedCents").default(0).notNull(),
  /** The biggest denial reason on the line ("CO-97"). */
  denialCode: varchar("denialCode", { length: 20 }),
  adjustments: json("adjustments"),
  remarks: json("remarks"),
}, (t) => ({
  claimIdx: index("billLines_claim_idx").on(t.claimId),
  serviceIdx: index("billLines_service_idx").on(t.serviceDate),
}));

/**
 * Payroll (owner only, in Master Billing, 2026-11-12): each person's pay rate from a start date on.
 * A raise is a new row; the old one stays for earlier months. Pay is estimated from time-clock hours.
 */
export const payRates = mysqlTable("payRates", {
  id: int("id").autoincrement().primaryKey(),
  userId: int("userId").references(() => users.id).notNull(),
  /** hourly | salary */
  payType: varchar("payType", { length: 10 }).notNull(),
  /** Hourly: per hour. Salary: per year. Cents. */
  amountCents: int("amountCents").notNull(),
  /** Hourly: hours over 40 in a Monday–Sunday week paid at 1.5×. Off for staff not paid overtime. */
  overtime: boolean("overtime").default(true).notNull(),
  startDate: varchar("startDate", { length: 10 }).notNull(),
  note: varchar("note", { length: 255 }),
  createdByUserId: int("createdByUserId").references(() => users.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  userIdx: index("payRates_user_idx").on(t.userId, t.startDate),
}));

/**
 * Costs in Master Billing (owner only, 2026-11-15): the practice's monthly bills, such as each clinic's rent.
 * A cost counts every month from startMonth through endMonth (or on, when there's no end). A change in
 * amount is a new row from its month, with the old row ended the month before.
 */
export const practiceCosts = mysqlTable("practiceCosts", {
  id: int("id").autoincrement().primaryKey(),
  name: varchar("name", { length: 120 }).notNull(),
  /** rent | utilities | software | insurance | equipment | other */
  category: varchar("category", { length: 20 }).notNull(),
  /** The clinic it belongs to; null = the whole practice. */
  clinicId: int("clinicId").references(() => clinics.id),
  /** Per month, in cents. */
  amountCents: int("amountCents").notNull(),
  /** "YYYY-MM" */
  startMonth: varchar("startMonth", { length: 7 }).notNull(),
  endMonth: varchar("endMonth", { length: 7 }),
  note: varchar("note", { length: 255 }),
  createdByUserId: int("createdByUserId").references(() => users.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

/**
 * ZocDoc in Master Billing (owner only, 2026-11-13): each uploaded ZocDoc "Appointment report" file.
 * The same booking in a later file updates its row (bookingKey), so re-uploading "this year" is safe.
 */
export const zocdocImports = mysqlTable("zocdocImports", {
  id: int("id").autoincrement().primaryKey(),
  fileName: varchar("fileName", { length: 255 }).notNull(),
  sha256: varchar("sha256", { length: 64 }).notNull(),
  rowCount: int("rowCount").default(0).notNull(),
  firstDate: varchar("firstDate", { length: 10 }),
  lastDate: varchar("lastDate", { length: 10 }),
  uploadedByUserId: int("uploadedByUserId").references(() => users.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
});

/** One ZocDoc booking (appointment). No phone, email or address is kept (only what the numbers need). */
export const zocdocBookings = mysqlTable("zocdocBookings", {
  id: int("id").autoincrement().primaryKey(),
  /** ZocDoc's appointment ID when the file has one, else a hash of patient + DOB + appointment time + provider. */
  bookingKey: varchar("bookingKey", { length: 80 }).notNull().unique(),
  /** Clinic-local "YYYY-MM-DD HH:MM" as the file says it. */
  appointmentAt: varchar("appointmentAt", { length: 16 }).notNull(),
  appointmentDate: varchar("appointmentDate", { length: 10 }).notNull(),
  bookedAt: varchar("bookedAt", { length: 16 }),
  /** confirmed | patient_canceled | practice_canceled | practice_rescheduled | no_show | other (shared/zocdoc.ts). */
  status: varchar("status", { length: 24 }).notNull(),
  statusText: varchar("statusText", { length: 80 }),
  /** new | existing | (null = not in the file) */
  patientType: varchar("patientType", { length: 10 }),
  costCents: int("costCents").default(0).notNull(),
  costReason: varchar("costReason", { length: 80 }),
  bookingSource: varchar("bookingSource", { length: 80 }),
  providerName: varchar("providerName", { length: 160 }),
  locationName: varchar("locationName", { length: 160 }),
  insuranceCarrier: varchar("insuranceCarrier", { length: 160 }),
  insurancePlan: varchar("insurancePlan", { length: 160 }),
  visitReason: varchar("visitReason", { length: 160 }),
  patientFirst: varchar("patientFirst", { length: 100 }),
  patientLast: varchar("patientLast", { length: 100 }),
  patientDob: varchar("patientDob", { length: 10 }),
  /** The MyPCP person (subjectKeyFor), matched by name + date of birth. */
  subjectKey: varchar("subjectKey", { length: 120 }),
  matchSource: varchar("matchSource", { length: 20 }),
  lastImportId: int("lastImportId").references(() => zocdocImports.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  dateIdx: index("zocdocBookings_date_idx").on(t.appointmentDate),
  subjectIdx: index("zocdocBookings_subject_idx").on(t.subjectKey),
}));

/**
 * What the AI read off an insurance card photo (2026-11-17), for the Copays & deductibles answer:
 * from the health history form's card photo (source "intake", intakeFiles.id) or one staff put in the
 * patient's folder / snapped at the desk (source "folder", patientFiles.id). Amounts in cents.
 */
export const insuranceCardReads = mysqlTable("insuranceCardReads", {
  id: int("id").autoincrement().primaryKey(),
  subjectKey: varchar("subjectKey", { length: 120 }).notNull(),
  /** intake | folder */
  source: varchar("source", { length: 10 }).notNull(),
  sourceId: int("sourceId").notNull(),
  /** read | not_card | failed */
  status: varchar("status", { length: 12 }).notNull(),
  payer: varchar("payer", { length: 160 }),
  planName: varchar("planName", { length: 160 }),
  planType: varchar("planType", { length: 30 }),
  memberId: varchar("memberId", { length: 60 }),
  groupNumber: varchar("groupNumber", { length: 60 }),
  pcpCopayCents: int("pcpCopayCents"),
  specialistCopayCents: int("specialistCopayCents"),
  urgentCareCopayCents: int("urgentCareCopayCents"),
  erCopayCents: int("erCopayCents"),
  deductibleCents: int("deductibleCents"),
  coinsurancePct: int("coinsurancePct"),
  highDeductible: boolean("highDeductible").default(false).notNull(),
  /** When the photo itself was taken / uploaded. */
  photoAt: datetime("photoAt"),
  /** Who pressed read (null = read automatically). */
  readByUserId: int("readByUserId").references(() => users.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  oneRead: uniqueIndex("insuranceCardReads_source_unique").on(t.source, t.sourceId),
  subjectIdx: index("insuranceCardReads_subject_idx").on(t.subjectKey),
}));

/**
 * The owner's plan copay table (Master Billing → Plan copays, 2026-11-17): what a plan charges for an
 * office visit, as Asim confirmed it. Used for patients with no visits of their own yet.
 */
export const planCopays = mysqlTable("planCopays", {
  id: int("id").autoincrement().primaryKey(),
  /** shared/visitCost.ts planKeys: "g|<group>" / "g|<insurer>|<group>", "n|<insurer>|<plan>", "p|<insurer>". */
  planKey: varchar("planKey", { length: 200 }).notNull().unique(),
  payerName: varchar("payerName", { length: 160 }),
  planName: varchar("planName", { length: 160 }),
  groupNumber: varchar("groupNumber", { length: 60 }),
  /** copay | deductible | nothing | coinsurance */
  answer: varchar("answer", { length: 12 }).notNull(),
  copayCents: int("copayCents"),
  coinsurancePct: int("coinsurancePct"),
  note: varchar("note", { length: 255 }),
  updatedByUserId: int("updatedByUserId").references(() => users.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

/**
 * Ads in Master Billing (owner only, 2026-11-20): one row per ad campaign (Google Search, Facebook, a flyer…).
 * `code` rides in the campaign's tracking link (utm_campaign), so a website booking that arrives with it is
 * that campaign's lead; `trackingPhone` is a number used only in that campaign's ads.
 */
export const adCampaigns = mysqlTable("adCampaigns", {
  id: int("id").autoincrement().primaryKey(),
  name: varchar("name", { length: 120 }).notNull(),
  /** shared/ads.ts AD_CHANNELS: google_search | google_profile | facebook | nextdoor | mail | other */
  channel: varchar("channel", { length: 20 }).notNull(),
  code: varchar("code", { length: 40 }).notNull().unique(),
  /** The clinic it's aimed at; null = all clinics. */
  clinicId: int("clinicId").references(() => clinics.id),
  language: varchar("language", { length: 4 }).default("en").notNull(),
  /** Last 10 digits of the phone number used only in this campaign's ads. */
  trackingPhone: varchar("trackingPhone", { length: 10 }),
  monthlyBudgetCents: int("monthlyBudgetCents"),
  /** active | paused | ended */
  status: varchar("status", { length: 10 }).default("active").notNull(),
  /** The page the ad opens (blank = the website's home page). */
  landingUrl: varchar("landingUrl", { length: 255 }),
  /** The campaign's name in Google's / Facebook's spend report, when it differs. */
  outsideName: varchar("outsideName", { length: 160 }),
  note: varchar("note", { length: 255 }),
  createdByUserId: int("createdByUserId").references(() => users.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  phoneIdx: index("adCampaigns_phone_idx").on(t.trackingPhone),
}));

/** What a campaign cost on one day (typed in, or from an uploaded Google / Facebook report). */
export const adSpend = mysqlTable("adSpend", {
  id: int("id").autoincrement().primaryKey(),
  campaignId: int("campaignId").notNull().references(() => adCampaigns.id),
  /** YYYY-MM-DD */
  day: varchar("day", { length: 10 }).notNull(),
  costCents: int("costCents").notNull(),
  impressions: int("impressions").default(0).notNull(),
  clicks: int("clicks").default(0).notNull(),
  /** manual | upload */
  source: varchar("source", { length: 10 }).notNull(),
  createdByUserId: int("createdByUserId").references(() => users.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  oneDay: uniqueIndex("adSpend_campaign_day_unique").on(t.campaignId, t.day),
  dayIdx: index("adSpend_day_idx").on(t.day),
}));

/**
 * A person's first contact from a campaign: a website booking that came with the campaign's code, a call to
 * its phone number, or one added by hand. Who came in and what insurance paid is worked out fresh each time
 * from the schedule and Master Billing's claims (nothing about that is stored here).
 */
export const adLeads = mysqlTable("adLeads", {
  id: int("id").autoincrement().primaryKey(),
  campaignId: int("campaignId").notNull().references(() => adCampaigns.id),
  /** web | call | manual */
  kind: varchar("kind", { length: 10 }).notNull(),
  at: datetime("at").notNull(),
  name: varchar("name", { length: 120 }),
  phoneKey: varchar("phoneKey", { length: 10 }),
  bookingRequestId: int("bookingRequestId").unique(),
  subjectKey: varchar("subjectKey", { length: 120 }),
  /** A missed call: when someone first called them back. */
  calledBackAt: datetime("calledBackAt"),
  /** The "call back" task made for a missed call. */
  taskId: int("taskId"),
  /** Staff's result for a phone or hand-added lead: scheduled | not_booked | spam. */
  outcome: varchar("outcome", { length: 12 }),
  /** From the tracking link: the search words, the ad, the click number (kept here only), phone or computer, the page. */
  keyword: varchar("keyword", { length: 120 }),
  adName: varchar("adName", { length: 120 }),
  clickId: varchar("clickId", { length: 200 }),
  device: varchar("device", { length: 12 }),
  landing: varchar("landing", { length: 160 }),
  note: varchar("note", { length: 255 }),
  createdByUserId: int("createdByUserId").references(() => users.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  campaignIdx: index("adLeads_campaign_idx").on(t.campaignId, t.at),
  phoneIdx: index("adLeads_phone_idx").on(t.phoneKey),
  subjectIdx: index("adLeads_subject_idx").on(t.subjectKey),
}));

/** Each call to a campaign's phone number (from the RingCentral call log), under the lead it belongs to. */
export const adCalls = mysqlTable("adCalls", {
  id: int("id").autoincrement().primaryKey(),
  leadId: int("leadId").notNull().references(() => adLeads.id),
  rcId: varchar("rcId", { length: 120 }).notNull().unique(),
  startedAt: datetime("startedAt").notNull(),
  durationSec: int("durationSec").default(0).notNull(),
  answered: boolean("answered").default(false).notNull(),
  result: varchar("result", { length: 60 }),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  leadIdx: index("adCalls_lead_idx").on(t.leadId),
}));

// ---------------------------------------------------------------------------
// Invoices (added 2026-12-29): a person makes an invoice for a patient (self-pay services, a copay,
// a high-deductible patient's part of a visit, a receipt for insurance or an HSA) or, for admins, for
// a DexaFit Katy customer. Nothing is made automatically and nothing is read from Master Billing.
// ---------------------------------------------------------------------------

/** The price list (admins edit it). unitCents null = "type the amount" (copays, deductibles). */
export const invoiceItems = mysqlTable("invoiceItems", {
  id: int("id").autoincrement().primaryKey(),
  /** mypcp | dexafit */
  business: varchar("business", { length: 8 }).notNull(),
  /** service | copay | deductible | coinsurance | other */
  kind: varchar("kind", { length: 12 }).notNull().default("service"),
  name: varchar("name", { length: 160 }).notNull(),
  nameEs: varchar("nameEs", { length: 160 }),
  /** The item's usual procedure code (offered, never applied without a person). */
  code: varchar("code", { length: 16 }),
  unitCents: int("unitCents"),
  active: boolean("active").default(true).notNull(),
  sortOrder: int("sortOrder").default(0).notNull(),
  updatedByUserId: int("updatedByUserId").references(() => users.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  businessIdx: index("invoiceItems_business_idx").on(t.business, t.active, t.sortOrder),
}));

export const invoices = mysqlTable("invoices", {
  id: int("id").autoincrement().primaryKey(),
  business: varchar("business", { length: 8 }).notNull(),
  /** Given when the invoice is issued: INV-2026-0001 / DX-2026-0001. */
  number: varchar("number", { length: 24 }).unique(),
  numberYear: int("numberYear"),
  numberSeq: int("numberSeq"),
  /** draft | issued | void */
  status: varchar("status", { length: 8 }).notNull().default("draft"),
  /** Receipt for insurance or an HSA: prints the codes, the provider's NPI and the practice's Tax ID. */
  superbill: boolean("superbill").default(false).notNull(),
  subjectKey: varchar("subjectKey", { length: 120 }),
  patientId: int("patientId").references(() => patients.id),
  /** Who it's for, as printed (copied from the patient when picked, or typed). */
  customerName: varchar("customerName", { length: 255 }).notNull().default(""),
  customerDob: varchar("customerDob", { length: 10 }),
  customerAddress: varchar("customerAddress", { length: 255 }),
  customerPhone: varchar("customerPhone", { length: 32 }),
  customerEmail: varchar("customerEmail", { length: 255 }),
  clinicId: int("clinicId").references(() => clinics.id),
  providerId: int("providerId").references(() => providers.id),
  /** Copied at issue, so the invoice never changes afterwards. */
  providerName: varchar("providerName", { length: 255 }),
  providerNpi: varchar("providerNpi", { length: 10 }),
  serviceDate: varchar("serviceDate", { length: 10 }),
  issueDate: varchar("issueDate", { length: 10 }),
  dueDate: varchar("dueDate", { length: 10 }),
  /** en | es */
  language: varchar("language", { length: 2 }).notNull().default("en"),
  /** [{ code, text }] typed or picked by the person making the invoice. */
  diagnoses: json("diagnoses"),
  /** Printed on the invoice. */
  notes: text("notes"),
  subtotalCents: int("subtotalCents").default(0).notNull(),
  discountCents: int("discountCents").default(0).notNull(),
  totalCents: int("totalCents").default(0).notNull(),
  paidCents: int("paidCents").default(0).notNull(),
  /** What printed in the header at issue (legal name, address, phone, Tax ID, footer). */
  header: json("header"),
  /** The patient's link (/i/<token>): only its SHA-256 is kept. */
  tokenHash: varchar("tokenHash", { length: 64 }).unique(),
  /** Makes the link (with the invoice id and the app secret); a new one retires the old link. */
  linkNonce: varchar("linkNonce", { length: 32 }),
  linkExpiresAt: datetime("linkExpiresAt"),
  linkTries: int("linkTries").default(0).notNull(),
  linkLockedUntil: datetime("linkLockedUntil"),
  /** email | text | copy */
  sentVia: varchar("sentVia", { length: 8 }),
  sentTo: varchar("sentTo", { length: 64 }),
  sentAt: datetime("sentAt"),
  viewedAt: datetime("viewedAt"),
  /** The open Square payment link for the balance (squareRequests.id). */
  payRequestId: int("payRequestId"),
  voidReason: varchar("voidReason", { length: 255 }),
  voidedAt: datetime("voidedAt"),
  voidedByUserId: int("voidedByUserId").references(() => users.id),
  issuedAt: datetime("issuedAt"),
  issuedByUserId: int("issuedByUserId").references(() => users.id),
  createdByUserId: int("createdByUserId").references(() => users.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  seqUnique: uniqueIndex("invoices_seq_unique").on(t.business, t.numberYear, t.numberSeq),
  subjectIdx: index("invoices_subject_idx").on(t.subjectKey, t.createdAt),
  statusIdx: index("invoices_status_idx").on(t.business, t.status, t.createdAt),
  clinicIdx: index("invoices_clinic_idx").on(t.clinicId, t.createdAt),
}));

export const invoiceLines = mysqlTable("invoiceLines", {
  id: int("id").autoincrement().primaryKey(),
  invoiceId: int("invoiceId").notNull().references(() => invoices.id),
  sortOrder: int("sortOrder").default(0).notNull(),
  itemId: int("itemId").references(() => invoiceItems.id),
  kind: varchar("kind", { length: 12 }).notNull().default("service"),
  description: varchar("description", { length: 255 }).notNull(),
  code: varchar("code", { length: 16 }),
  qty: int("qty").default(1).notNull(),
  unitCents: int("unitCents").notNull(),
  /** The price-list price when the line was added (a changed price shows against it). */
  listCents: int("listCents"),
  discountCents: int("discountCents").default(0).notNull(),
  totalCents: int("totalCents").notNull(),
}, (t) => ({
  invoiceIdx: index("invoiceLines_invoice_idx").on(t.invoiceId, t.sortOrder),
}));

export const invoicePayments = mysqlTable("invoicePayments", {
  id: int("id").autoincrement().primaryKey(),
  invoiceId: int("invoiceId").notNull().references(() => invoices.id),
  amountCents: int("amountCents").notNull(),
  /** Refunded in Square since (online payments only); the invoice counts amountCents - refundedCents as paid. */
  refundedCents: int("refundedCents").notNull().default(0),
  /** cash | card | check | square | other */
  method: varchar("method", { length: 8 }).notNull(),
  /** Check number, last 4 of the card, receipt number. */
  reference: varchar("reference", { length: 80 }),
  paidOn: varchar("paidOn", { length: 10 }).notNull(),
  note: varchar("note", { length: 255 }),
  /** An online payment: the Square payment link it came through (one payment per link). */
  squareRequestId: int("squareRequestId").unique(),
  squarePaymentId: varchar("squarePaymentId", { length: 64 }),
  recordedByUserId: int("recordedByUserId").references(() => users.id),
  removedAt: datetime("removedAt"),
  removedByUserId: int("removedByUserId").references(() => users.id),
  removeReason: varchar("removeReason", { length: 255 }),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  invoiceIdx: index("invoicePayments_invoice_idx").on(t.invoiceId, t.paidOn),
  paidIdx: index("invoicePayments_paid_idx").on(t.paidOn),
}));
