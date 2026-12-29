// Workspace module schema — purely ADDITIVE and idempotent: creates 8 new tables
// (IF NOT EXISTS), appends values to the END of two existing enums (read live first,
// nothing removed or reordered), and seeds starter playbooks only when the
// playbooks table is empty. No existing column, row, or patient
// table is modified. Run from the CLI (server/migrateWorkspace.ts) or, since
// production RDS only accepts connections from the Lambda, by directly invoking
// the Lambda with {"__migrate":"workspace"} (see server/_core/lambda.ts).
import { sql } from "drizzle-orm";
import { getDb } from "./db";
import { DEFAULT_PLAYBOOKS } from "../shared/workspace";

// Values this module needs on two existing enum columns. The live definition is
// read first and these are only APPENDED after whatever is already there, so an
// existing value is never removed or reordered (see appendEnumValues).
const ENUM_ADDITIONS: { table: string; column: string; values: string[] }[] = [
  { table: "auditLogs", column: "action", values: ["create_task", "update_task", "view_schedule", "import_schedule", "update_appointment", "opportunity_action", "manage_playbook"] },
  { table: "notifications", column: "type", values: ["task"] },
  // Added 2026-09-25: tasks created from patient emails.
  { table: "workTasks", column: "category", values: ["patient_email"] },
  { table: "workTasks", column: "category", values: ["fax_filing"] },
  // Added 2026-09-28: office manager (admin for one office).
  { table: "users", column: "role", values: ["office_manager"] },
  { table: "teamInvites", column: "role", values: ["office_manager"] },
  // Added 2026-09-30: Documents.
  { table: "auditLogs", column: "action", values: ["view_document", "manage_document"] },
  // Added 2026-09-30: Square payments.
  { table: "auditLogs", column: "action", values: ["view_payments", "manage_payment"] },
  // Added 2026-10-01: in-office tests (Testing tab) can be marked scheduled.
  { table: "patientTests", column: "status", values: ["scheduled"] },
  // Added 2026-11-11: Master Billing (owner only).
  { table: "auditLogs", column: "action", values: ["view_master_billing", "import_bills", "remove_bill_import", "link_bill_patient"] },
  // Added 2026-11-12: Payroll in Master Billing (owner only).
  { table: "auditLogs", column: "action", values: ["view_payroll", "set_pay_rate"] },
  // Added 2026-11-13: ZocDoc in Master Billing (owner only).
  { table: "auditLogs", column: "action", values: ["view_zocdoc", "import_zocdoc"] },
  // Added 2026-11-15: Costs in Master Billing (owner only).
  { table: "auditLogs", column: "action", values: ["view_costs", "set_cost"] },
  // Added 2026-11-17: Plan copays in Master Billing (owner only).
  { table: "auditLogs", column: "action", values: ["set_plan_copay"] },
  // Added 2026-11-20: Ads in Master Billing (owner only).
  { table: "auditLogs", column: "action", values: ["view_ads", "manage_ads"] },
];

export const WORKSPACE_STATEMENTS: { label: string; sql: string }[] = [
  { label: "workTasks", sql: `CREATE TABLE IF NOT EXISTS \`workTasks\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`title\` varchar(255) NOT NULL,
    \`description\` text,
    \`patientId\` int,
    \`clinicId\` int,
    \`assignedUserId\` int,
    \`assignedRole\` varchar(40),
    \`priority\` ENUM('low','normal','high','urgent') NOT NULL DEFAULT 'normal',
    \`status\` ENUM('open','in_progress','waiting','completed','cancelled') NOT NULL DEFAULT 'open',
    \`category\` ENUM('patient_call','referral','prior_auth','lab_followup','form','medication_request','care_management','rpm','front_desk','provider_request','administrative','other','patient_email','fax_filing') NOT NULL DEFAULT 'other',
    \`dueDate\` varchar(10),
    \`createdByUserId\` int NOT NULL,
    \`completedAt\` datetime,
    \`sourceType\` varchar(40),
    \`sourceRef\` varchar(64),
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    \`updatedAt\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    INDEX \`workTasks_assignee_status_idx\` (\`assignedUserId\`, \`status\`),
    INDEX \`workTasks_status_due_idx\` (\`status\`, \`dueDate\`),
    INDEX \`workTasks_patient_idx\` (\`patientId\`),
    CONSTRAINT \`workTasks_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`),
    CONSTRAINT \`workTasks_clinicId_fk\` FOREIGN KEY (\`clinicId\`) REFERENCES \`clinics\`(\`id\`),
    CONSTRAINT \`workTasks_assignedUserId_fk\` FOREIGN KEY (\`assignedUserId\`) REFERENCES \`users\`(\`id\`),
    CONSTRAINT \`workTasks_createdByUserId_fk\` FOREIGN KEY (\`createdByUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "workTaskActivities", sql: `CREATE TABLE IF NOT EXISTS \`workTaskActivities\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`taskId\` int NOT NULL,
    \`userId\` int NOT NULL,
    \`type\` ENUM('created','status_changed','assigned','due_date_changed','priority_changed','comment') NOT NULL,
    \`body\` text,
    \`meta\` json,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    INDEX \`workTaskActivities_task_idx\` (\`taskId\`),
    CONSTRAINT \`workTaskActivities_taskId_fk\` FOREIGN KEY (\`taskId\`) REFERENCES \`workTasks\`(\`id\`),
    CONSTRAINT \`workTaskActivities_userId_fk\` FOREIGN KEY (\`userId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "appointments", sql: `CREATE TABLE IF NOT EXISTS \`appointments\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`clinicId\` int,
    \`patientId\` int,
    \`patientName\` varchar(255) NOT NULL,
    \`dateOfBirth\` datetime,
    \`phoneNumber\` varchar(30),
    \`providerId\` int,
    \`providerName\` varchar(255),
    \`date\` varchar(10) NOT NULL,
    \`startsAt\` datetime NOT NULL,
    \`durationMin\` int NOT NULL DEFAULT 20,
    \`visitType\` varchar(120),
    \`reason\` varchar(255),
    \`status\` ENUM('scheduled','arrived','checked_in','roomed','with_provider','checkout','completed','no_show','cancelled') NOT NULL DEFAULT 'scheduled',
    \`room\` varchar(40),
    \`arrivedAt\` datetime,
    \`checkedInAt\` datetime,
    \`roomedAt\` datetime,
    \`withProviderAt\` datetime,
    \`checkoutAt\` datetime,
    \`completedAt\` datetime,
    \`externalKey\` varchar(64) NOT NULL,
    \`importId\` int,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    \`updatedAt\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY \`appointments_externalKey_unique\` (\`externalKey\`),
    INDEX \`appointments_clinic_date_idx\` (\`clinicId\`, \`date\`),
    INDEX \`appointments_patient_idx\` (\`patientId\`),
    INDEX \`appointments_date_status_idx\` (\`date\`, \`status\`),
    CONSTRAINT \`appointments_clinicId_fk\` FOREIGN KEY (\`clinicId\`) REFERENCES \`clinics\`(\`id\`),
    CONSTRAINT \`appointments_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`),
    CONSTRAINT \`appointments_providerId_fk\` FOREIGN KEY (\`providerId\`) REFERENCES \`providers\`(\`id\`))` },
  { label: "appointmentStatusEvents", sql: `CREATE TABLE IF NOT EXISTS \`appointmentStatusEvents\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`appointmentId\` int NOT NULL,
    \`fromStatus\` varchar(20) NOT NULL,
    \`toStatus\` varchar(20) NOT NULL,
    \`changedByUserId\` int,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    INDEX \`appointmentStatusEvents_appt_idx\` (\`appointmentId\`),
    CONSTRAINT \`appointmentStatusEvents_appointmentId_fk\` FOREIGN KEY (\`appointmentId\`) REFERENCES \`appointments\`(\`id\`),
    CONSTRAINT \`appointmentStatusEvents_changedByUserId_fk\` FOREIGN KEY (\`changedByUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "scheduleImports", sql: `CREATE TABLE IF NOT EXISTS \`scheduleImports\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`fileName\` varchar(255),
    \`importedByUserId\` int NOT NULL,
    \`firstDate\` varchar(10),
    \`lastDate\` varchar(10),
    \`rowCount\` int NOT NULL DEFAULT 0,
    \`createdCount\` int NOT NULL DEFAULT 0,
    \`updatedCount\` int NOT NULL DEFAULT 0,
    \`linkedCount\` int NOT NULL DEFAULT 0,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    CONSTRAINT \`scheduleImports_importedByUserId_fk\` FOREIGN KEY (\`importedByUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "opportunityActions", sql: `CREATE TABLE IF NOT EXISTS \`opportunityActions\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`patientId\` int,
    \`subjectKey\` varchar(120),
    \`category\` varchar(40) NOT NULL,
    \`action\` ENUM('reviewed','task_created','dismissed') NOT NULL,
    \`userId\` int NOT NULL,
    \`taskId\` int,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    INDEX \`opportunityActions_patient_cat_idx\` (\`patientId\`, \`category\`),
    INDEX \`opportunityActions_subject_cat_idx\` (\`subjectKey\`, \`category\`),
    CONSTRAINT \`opportunityActions_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`),
    CONSTRAINT \`opportunityActions_userId_fk\` FOREIGN KEY (\`userId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "playbooks", sql: `CREATE TABLE IF NOT EXISTS \`playbooks\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`slug\` varchar(120) NOT NULL,
    \`title\` varchar(255) NOT NULL,
    \`category\` varchar(80) NOT NULL,
    \`description\` text,
    \`ownerUserId\` int,
    \`currentVersion\` int NOT NULL DEFAULT 1,
    \`archived\` boolean NOT NULL DEFAULT false,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    \`updatedAt\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY \`playbooks_slug_unique\` (\`slug\`),
    CONSTRAINT \`playbooks_ownerUserId_fk\` FOREIGN KEY (\`ownerUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "playbookVersions", sql: `CREATE TABLE IF NOT EXISTS \`playbookVersions\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`playbookId\` int NOT NULL,
    \`version\` int NOT NULL,
    \`steps\` json NOT NULL,
    \`changeNote\` varchar(255),
    \`createdByUserId\` int,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    INDEX \`playbookVersions_playbook_idx\` (\`playbookId\`),
    CONSTRAINT \`playbookVersions_playbookId_fk\` FOREIGN KEY (\`playbookId\`) REFERENCES \`playbooks\`(\`id\`),
    CONSTRAINT \`playbookVersions_createdByUserId_fk\` FOREIGN KEY (\`createdByUserId\`) REFERENCES \`users\`(\`id\`))` },
  // Added 2026-09-25: testing & screenings.
  { label: "patientTests", sql: `CREATE TABLE IF NOT EXISTS \`patientTests\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`subjectKey\` varchar(120) NOT NULL,
    \`patientId\` int,
    \`testKey\` varchar(40) NOT NULL,
    \`method\` varchar(40),
    \`performedOn\` varchar(10) NOT NULL,
    \`status\` ENUM('done','not_applicable','declined') NOT NULL DEFAULT 'done',
    \`result\` varchar(120),
    \`note\` text,
    \`source\` varchar(20) NOT NULL,
    \`createdByUserId\` int,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    INDEX \`patientTests_subject_idx\` (\`subjectKey\`),
    UNIQUE KEY \`patientTests_one_record\` (\`subjectKey\`, \`testKey\`, \`performedOn\`, \`status\`),
    CONSTRAINT \`patientTests_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`),
    CONSTRAINT \`patientTests_createdByUserId_fk\` FOREIGN KEY (\`createdByUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "personDemographics", sql: `CREATE TABLE IF NOT EXISTS \`personDemographics\` (
    \`subjectKey\` varchar(120) PRIMARY KEY,
    \`patientId\` int,
    \`sex\` ENUM('F','M','X'),
    \`source\` varchar(20) NOT NULL,
    \`updatedByUserId\` int,
    \`updatedAt\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT \`personDemographics_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`),
    CONSTRAINT \`personDemographics_updatedByUserId_fk\` FOREIGN KEY (\`updatedByUserId\`) REFERENCES \`users\`(\`id\`))` },
  // Added 2026-09-25: the practice mailbox (Gmail) — processed emails + known addresses.
  { label: "emailMessages", sql: `CREATE TABLE IF NOT EXISTS \`emailMessages\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`gmailId\` varchar(64) NOT NULL,
    \`threadId\` varchar(64),
    \`messageIdHeader\` varchar(255),
    \`fromEmail\` varchar(320),
    \`fromName\` varchar(255),
    \`subject\` varchar(255),
    \`preview\` text,
    \`receivedAt\` datetime NOT NULL,
    \`patientId\` int,
    \`subjectKey\` varchar(120),
    \`patientName\` varchar(255),
    \`matchMethod\` varchar(20),
    \`status\` ENUM('assigned','needs_patient','ignored') NOT NULL,
    \`taskId\` int,
    \`assignedUserId\` int,
    \`historical\` boolean NOT NULL DEFAULT false,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    UNIQUE KEY \`emailMessages_gmailId_unique\` (\`gmailId\`),
    INDEX \`emailMessages_status_idx\` (\`status\`, \`receivedAt\`),
    INDEX \`emailMessages_from_idx\` (\`fromEmail\`),
    CONSTRAINT \`emailMessages_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`),
    CONSTRAINT \`emailMessages_assignedUserId_fk\` FOREIGN KEY (\`assignedUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "bookingRequests", sql: `CREATE TABLE IF NOT EXISTS \`bookingRequests\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`receivedAt\` datetime NOT NULL,
    \`source\` varchar(20) NOT NULL,
    \`name\` varchar(120) NOT NULL,
    \`phone\` varchar(30) NOT NULL,
    \`phoneKey\` varchar(10),
    \`location\` varchar(60),
    \`clinicId\` int,
    \`provider\` varchar(80),
    \`visitType\` varchar(80),
    \`preferred\` varchar(100),
    \`preferredDate\` varchar(10),
    \`spanish\` boolean NOT NULL DEFAULT false,
    \`status\` ENUM('new','no_answer','scheduled','not_booked','spam','earlier') NOT NULL,
    \`attempts\` int NOT NULL DEFAULT 0,
    \`subjectKey\` varchar(120),
    \`patientId\` int,
    \`patientName\` varchar(255),
    \`taskId\` int,
    \`assignedUserId\` int,
    \`firstContactAt\` datetime,
    \`handledByUserId\` int,
    \`handledAt\` datetime,
    \`note\` text,
    \`gmailId\` varchar(64),
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    UNIQUE KEY \`bookingRequests_gmailId_unique\` (\`gmailId\`),
    INDEX \`bookingRequests_status_idx\` (\`status\`, \`receivedAt\`),
    CONSTRAINT \`bookingRequests_clinicId_fk\` FOREIGN KEY (\`clinicId\`) REFERENCES \`clinics\`(\`id\`),
    CONSTRAINT \`bookingRequests_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`))` },
  { label: "intakeDocuments", sql: `CREATE TABLE IF NOT EXISTS \`intakeDocuments\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`title\` json NOT NULL,
    \`body\` json NOT NULL,
    \`version\` int NOT NULL DEFAULT 1,
    \`active\` boolean NOT NULL DEFAULT true,
    \`sortOrder\` int NOT NULL DEFAULT 0,
    \`updatedByUserId\` int,
    \`updatedAt\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    CONSTRAINT \`intakeDocuments_updatedByUserId_fk\` FOREIGN KEY (\`updatedByUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "intakePackets", sql: `CREATE TABLE IF NOT EXISTS \`intakePackets\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`tokenHash\` varchar(64) NOT NULL,
    \`tokenSealed\` text NOT NULL,
    \`subjectKey\` varchar(120),
    \`patientId\` int,
    \`name\` varchar(255) NOT NULL,
    \`dob\` varchar(10) NOT NULL,
    \`phone\` varchar(30),
    \`email\` varchar(320),
    \`language\` varchar(2) NOT NULL DEFAULT 'en',
    \`forms\` json NOT NULL,
    \`clinicId\` int,
    \`status\` ENUM('waiting','opened','in_progress','completed','filed','cancelled') NOT NULL DEFAULT 'waiting',
    \`sentVia\` varchar(10),
    \`sentAt\` datetime,
    \`sendCount\` int NOT NULL DEFAULT 0,
    \`openedAt\` datetime,
    \`completedAt\` datetime,
    \`expiresAt\` datetime NOT NULL,
    \`failedDobAttempts\` int NOT NULL DEFAULT 0,
    \`lockedUntil\` datetime,
    \`answers\` json,
    \`taskId\` int,
    \`bookingRequestId\` int,
    \`filedAt\` datetime,
    \`filedByUserId\` int,
    \`createdByUserId\` int,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    \`updatedAt\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY \`intakePackets_tokenHash_unique\` (\`tokenHash\`),
    INDEX \`intakePackets_status_idx\` (\`status\`, \`createdAt\`),
    INDEX \`intakePackets_subject_idx\` (\`subjectKey\`),
    CONSTRAINT \`intakePackets_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`),
    CONSTRAINT \`intakePackets_clinicId_fk\` FOREIGN KEY (\`clinicId\`) REFERENCES \`clinics\`(\`id\`),
    CONSTRAINT \`intakePackets_filedByUserId_fk\` FOREIGN KEY (\`filedByUserId\`) REFERENCES \`users\`(\`id\`),
    CONSTRAINT \`intakePackets_createdByUserId_fk\` FOREIGN KEY (\`createdByUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "intakeSignatures", sql: `CREATE TABLE IF NOT EXISTS \`intakeSignatures\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`packetId\` int NOT NULL,
    \`formKey\` varchar(40) NOT NULL,
    \`formTitle\` varchar(255) NOT NULL,
    \`language\` varchar(2) NOT NULL,
    \`formVersion\` int NOT NULL,
    \`snapshot\` mediumtext NOT NULL,
    \`textHash\` varchar(64) NOT NULL,
    \`signerName\` varchar(160) NOT NULL,
    \`signerRelation\` varchar(20) NOT NULL,
    \`method\` varchar(10) NOT NULL,
    \`signatureFileId\` int,
    \`signedAt\` datetime NOT NULL,
    \`ip\` varchar(64),
    \`userAgent\` varchar(255),
    \`docHash\` varchar(64) NOT NULL,
    UNIQUE KEY \`intakeSignatures_packet_form_unique\` (\`packetId\`, \`formKey\`),
    CONSTRAINT \`intakeSignatures_packetId_fk\` FOREIGN KEY (\`packetId\`) REFERENCES \`intakePackets\`(\`id\`))` },
  { label: "intakeFiles", sql: `CREATE TABLE IF NOT EXISTS \`intakeFiles\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`packetId\` int NOT NULL,
    \`kind\` varchar(30) NOT NULL,
    \`mime\` varchar(40) NOT NULL,
    \`data\` mediumtext NOT NULL,
    \`size\` int NOT NULL,
    \`sha256\` varchar(64) NOT NULL,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    INDEX \`intakeFiles_packet_idx\` (\`packetId\`),
    CONSTRAINT \`intakeFiles_packetId_fk\` FOREIGN KEY (\`packetId\`) REFERENCES \`intakePackets\`(\`id\`))` },
  { label: "intakeEvents", sql: `CREATE TABLE IF NOT EXISTS \`intakeEvents\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`packetId\` int NOT NULL,
    \`at\` datetime NOT NULL,
    \`type\` varchar(30) NOT NULL,
    \`userId\` int,
    \`ip\` varchar(64),
    \`userAgent\` varchar(255),
    \`detail\` varchar(255),
    INDEX \`intakeEvents_packet_idx\` (\`packetId\`, \`at\`),
    CONSTRAINT \`intakeEvents_packetId_fk\` FOREIGN KEY (\`packetId\`) REFERENCES \`intakePackets\`(\`id\`),
    CONSTRAINT \`intakeEvents_userId_fk\` FOREIGN KEY (\`userId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "consentEnrollments", sql: `CREATE TABLE IF NOT EXISTS \`consentEnrollments\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`subjectKey\` varchar(120),
    \`patientId\` int,
    \`name\` varchar(255) NOT NULL,
    \`dob\` varchar(10),
    \`program\` varchar(10) NOT NULL,
    \`status\` varchar(12) NOT NULL DEFAULT 'waiting',
    \`packetId\` int,
    \`consentedAt\` datetime NOT NULL,
    \`enrolledAt\` datetime,
    \`lastCheckedAt\` datetime,
    \`note\` varchar(255),
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    \`updatedAt\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    INDEX \`consentEnrollments_status_idx\` (\`status\`),
    INDEX \`consentEnrollments_subject_idx\` (\`subjectKey\`),
    CONSTRAINT \`consentEnrollments_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`),
    CONSTRAINT \`consentEnrollments_packetId_fk\` FOREIGN KEY (\`packetId\`) REFERENCES \`intakePackets\`(\`id\`))` },
  // Documents (our own DocuSign), added 2026-09-30.
  { label: "documents", sql: `CREATE TABLE IF NOT EXISTS \`documents\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`title\` varchar(255) NOT NULL,
    \`isTemplate\` boolean NOT NULL DEFAULT false,
    \`templateId\` int,
    \`status\` varchar(12) NOT NULL DEFAULT 'draft',
    \`fileKey\` varchar(255),
    \`fileName\` varchar(255),
    \`fileSize\` int,
    \`fileSha256\` varchar(64),
    \`pages\` json,
    \`fields\` json,
    \`finalKey\` varchar(255),
    \`finalSha256\` varchar(64),
    \`subjectKey\` varchar(120),
    \`patientId\` int,
    \`clinicId\` int,
    \`message\` varchar(1000),
    \`createdByUserId\` int NOT NULL,
    \`updatedByUserId\` int,
    \`sentAt\` datetime,
    \`completedAt\` datetime,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    \`updatedAt\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    INDEX \`documents_status_idx\` (\`status\`, \`updatedAt\`),
    INDEX \`documents_creator_idx\` (\`createdByUserId\`, \`status\`),
    INDEX \`documents_subject_idx\` (\`subjectKey\`),
    CONSTRAINT \`documents_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`),
    CONSTRAINT \`documents_clinicId_fk\` FOREIGN KEY (\`clinicId\`) REFERENCES \`clinics\`(\`id\`),
    CONSTRAINT \`documents_createdByUserId_fk\` FOREIGN KEY (\`createdByUserId\`) REFERENCES \`users\`(\`id\`),
    CONSTRAINT \`documents_updatedByUserId_fk\` FOREIGN KEY (\`updatedByUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "documentSigners", sql: `CREATE TABLE IF NOT EXISTS \`documentSigners\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`documentId\` int NOT NULL,
    \`userId\` int NOT NULL,
    \`sortOrder\` int NOT NULL DEFAULT 0,
    \`status\` varchar(10) NOT NULL DEFAULT 'pending',
    \`taskId\` int,
    \`signedAt\` datetime,
    \`ip\` varchar(64),
    \`userAgent\` varchar(255),
    INDEX \`documentSigners_user_idx\` (\`userId\`, \`status\`),
    INDEX \`documentSigners_doc_idx\` (\`documentId\`),
    CONSTRAINT \`documentSigners_documentId_fk\` FOREIGN KEY (\`documentId\`) REFERENCES \`documents\`(\`id\`),
    CONSTRAINT \`documentSigners_userId_fk\` FOREIGN KEY (\`userId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "documentSignatures", sql: `CREATE TABLE IF NOT EXISTS \`documentSignatures\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`documentId\` int NOT NULL,
    \`fieldId\` varchar(40) NOT NULL,
    \`userId\` int NOT NULL,
    \`kind\` varchar(10) NOT NULL,
    \`png\` mediumtext NOT NULL,
    \`sha256\` varchar(64) NOT NULL,
    \`signedAt\` datetime NOT NULL,
    \`ip\` varchar(64),
    \`userAgent\` varchar(255),
    INDEX \`documentSignatures_doc_idx\` (\`documentId\`),
    CONSTRAINT \`documentSignatures_documentId_fk\` FOREIGN KEY (\`documentId\`) REFERENCES \`documents\`(\`id\`),
    CONSTRAINT \`documentSignatures_userId_fk\` FOREIGN KEY (\`userId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "documentEvents", sql: `CREATE TABLE IF NOT EXISTS \`documentEvents\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`documentId\` int NOT NULL,
    \`at\` datetime NOT NULL,
    \`type\` varchar(30) NOT NULL,
    \`userId\` int,
    \`ip\` varchar(64),
    \`userAgent\` varchar(255),
    \`detail\` varchar(255),
    INDEX \`documentEvents_doc_idx\` (\`documentId\`, \`at\`),
    CONSTRAINT \`documentEvents_documentId_fk\` FOREIGN KEY (\`documentId\`) REFERENCES \`documents\`(\`id\`),
    CONSTRAINT \`documentEvents_userId_fk\` FOREIGN KEY (\`userId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "userSignatures", sql: `CREATE TABLE IF NOT EXISTS \`userSignatures\` (
    \`userId\` int NOT NULL PRIMARY KEY,
    \`signaturePng\` mediumtext,
    \`initialsPng\` mediumtext,
    \`updatedAt\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT \`userSignatures_userId_fk\` FOREIGN KEY (\`userId\`) REFERENCES \`users\`(\`id\`))` },
  // Provider signatures staff may apply with the provider's approval, added 2026-09-30.
  { label: "providerSignatures", sql: `CREATE TABLE IF NOT EXISTS \`providerSignatures\` (
    \`providerUserId\` int NOT NULL PRIMARY KEY,
    \`signaturePng\` mediumtext,
    \`initialsPng\` mediumtext,
    \`enabled\` boolean NOT NULL DEFAULT true,
    \`updatedByUserId\` int,
    \`updatedAt\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT \`providerSignatures_providerUserId_fk\` FOREIGN KEY (\`providerUserId\`) REFERENCES \`users\`(\`id\`),
    CONSTRAINT \`providerSignatures_updatedByUserId_fk\` FOREIGN KEY (\`updatedByUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "providerSignatureDelegates", sql: `CREATE TABLE IF NOT EXISTS \`providerSignatureDelegates\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`providerUserId\` int NOT NULL,
    \`delegateUserId\` int NOT NULL,
    \`createdByUserId\` int,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    UNIQUE KEY \`providerSignatureDelegates_pair_unique\` (\`providerUserId\`, \`delegateUserId\`),
    INDEX \`providerSignatureDelegates_delegate_idx\` (\`delegateUserId\`),
    CONSTRAINT \`providerSignatureDelegates_providerUserId_fk\` FOREIGN KEY (\`providerUserId\`) REFERENCES \`users\`(\`id\`),
    CONSTRAINT \`providerSignatureDelegates_delegateUserId_fk\` FOREIGN KEY (\`delegateUserId\`) REFERENCES \`users\`(\`id\`),
    CONSTRAINT \`providerSignatureDelegates_createdByUserId_fk\` FOREIGN KEY (\`createdByUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "coverageOnFile", sql: `CREATE TABLE IF NOT EXISTS \`coverageOnFile\` (
    \`subjectKey\` varchar(120) NOT NULL PRIMARY KEY,
    \`patientId\` int,
    \`payerId\` varchar(40) NOT NULL,
    \`payerName\` varchar(160),
    \`memberId\` varchar(60) NOT NULL,
    \`groupNumber\` varchar(60),
    \`source\` varchar(20) NOT NULL,
    \`updatedByUserId\` int,
    \`updatedAt\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT \`coverageOnFile_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`),
    CONSTRAINT \`coverageOnFile_updatedByUserId_fk\` FOREIGN KEY (\`updatedByUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "eligibilityChecks", sql: `CREATE TABLE IF NOT EXISTS \`eligibilityChecks\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`subjectKey\` varchar(120) NOT NULL,
    \`patientId\` int,
    \`patientName\` varchar(255),
    \`payerId\` varchar(40) NOT NULL,
    \`payerName\` varchar(160),
    \`memberId\` varchar(60) NOT NULL,
    \`asOfDate\` varchar(10) NOT NULL,
    \`trigger\` varchar(10) NOT NULL,
    \`mode\` varchar(12) NOT NULL,
    \`clinicId\` int,
    \`availityId\` varchar(64),
    \`status\` ENUM('pending','complete','error') NOT NULL DEFAULT 'pending',
    \`statusCode\` varchar(4),
    \`summary\` json,
    \`raw\` mediumtext,
    \`error\` varchar(500),
    \`requestedByUserId\` int,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    \`updatedAt\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    INDEX \`eligibilityChecks_subject_idx\` (\`subjectKey\`, \`createdAt\`),
    INDEX \`eligibilityChecks_date_idx\` (\`asOfDate\`, \`trigger\`),
    INDEX \`eligibilityChecks_status_idx\` (\`status\`, \`createdAt\`),
    CONSTRAINT \`eligibilityChecks_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`),
    CONSTRAINT \`eligibilityChecks_clinicId_fk\` FOREIGN KEY (\`clinicId\`) REFERENCES \`clinics\`(\`id\`),
    CONSTRAINT \`eligibilityChecks_requestedByUserId_fk\` FOREIGN KEY (\`requestedByUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "fhirPatients", sql: `CREATE TABLE IF NOT EXISTS \`fhirPatients\` (
    \`fhirId\` varchar(128) NOT NULL PRIMARY KEY,
    \`subjectKey\` varchar(120) NOT NULL,
    \`patientId\` int,
    \`name\` varchar(255),
    \`dob\` varchar(10),
    \`sex\` ENUM('F','M','X'),
    \`phone\` varchar(40),
    \`email\` varchar(320),
    \`address\` varchar(255),
    \`mrn\` varchar(64),
    \`syncedAt\` datetime NOT NULL,
    INDEX \`fhirPatients_subject_idx\` (\`subjectKey\`),
    INDEX \`fhirPatients_name_idx\` (\`name\`),
    CONSTRAINT \`fhirPatients_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`))` },
  { label: "fhirResources", sql: `CREATE TABLE IF NOT EXISTS \`fhirResources\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`resourceType\` varchar(40) NOT NULL,
    \`section\` varchar(60) NOT NULL,
    \`fhirId\` varchar(128) NOT NULL,
    \`patientFhirId\` varchar(128),
    \`subjectKey\` varchar(120),
    \`title\` varchar(255),
    \`value\` varchar(255),
    \`status\` varchar(40),
    \`date\` varchar(10),
    \`code\` varchar(80),
    \`raw\` mediumtext,
    \`lastUpdated\` datetime,
    \`syncedAt\` datetime NOT NULL,
    UNIQUE KEY \`fhirResources_type_id_unique\` (\`resourceType\`, \`fhirId\`),
    INDEX \`fhirResources_subject_idx\` (\`subjectKey\`, \`section\`, \`date\`),
    INDEX \`fhirResources_synced_idx\` (\`syncedAt\`),
    INDEX \`fhirResources_section_idx\` (\`section\`, \`subjectKey\`))` },
  { label: "faxes", sql: `CREATE TABLE IF NOT EXISTS \`faxes\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`mailbox\` varchar(10) NOT NULL,
    \`gmailId\` varchar(64) NOT NULL,
    \`threadId\` varchar(64),
    \`messageIdHeader\` varchar(255),
    \`fromEmail\` varchar(320),
    \`fromName\` varchar(255),
    \`fromNumber\` varchar(20),
    \`subject\` varchar(255),
    \`receivedAt\` datetime NOT NULL,
    \`attachmentId\` text,
    \`filename\` varchar(255),
    \`mimeType\` varchar(80),
    \`sizeBytes\` int,
    \`pages\` int,
    \`status\` ENUM('new','needs_patient','to_file','filed','not_patient') NOT NULL,
    \`docType\` varchar(30),
    \`aiPatientName\` varchar(255),
    \`aiDob\` varchar(10),
    \`aiSender\` varchar(255),
    \`aiSummary\` varchar(255),
    \`aiError\` varchar(255),
    \`aiAt\` datetime,
    \`suggestedKey\` varchar(120),
    \`suggestedName\` varchar(255),
    \`subjectKey\` varchar(120),
    \`patientId\` int,
    \`patientName\` varchar(255),
    \`matchMethod\` varchar(20),
    \`taskId\` int,
    \`filedByUserId\` int,
    \`filedAt\` datetime,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    UNIQUE KEY \`faxes_gmailId_unique\` (\`gmailId\`),
    INDEX \`faxes_status_idx\` (\`status\`, \`receivedAt\`),
    CONSTRAINT \`faxes_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`),
    CONSTRAINT \`faxes_filedByUserId_fk\` FOREIGN KEY (\`filedByUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "rcCallStats", sql: `CREATE TABLE IF NOT EXISTS \`rcCallStats\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`rcId\` varchar(120) NOT NULL,
    \`startedAt\` datetime NOT NULL,
    \`workDate\` varchar(10) NOT NULL,
    \`direction\` ENUM('outbound','inbound') NOT NULL,
    \`durationSec\` int NOT NULL DEFAULT 0,
    \`result\` varchar(60),
    \`answered\` boolean NOT NULL DEFAULT false,
    \`missed\` boolean NOT NULL DEFAULT false,
    \`extensionId\` varchar(40),
    \`extensionName\` varchar(120),
    \`extensionEmail\` varchar(320),
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    UNIQUE KEY \`rcCallStats_rcId_unique\` (\`rcId\`),
    INDEX \`rcCallStats_date_idx\` (\`workDate\`),
    INDEX \`rcCallStats_ext_date_idx\` (\`extensionId\`, \`workDate\`))` },
  { label: "emailContacts", sql: `CREATE TABLE IF NOT EXISTS \`emailContacts\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`email\` varchar(320) NOT NULL,
    \`kind\` ENUM('patient','ignore') NOT NULL,
    \`patientId\` int,
    \`subjectKey\` varchar(120),
    \`name\` varchar(255),
    \`source\` varchar(20) NOT NULL,
    \`createdByUserId\` int,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    UNIQUE KEY \`emailContacts_email_unique\` (\`email\`),
    CONSTRAINT \`emailContacts_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`),
    CONSTRAINT \`emailContacts_createdByUserId_fk\` FOREIGN KEY (\`createdByUserId\`) REFERENCES \`users\`(\`id\`))` },
  // Added 2026-09-25: RingCentral connection settings + the call log.
  { label: "appSettings", sql: `CREATE TABLE IF NOT EXISTS \`appSettings\` (
    \`key\` varchar(80) PRIMARY KEY,
    \`value\` json NOT NULL,
    \`updatedByUserId\` int,
    \`updatedAt\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT \`appSettings_updatedByUserId_fk\` FOREIGN KEY (\`updatedByUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "phoneCalls", sql: `CREATE TABLE IF NOT EXISTS \`phoneCalls\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`userId\` int NOT NULL,
    \`direction\` ENUM('outbound','inbound') NOT NULL,
    \`phoneNumber\` varchar(20) NOT NULL,
    \`patientId\` int,
    \`subjectKey\` varchar(120),
    \`contactName\` varchar(255),
    \`startedAt\` datetime NOT NULL,
    \`durationSec\` int NOT NULL DEFAULT 0,
    \`result\` varchar(60),
    \`outcome\` varchar(30),
    \`note\` text,
    \`source\` varchar(40),
    \`rcSessionId\` varchar(120),
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    UNIQUE KEY \`phoneCalls_rcSessionId_unique\` (\`rcSessionId\`),
    INDEX \`phoneCalls_phone_idx\` (\`phoneNumber\`),
    INDEX \`phoneCalls_patient_idx\` (\`patientId\`),
    INDEX \`phoneCalls_subject_idx\` (\`subjectKey\`),
    CONSTRAINT \`phoneCalls_userId_fk\` FOREIGN KEY (\`userId\`) REFERENCES \`users\`(\`id\`),
    CONSTRAINT \`phoneCalls_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`))` },
  // Patient folders (added 2026-09-30): files staff put in a patient's folder.
  { label: "patientFiles", sql: `CREATE TABLE IF NOT EXISTS \`patientFiles\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`subjectKey\` varchar(120) NOT NULL,
    \`patientId\` int,
    \`clinicId\` int,
    \`fileType\` varchar(24) NOT NULL,
    \`title\` varchar(255) NOT NULL,
    \`note\` varchar(500),
    \`storageKey\` varchar(200) NOT NULL,
    \`fileName\` varchar(255),
    \`mimeType\` varchar(80) NOT NULL,
    \`sizeBytes\` int,
    \`status\` varchar(12) NOT NULL DEFAULT 'uploading',
    \`uploadedByUserId\` int,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    \`removedAt\` datetime,
    \`removedByUserId\` int,
    INDEX \`patientFiles_subject_idx\` (\`subjectKey\`, \`createdAt\`),
    INDEX \`patientFiles_patient_idx\` (\`patientId\`),
    CONSTRAINT \`patientFiles_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`),
    CONSTRAINT \`patientFiles_clinicId_fk\` FOREIGN KEY (\`clinicId\`) REFERENCES \`clinics\`(\`id\`),
    CONSTRAINT \`patientFiles_uploadedByUserId_fk\` FOREIGN KEY (\`uploadedByUserId\`) REFERENCES \`users\`(\`id\`),
    CONSTRAINT \`patientFiles_removedByUserId_fk\` FOREIGN KEY (\`removedByUserId\`) REFERENCES \`users\`(\`id\`))` },
  // Program suggestions from diagnoses, waiting for an approver (added 2026-10-01).
  { label: "programSuggestions", sql: `CREATE TABLE IF NOT EXISTS \`programSuggestions\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`subjectKey\` varchar(120) NOT NULL,
    \`patientId\` int,
    \`name\` varchar(255) NOT NULL,
    \`dob\` varchar(10),
    \`clinicId\` int,
    \`program\` varchar(10) NOT NULL,
    \`status\` varchar(12) NOT NULL DEFAULT 'pending',
    \`reason\` varchar(500) NOT NULL,
    \`diagnoses\` json,
    \`fingerprint\` varchar(255) NOT NULL,
    \`lastVisit\` varchar(10),
    \`decidedByUserId\` int,
    \`decidedAt\` datetime,
    \`decisionNote\` varchar(255),
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    \`updatedAt\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    INDEX \`programSuggestions_status_idx\` (\`status\`, \`clinicId\`),
    INDEX \`programSuggestions_subject_idx\` (\`subjectKey\`, \`program\`),
    CONSTRAINT \`programSuggestions_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`),
    CONSTRAINT \`programSuggestions_clinicId_fk\` FOREIGN KEY (\`clinicId\`) REFERENCES \`clinics\`(\`id\`),
    CONSTRAINT \`programSuggestions_decidedByUserId_fk\` FOREIGN KEY (\`decidedByUserId\`) REFERENCES \`users\`(\`id\`))` },
  // Latest smoking status and BMI per Practice Fusion chart (added 2026-10-01, Testing tab).
  { label: "chartFacts", sql: `CREATE TABLE IF NOT EXISTS \`chartFacts\` (
    \`patientFhirId\` varchar(128) NOT NULL PRIMARY KEY,
    \`smokingValue\` varchar(160),
    \`smokingDate\` varchar(10),
    \`bmiValue\` varchar(60),
    \`bmiDate\` varchar(10),
    \`updatedAt\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP)` },
  // Provider teams (added 2026-09-30): who gets a provider's patient emails.
  { label: "providerTeamMembers", sql: `CREATE TABLE IF NOT EXISTS \`providerTeamMembers\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`providerId\` int NOT NULL,
    \`userId\` int NOT NULL,
    \`createdByUserId\` int,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    UNIQUE KEY \`providerTeamMembers_pair_unique\` (\`providerId\`, \`userId\`),
    INDEX \`providerTeamMembers_user_idx\` (\`userId\`),
    CONSTRAINT \`providerTeamMembers_providerId_fk\` FOREIGN KEY (\`providerId\`) REFERENCES \`providers\`(\`id\`),
    CONSTRAINT \`providerTeamMembers_userId_fk\` FOREIGN KEY (\`userId\`) REFERENCES \`users\`(\`id\`),
    CONSTRAINT \`providerTeamMembers_createdByUserId_fk\` FOREIGN KEY (\`createdByUserId\`) REFERENCES \`users\`(\`id\`))` },
  // Square payments (added 2026-09-30).
  { label: "squareCustomers", sql: `CREATE TABLE IF NOT EXISTS \`squareCustomers\` (
    \`id\` varchar(64) NOT NULL PRIMARY KEY,
    \`givenName\` varchar(120),
    \`familyName\` varchar(120),
    \`phone\` varchar(40),
    \`email\` varchar(320),
    \`subjectKey\` varchar(120),
    \`patientName\` varchar(255),
    \`matchedBy\` varchar(12),
    \`suggestKey\` varchar(120),
    \`suggestName\` varchar(255),
    \`syncedAt\` datetime NOT NULL,
    INDEX \`squareCustomers_subject_idx\` (\`subjectKey\`))` },
  { label: "squarePayments", sql: `CREATE TABLE IF NOT EXISTS \`squarePayments\` (
    \`id\` varchar(64) NOT NULL PRIMARY KEY,
    \`createdAt\` datetime NOT NULL,
    \`updatedAtSq\` datetime,
    \`status\` varchar(20) NOT NULL,
    \`sourceType\` varchar(30),
    \`amountCents\` int NOT NULL DEFAULT 0,
    \`tipCents\` int NOT NULL DEFAULT 0,
    \`totalCents\` int NOT NULL DEFAULT 0,
    \`refundedCents\` int NOT NULL DEFAULT 0,
    \`feeCents\` int NOT NULL DEFAULT 0,
    \`cardBrand\` varchar(30),
    \`cardLast4\` varchar(4),
    \`customerId\` varchar(64),
    \`orderId\` varchar(64),
    \`locationId\` varchar(64),
    \`deviceId\` varchar(64),
    \`deviceName\` varchar(120),
    \`teamMemberId\` varchar(64),
    \`items\` varchar(500),
    \`note\` varchar(500),
    \`receiptUrl\` varchar(500),
    \`receiptNumber\` varchar(20),
    \`category\` varchar(20),
    \`categorySource\` varchar(10),
    \`subjectKey\` varchar(120),
    \`patientId\` int,
    \`patientName\` varchar(255),
    \`matchSource\` varchar(10),
    \`clinicId\` int,
    \`clinicSource\` varchar(10),
    \`requestId\` int,
    \`memo\` varchar(500),
    \`linkedByUserId\` int,
    \`linkedAt\` datetime,
    \`syncedAt\` datetime NOT NULL,
    INDEX \`squarePayments_created_idx\` (\`createdAt\`),
    INDEX \`squarePayments_subject_idx\` (\`subjectKey\`, \`createdAt\`),
    INDEX \`squarePayments_customer_idx\` (\`customerId\`),
    INDEX \`squarePayments_order_idx\` (\`orderId\`),
    INDEX \`squarePayments_clinic_idx\` (\`clinicId\`, \`createdAt\`),
    INDEX \`squarePayments_device_idx\` (\`deviceId\`),
    CONSTRAINT \`squarePayments_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`),
    CONSTRAINT \`squarePayments_clinicId_fk\` FOREIGN KEY (\`clinicId\`) REFERENCES \`clinics\`(\`id\`),
    CONSTRAINT \`squarePayments_linkedByUserId_fk\` FOREIGN KEY (\`linkedByUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "squareRefunds", sql: `CREATE TABLE IF NOT EXISTS \`squareRefunds\` (
    \`id\` varchar(64) NOT NULL PRIMARY KEY,
    \`paymentId\` varchar(64) NOT NULL,
    \`status\` varchar(20) NOT NULL,
    \`amountCents\` int NOT NULL DEFAULT 0,
    \`reason\` varchar(255),
    \`createdAt\` datetime NOT NULL,
    \`syncedAt\` datetime NOT NULL,
    INDEX \`squareRefunds_payment_idx\` (\`paymentId\`),
    INDEX \`squareRefunds_created_idx\` (\`createdAt\`))` },
  { label: "squareRequests", sql: `CREATE TABLE IF NOT EXISTS \`squareRequests\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`kind\` ENUM('link','terminal') NOT NULL,
    \`squareId\` varchar(64),
    \`orderId\` varchar(64),
    \`url\` varchar(500),
    \`amountCents\` int NOT NULL,
    \`category\` varchar(20) NOT NULL,
    \`purpose\` varchar(255),
    \`subjectKey\` varchar(120),
    \`patientId\` int,
    \`patientName\` varchar(255),
    \`clinicId\` int,
    \`deviceId\` varchar(64),
    \`status\` varchar(12) NOT NULL DEFAULT 'open',
    \`squareStatus\` varchar(24),
    \`paymentId\` varchar(64),
    \`sentVia\` varchar(8),
    \`sentTo\` varchar(64),
    \`createdByUserId\` int,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    \`updatedAt\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    \`paidAt\` datetime,
    INDEX \`squareRequests_subject_idx\` (\`subjectKey\`, \`createdAt\`),
    INDEX \`squareRequests_status_idx\` (\`status\`, \`createdAt\`),
    INDEX \`squareRequests_order_idx\` (\`orderId\`),
    INDEX \`squareRequests_square_idx\` (\`squareId\`),
    CONSTRAINT \`squareRequests_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`),
    CONSTRAINT \`squareRequests_clinicId_fk\` FOREIGN KEY (\`clinicId\`) REFERENCES \`clinics\`(\`id\`),
    CONSTRAINT \`squareRequests_createdByUserId_fk\` FOREIGN KEY (\`createdByUserId\`) REFERENCES \`users\`(\`id\`))` },
  // Condition library, CCM care plans and patient education (added 2026-10-01).
  { label: "conditionContent", sql: `CREATE TABLE IF NOT EXISTS \`conditionContent\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`conditionKey\` varchar(40) NOT NULL,
    \`content\` json NOT NULL,
    \`status\` varchar(12) NOT NULL DEFAULT 'draft',
    \`version\` int NOT NULL DEFAULT 1,
    \`approvedByUserId\` int,
    \`approvedByName\` varchar(255),
    \`approvedAt\` datetime,
    \`updatedByUserId\` int,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    \`updatedAt\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY \`conditionContent_conditionKey_unique\` (\`conditionKey\`),
    CONSTRAINT \`conditionContent_approvedByUserId_fk\` FOREIGN KEY (\`approvedByUserId\`) REFERENCES \`users\`(\`id\`),
    CONSTRAINT \`conditionContent_updatedByUserId_fk\` FOREIGN KEY (\`updatedByUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "conditionContentHistory", sql: `CREATE TABLE IF NOT EXISTS \`conditionContentHistory\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`conditionKey\` varchar(40) NOT NULL,
    \`version\` int NOT NULL,
    \`content\` json NOT NULL,
    \`approvedByUserId\` int,
    \`approvedByName\` varchar(255),
    \`approvedAt\` datetime NOT NULL,
    INDEX \`conditionContentHistory_key_idx\` (\`conditionKey\`, \`version\`),
    CONSTRAINT \`conditionContentHistory_approvedByUserId_fk\` FOREIGN KEY (\`approvedByUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "patientCarePlans", sql: `CREATE TABLE IF NOT EXISTS \`patientCarePlans\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`patientId\` int NOT NULL,
    \`problems\` json NOT NULL,
    \`general\` json NOT NULL,
    \`version\` int NOT NULL DEFAULT 1,
    \`signedVersion\` int,
    \`signedByUserId\` int,
    \`signedByName\` varchar(255),
    \`signedAt\` datetime,
    \`lastReviewedAt\` datetime,
    \`lastReviewedByUserId\` int,
    \`lastReviewedMonth\` varchar(7),
    \`createdByUserId\` int,
    \`updatedByUserId\` int,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    \`updatedAt\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY \`patientCarePlans_patientId_unique\` (\`patientId\`),
    CONSTRAINT \`patientCarePlans_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`),
    CONSTRAINT \`patientCarePlans_signedByUserId_fk\` FOREIGN KEY (\`signedByUserId\`) REFERENCES \`users\`(\`id\`),
    CONSTRAINT \`patientCarePlans_lastReviewedByUserId_fk\` FOREIGN KEY (\`lastReviewedByUserId\`) REFERENCES \`users\`(\`id\`),
    CONSTRAINT \`patientCarePlans_createdByUserId_fk\` FOREIGN KEY (\`createdByUserId\`) REFERENCES \`users\`(\`id\`),
    CONSTRAINT \`patientCarePlans_updatedByUserId_fk\` FOREIGN KEY (\`updatedByUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "patientCarePlanSignatures", sql: `CREATE TABLE IF NOT EXISTS \`patientCarePlanSignatures\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`planId\` int NOT NULL,
    \`patientId\` int NOT NULL,
    \`version\` int NOT NULL,
    \`snapshot\` json NOT NULL,
    \`signedByUserId\` int NOT NULL,
    \`signedByName\` varchar(255) NOT NULL,
    \`signedAt\` datetime NOT NULL,
    INDEX \`patientCarePlanSignatures_plan_idx\` (\`planId\`),
    CONSTRAINT \`patientCarePlanSignatures_planId_fk\` FOREIGN KEY (\`planId\`) REFERENCES \`patientCarePlans\`(\`id\`),
    CONSTRAINT \`patientCarePlanSignatures_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`),
    CONSTRAINT \`patientCarePlanSignatures_signedByUserId_fk\` FOREIGN KEY (\`signedByUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "educationSends", sql: `CREATE TABLE IF NOT EXISTS \`educationSends\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`code\` varchar(16),
    \`subjectKey\` varchar(120) NOT NULL,
    \`patientId\` int,
    \`conditionKeys\` json NOT NULL,
    \`versions\` json,
    \`language\` varchar(5) NOT NULL DEFAULT 'en',
    \`channel\` varchar(8) NOT NULL,
    \`ccmTaskId\` int,
    \`sentByUserId\` int,
    \`openedAt\` datetime,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    UNIQUE KEY \`educationSends_code_unique\` (\`code\`),
    INDEX \`educationSends_subject_idx\` (\`subjectKey\`, \`createdAt\`),
    CONSTRAINT \`educationSends_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`),
    CONSTRAINT \`educationSends_ccmTaskId_fk\` FOREIGN KEY (\`ccmTaskId\`) REFERENCES \`ccmTasks\`(\`id\`),
    CONSTRAINT \`educationSends_sentByUserId_fk\` FOREIGN KEY (\`sentByUserId\`) REFERENCES \`users\`(\`id\`))` },
  // Staff set their usual week; later changes are requests (added 2026-10-02).
  { label: "scheduleRequests", sql: `CREATE TABLE IF NOT EXISTS \`scheduleRequests\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`userId\` int NOT NULL,
    \`pattern\` json NOT NULL,
    \`effectiveFrom\` varchar(10) NOT NULL,
    \`kind\` varchar(8) NOT NULL,
    \`status\` varchar(10) NOT NULL,
    \`note\` varchar(500),
    \`approverUserId\` int,
    \`managerNote\` varchar(500),
    \`decidedByUserId\` int,
    \`decidedAt\` datetime,
    \`shiftsRemoved\` int,
    \`shiftsAdded\` int,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    \`updatedAt\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    INDEX \`scheduleRequests_user_idx\` (\`userId\`, \`createdAt\`),
    INDEX \`scheduleRequests_status_idx\` (\`status\`),
    CONSTRAINT \`scheduleRequests_userId_fk\` FOREIGN KEY (\`userId\`) REFERENCES \`users\`(\`id\`),
    CONSTRAINT \`scheduleRequests_approverUserId_fk\` FOREIGN KEY (\`approverUserId\`) REFERENCES \`users\`(\`id\`),
    CONSTRAINT \`scheduleRequests_decidedByUserId_fk\` FOREIGN KEY (\`decidedByUserId\`) REFERENCES \`users\`(\`id\`))` },
  // Internal messaging (added 2026-10-02).
  { label: "chatConversations", sql: `CREATE TABLE IF NOT EXISTS \`chatConversations\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`kind\` varchar(10) NOT NULL,
    \`title\` varchar(160),
    \`uniqueKey\` varchar(40),
    \`clinicId\` int,
    \`providerId\` int,
    \`subjectKey\` varchar(120),
    \`patientId\` int,
    \`createdByUserId\` int,
    \`lastMessageAt\` datetime,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    UNIQUE KEY \`chatConversations_uniqueKey_unique\` (\`uniqueKey\`),
    INDEX \`chatConversations_kind_idx\` (\`kind\`),
    INDEX \`chatConversations_subject_idx\` (\`subjectKey\`),
    CONSTRAINT \`chatConversations_clinicId_fk\` FOREIGN KEY (\`clinicId\`) REFERENCES \`clinics\`(\`id\`),
    CONSTRAINT \`chatConversations_providerId_fk\` FOREIGN KEY (\`providerId\`) REFERENCES \`providers\`(\`id\`),
    CONSTRAINT \`chatConversations_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`),
    CONSTRAINT \`chatConversations_createdByUserId_fk\` FOREIGN KEY (\`createdByUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "chatMembers", sql: `CREATE TABLE IF NOT EXISTS \`chatMembers\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`conversationId\` int NOT NULL,
    \`userId\` int NOT NULL,
    \`lastReadAt\` datetime,
    \`leftAt\` datetime,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    UNIQUE KEY \`chatMembers_pair_unique\` (\`conversationId\`, \`userId\`),
    INDEX \`chatMembers_user_idx\` (\`userId\`),
    CONSTRAINT \`chatMembers_conversationId_fk\` FOREIGN KEY (\`conversationId\`) REFERENCES \`chatConversations\`(\`id\`),
    CONSTRAINT \`chatMembers_userId_fk\` FOREIGN KEY (\`userId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "chatMessages", sql: `CREATE TABLE IF NOT EXISTS \`chatMessages\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`conversationId\` int NOT NULL,
    \`userId\` int NOT NULL,
    \`body\` text NOT NULL,
    \`subjectKey\` varchar(120),
    \`patientId\` int,
    \`patientName\` varchar(255),
    \`taskId\` int,
    \`deletedAt\` datetime,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    INDEX \`chatMessages_conv_idx\` (\`conversationId\`, \`id\`),
    CONSTRAINT \`chatMessages_conversationId_fk\` FOREIGN KEY (\`conversationId\`) REFERENCES \`chatConversations\`(\`id\`),
    CONSTRAINT \`chatMessages_userId_fk\` FOREIGN KEY (\`userId\`) REFERENCES \`users\`(\`id\`),
    CONSTRAINT \`chatMessages_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`))` },
  // Injections given in the office, for the providers' daily reports (added 2026-10-02).
  { label: "injections", sql: `CREATE TABLE IF NOT EXISTS \`injections\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`subjectKey\` varchar(120) NOT NULL,
    \`patientId\` int,
    \`patientName\` varchar(255) NOT NULL,
    \`dob\` varchar(10),
    \`clinicId\` int,
    \`providerId\` int,
    \`kind\` varchar(20) NOT NULL,
    \`label\` varchar(80),
    \`seriesNumber\` int,
    \`givenOn\` varchar(10) NOT NULL,
    \`note\` varchar(255),
    \`givenByUserId\` int NOT NULL,
    \`removedAt\` datetime,
    \`removedByUserId\` int,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    INDEX \`injections_day_idx\` (\`givenOn\`),
    INDEX \`injections_subject_idx\` (\`subjectKey\`, \`kind\`),
    CONSTRAINT \`injections_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`),
    CONSTRAINT \`injections_clinicId_fk\` FOREIGN KEY (\`clinicId\`) REFERENCES \`clinics\`(\`id\`),
    CONSTRAINT \`injections_providerId_fk\` FOREIGN KEY (\`providerId\`) REFERENCES \`providers\`(\`id\`),
    CONSTRAINT \`injections_givenByUserId_fk\` FOREIGN KEY (\`givenByUserId\`) REFERENCES \`users\`(\`id\`),
    CONSTRAINT \`injections_removedByUserId_fk\` FOREIGN KEY (\`removedByUserId\`) REFERENCES \`users\`(\`id\`))` },
  // Sending faxes through RingCentral (added 2026-10-02).
  { label: "outboundFaxes", sql: `CREATE TABLE IF NOT EXISTS \`outboundFaxes\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`clinicId\` int NOT NULL,
    \`toNumber\` varchar(10) NOT NULL,
    \`toName\` varchar(160) NOT NULL,
    \`subjectKey\` varchar(120),
    \`patientId\` int,
    \`patientName\` varchar(255),
    \`coverNote\` text,
    \`attachments\` json NOT NULL,
    \`pages\` int,
    \`status\` varchar(10) NOT NULL DEFAULT 'sending',
    \`rcMessageId\` varchar(40),
    \`rcExtensionId\` varchar(40),
    \`error\` varchar(255),
    \`sentByUserId\` int NOT NULL,
    \`resendOfId\` int,
    \`sentAt\` datetime,
    \`checkedAt\` datetime,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    INDEX \`outboundFaxes_created_idx\` (\`createdAt\`),
    INDEX \`outboundFaxes_status_idx\` (\`status\`),
    INDEX \`outboundFaxes_subject_idx\` (\`subjectKey\`),
    CONSTRAINT \`outboundFaxes_clinicId_fk\` FOREIGN KEY (\`clinicId\`) REFERENCES \`clinics\`(\`id\`),
    CONSTRAINT \`outboundFaxes_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`),
    CONSTRAINT \`outboundFaxes_sentByUserId_fk\` FOREIGN KEY (\`sentByUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "faxContacts", sql: `CREATE TABLE IF NOT EXISTS \`faxContacts\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`name\` varchar(160) NOT NULL,
    \`faxNumber\` varchar(10) NOT NULL,
    \`note\` varchar(255),
    \`createdByUserId\` int,
    \`lastUsedAt\` datetime,
    \`removedAt\` datetime,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    INDEX \`faxContacts_number_idx\` (\`faxNumber\`),
    CONSTRAINT \`faxContacts_createdByUserId_fk\` FOREIGN KEY (\`createdByUserId\`) REFERENCES \`users\`(\`id\`))` },
  // Call lists: who is calling a patient right now (added 2026-10-02).
  { label: "outreachLocks", sql: `CREATE TABLE IF NOT EXISTS \`outreachLocks\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`subjectKey\` varchar(120) NOT NULL,
    \`userId\` int NOT NULL,
    \`lockedUntil\` datetime NOT NULL,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    UNIQUE KEY \`outreachLocks_subjectKey_unique\` (\`subjectKey\`),
    CONSTRAINT \`outreachLocks_userId_fk\` FOREIGN KEY (\`userId\`) REFERENCES \`users\`(\`id\`))` },
  // Messages: @mentions and reactions (added 2026-10-02).
  { label: "chatMentions", sql: `CREATE TABLE IF NOT EXISTS \`chatMentions\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`messageId\` int NOT NULL,
    \`conversationId\` int NOT NULL,
    \`userId\` int NOT NULL,
    \`createdAt\` datetime NOT NULL,
    UNIQUE KEY \`chatMentions_pair_unique\` (\`messageId\`, \`userId\`),
    INDEX \`chatMentions_user_idx\` (\`userId\`, \`conversationId\`, \`createdAt\`),
    CONSTRAINT \`chatMentions_messageId_fk\` FOREIGN KEY (\`messageId\`) REFERENCES \`chatMessages\`(\`id\`),
    CONSTRAINT \`chatMentions_conversationId_fk\` FOREIGN KEY (\`conversationId\`) REFERENCES \`chatConversations\`(\`id\`),
    CONSTRAINT \`chatMentions_userId_fk\` FOREIGN KEY (\`userId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "chatReactions", sql: `CREATE TABLE IF NOT EXISTS \`chatReactions\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`messageId\` int NOT NULL,
    \`userId\` int NOT NULL,
    \`emoji\` varchar(16) NOT NULL,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    UNIQUE KEY \`chatReactions_one_unique\` (\`messageId\`, \`userId\`, \`emoji\`),
    CONSTRAINT \`chatReactions_messageId_fk\` FOREIGN KEY (\`messageId\`) REFERENCES \`chatMessages\`(\`id\`),
    CONSTRAINT \`chatReactions_userId_fk\` FOREIGN KEY (\`userId\`) REFERENCES \`users\`(\`id\`))` },
  // Messages: attachments, "I read this", edit history (added 2026-10-04).
  { label: "chatAttachments", sql: `CREATE TABLE IF NOT EXISTS \`chatAttachments\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`conversationId\` int NOT NULL,
    \`messageId\` int NULL,
    \`storageKey\` varchar(200) NOT NULL,
    \`fileName\` varchar(255) NOT NULL,
    \`mimeType\` varchar(80) NOT NULL,
    \`sizeBytes\` int NOT NULL,
    \`status\` varchar(12) NOT NULL DEFAULT 'uploading',
    \`uploadedByUserId\` int NOT NULL,
    \`savedFileId\` int NULL,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    INDEX \`chatAttachments_message_idx\` (\`messageId\`),
    CONSTRAINT \`chatAttachments_conversationId_fk\` FOREIGN KEY (\`conversationId\`) REFERENCES \`chatConversations\`(\`id\`),
    CONSTRAINT \`chatAttachments_messageId_fk\` FOREIGN KEY (\`messageId\`) REFERENCES \`chatMessages\`(\`id\`),
    CONSTRAINT \`chatAttachments_uploadedByUserId_fk\` FOREIGN KEY (\`uploadedByUserId\`) REFERENCES \`users\`(\`id\`),
    CONSTRAINT \`chatAttachments_savedFileId_fk\` FOREIGN KEY (\`savedFileId\`) REFERENCES \`patientFiles\`(\`id\`))` },
  { label: "chatAcks", sql: `CREATE TABLE IF NOT EXISTS \`chatAcks\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`messageId\` int NOT NULL,
    \`userId\` int NOT NULL,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    UNIQUE KEY \`chatAcks_pair_unique\` (\`messageId\`, \`userId\`),
    CONSTRAINT \`chatAcks_messageId_fk\` FOREIGN KEY (\`messageId\`) REFERENCES \`chatMessages\`(\`id\`),
    CONSTRAINT \`chatAcks_userId_fk\` FOREIGN KEY (\`userId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "chatMessageEdits", sql: `CREATE TABLE IF NOT EXISTS \`chatMessageEdits\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`messageId\` int NOT NULL,
    \`previousBody\` text NOT NULL,
    \`editedAt\` datetime NOT NULL,
    INDEX \`chatMessageEdits_message_idx\` (\`messageId\`),
    CONSTRAINT \`chatMessageEdits_messageId_fk\` FOREIGN KEY (\`messageId\`) REFERENCES \`chatMessages\`(\`id\`))` },
  // Patient texts on the practice's main number (added 2026-10-04).
  { label: "textThreads", sql: `CREATE TABLE IF NOT EXISTS \`textThreads\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`phone\` varchar(10) NOT NULL,
    \`subjectKey\` varchar(120) NULL,
    \`patientId\` int NULL,
    \`patientName\` varchar(255) NULL,
    \`clinicId\` int NULL,
    \`candidates\` json NULL,
    \`assignedUserId\` int NULL,
    \`status\` varchar(10) NOT NULL DEFAULT 'open',
    \`lastMessageAt\` datetime NULL,
    \`lastInboundAt\` datetime NULL,
    \`readAt\` datetime NULL,
    \`optedOutAt\` datetime NULL,
    \`lastAutoReplyAt\` datetime NULL,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    UNIQUE KEY \`textThreads_phone_unique\` (\`phone\`),
    INDEX \`textThreads_clinic_idx\` (\`clinicId\`, \`status\`, \`lastMessageAt\`),
    INDEX \`textThreads_subject_idx\` (\`subjectKey\`),
    CONSTRAINT \`textThreads_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`),
    CONSTRAINT \`textThreads_clinicId_fk\` FOREIGN KEY (\`clinicId\`) REFERENCES \`clinics\`(\`id\`),
    CONSTRAINT \`textThreads_assignedUserId_fk\` FOREIGN KEY (\`assignedUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "textMessages", sql: `CREATE TABLE IF NOT EXISTS \`textMessages\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`threadId\` int NOT NULL,
    \`direction\` varchar(4) NOT NULL,
    \`body\` text NOT NULL,
    \`status\` varchar(10) NOT NULL,
    \`rcMessageId\` varchar(40) NULL,
    \`sentByUserId\` int NULL,
    \`autoReply\` boolean NOT NULL DEFAULT false,
    \`hasMedia\` boolean NOT NULL DEFAULT false,
    \`error\` varchar(255) NULL,
    \`at\` datetime NOT NULL,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    UNIQUE KEY \`textMessages_rcMessageId_unique\` (\`rcMessageId\`),
    INDEX \`textMessages_thread_idx\` (\`threadId\`, \`id\`),
    INDEX \`textMessages_status_idx\` (\`status\`, \`at\`),
    CONSTRAINT \`textMessages_threadId_fk\` FOREIGN KEY (\`threadId\`) REFERENCES \`textThreads\`(\`id\`),
    CONSTRAINT \`textMessages_sentByUserId_fk\` FOREIGN KEY (\`sentByUserId\`) REFERENCES \`users\`(\`id\`))` },
  // Time clock: fix-my-punch requests, and reminders / manager alerts already sent (added 2026-10-04).
  { label: "punchRequests", sql: `CREATE TABLE IF NOT EXISTS \`punchRequests\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`userId\` int NOT NULL,
    \`workDate\` varchar(10) NOT NULL,
    \`punchId\` int NULL,
    \`clockInAt\` datetime NULL,
    \`clockOutAt\` datetime NULL,
    \`reason\` varchar(500) NOT NULL,
    \`status\` varchar(10) NOT NULL DEFAULT 'pending',
    \`approverUserId\` int NULL,
    \`decidedByUserId\` int NULL,
    \`decidedAt\` datetime NULL,
    \`managerNote\` varchar(500) NULL,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    INDEX \`punchRequests_user_idx\` (\`userId\`, \`createdAt\`),
    INDEX \`punchRequests_status_idx\` (\`status\`),
    CONSTRAINT \`punchRequests_userId_fk\` FOREIGN KEY (\`userId\`) REFERENCES \`users\`(\`id\`),
    CONSTRAINT \`punchRequests_punchId_fk\` FOREIGN KEY (\`punchId\`) REFERENCES \`timePunches\`(\`id\`),
    CONSTRAINT \`punchRequests_approverUserId_fk\` FOREIGN KEY (\`approverUserId\`) REFERENCES \`users\`(\`id\`),
    CONSTRAINT \`punchRequests_decidedByUserId_fk\` FOREIGN KEY (\`decidedByUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "workforceAlerts", sql: `CREATE TABLE IF NOT EXISTS \`workforceAlerts\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`userId\` int NOT NULL,
    \`date\` varchar(10) NOT NULL,
    \`ref\` varchar(40) NOT NULL,
    \`taskId\` int NULL,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    UNIQUE KEY \`workforceAlerts_one_unique\` (\`userId\`, \`date\`, \`ref\`),
    CONSTRAINT \`workforceAlerts_userId_fk\` FOREIGN KEY (\`userId\`) REFERENCES \`users\`(\`id\`))` },
  // Scheduling: shifts up for grabs (swaps / call-outs) and pay period sign-off (added 2026-10-04).
  { label: "shiftOffers", sql: `CREATE TABLE IF NOT EXISTS \`shiftOffers\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`shiftId\` int NOT NULL,
    \`kind\` varchar(8) NOT NULL,
    \`offeredByUserId\` int NOT NULL,
    \`note\` varchar(300) NULL,
    \`status\` varchar(10) NOT NULL DEFAULT 'open',
    \`claimedByUserId\` int NULL,
    \`claimedAt\` datetime NULL,
    \`decidedByUserId\` int NULL,
    \`decidedAt\` datetime NULL,
    \`managerNote\` varchar(300) NULL,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    INDEX \`shiftOffers_shift_idx\` (\`shiftId\`),
    INDEX \`shiftOffers_status_idx\` (\`status\`),
    CONSTRAINT \`shiftOffers_shiftId_fk\` FOREIGN KEY (\`shiftId\`) REFERENCES \`shifts\`(\`id\`),
    CONSTRAINT \`shiftOffers_offeredByUserId_fk\` FOREIGN KEY (\`offeredByUserId\`) REFERENCES \`users\`(\`id\`),
    CONSTRAINT \`shiftOffers_claimedByUserId_fk\` FOREIGN KEY (\`claimedByUserId\`) REFERENCES \`users\`(\`id\`),
    CONSTRAINT \`shiftOffers_decidedByUserId_fk\` FOREIGN KEY (\`decidedByUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "payPeriodSignoffs", sql: `CREATE TABLE IF NOT EXISTS \`payPeriodSignoffs\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`userId\` int NOT NULL,
    \`periodStart\` varchar(10) NOT NULL,
    \`confirmedAt\` datetime NULL,
    \`confirmedMinutes\` int NULL,
    \`approvedByUserId\` int NULL,
    \`approvedAt\` datetime NULL,
    \`approvedMinutes\` int NULL,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    UNIQUE KEY \`payPeriodSignoffs_one_unique\` (\`userId\`, \`periodStart\`),
    CONSTRAINT \`payPeriodSignoffs_userId_fk\` FOREIGN KEY (\`userId\`) REFERENCES \`users\`(\`id\`),
    CONSTRAINT \`payPeriodSignoffs_approvedByUserId_fk\` FOREIGN KEY (\`approvedByUserId\`) REFERENCES \`users\`(\`id\`))` },
  // Time clock: punch problems a manager marked as fine (added 2026-10-05).
  { label: "timeClockReviews", sql: `CREATE TABLE IF NOT EXISTS \`timeClockReviews\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`userId\` int NOT NULL,
    \`date\` varchar(10) NOT NULL,
    \`ref\` varchar(40) NOT NULL,
    \`reviewedByUserId\` int NOT NULL,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    UNIQUE KEY \`timeClockReviews_one_unique\` (\`userId\`, \`date\`, \`ref\`),
    CONSTRAINT \`timeClockReviews_userId_fk\` FOREIGN KEY (\`userId\`) REFERENCES \`users\`(\`id\`),
    CONSTRAINT \`timeClockReviews_reviewedByUserId_fk\` FOREIGN KEY (\`reviewedByUserId\`) REFERENCES \`users\`(\`id\`))` },
  // Master Billing (owner only, added 2026-11-11): uploads → claim events → claims → CPT lines.
  { label: "billImports", sql: `CREATE TABLE IF NOT EXISTS \`billImports\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`kind\` varchar(10) NOT NULL,
    \`fileName\` varchar(255) NOT NULL,
    \`sha256\` varchar(64) NOT NULL,
    \`s3Key\` varchar(255),
    \`uploadedByUserId\` int NOT NULL,
    \`status\` varchar(10) NOT NULL DEFAULT 'saving',
    \`checks\` json,
    \`claimCount\` int NOT NULL DEFAULT 0,
    \`billedCents\` int NOT NULL DEFAULT 0,
    \`paidCents\` int NOT NULL DEFAULT 0,
    \`matchedCount\` int NOT NULL DEFAULT 0,
    \`removedAt\` datetime,
    \`removedByUserId\` int,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    INDEX \`billImports_sha_idx\` (\`sha256\`),
    CONSTRAINT \`billImports_uploadedByUserId_fk\` FOREIGN KEY (\`uploadedByUserId\`) REFERENCES \`users\`(\`id\`),
    CONSTRAINT \`billImports_removedByUserId_fk\` FOREIGN KEY (\`removedByUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "billClaimEvents", sql: `CREATE TABLE IF NOT EXISTS \`billClaimEvents\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`importId\` int NOT NULL,
    \`claimRef\` varchar(120) NOT NULL,
    \`altKey\` varchar(120) NOT NULL,
    \`eventKey\` varchar(64) NOT NULL,
    \`source\` varchar(10) NOT NULL,
    \`claimNo\` varchar(60),
    \`payerClaimNo\` varchar(60),
    \`clpStatus\` varchar(4),
    \`sheetStatus\` varchar(20),
    \`payerName\` varchar(160),
    \`payerId\` varchar(40),
    \`filingIndicator\` varchar(4),
    \`patientName\` varchar(255),
    \`patientDob\` varchar(10),
    \`memberId\` varchar(60),
    \`providerName\` varchar(255),
    \`providerNpi\` varchar(10),
    \`serviceFrom\` varchar(10),
    \`serviceTo\` varchar(10),
    \`paidDate\` varchar(10),
    \`checkNumber\` varchar(60),
    \`billedCents\` int NOT NULL DEFAULT 0,
    \`paidCents\` int NOT NULL DEFAULT 0,
    \`patientRespCents\` int NOT NULL DEFAULT 0,
    \`claimAdjustments\` json,
    \`lines\` json,
    \`note\` varchar(500),
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    INDEX \`billClaimEvents_ref_idx\` (\`claimRef\`),
    INDEX \`billClaimEvents_import_idx\` (\`importId\`),
    INDEX \`billClaimEvents_alt_idx\` (\`altKey\`),
    UNIQUE KEY \`billClaimEvents_one_unique\` (\`importId\`, \`eventKey\`),
    CONSTRAINT \`billClaimEvents_importId_fk\` FOREIGN KEY (\`importId\`) REFERENCES \`billImports\`(\`id\`))` },
  { label: "billClaims", sql: `CREATE TABLE IF NOT EXISTS \`billClaims\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`claimRef\` varchar(120) NOT NULL,
    \`altKey\` varchar(120) NOT NULL,
    \`supersededBy\` varchar(120),
    \`status\` varchar(20) NOT NULL,
    \`sourceUsed\` varchar(10) NOT NULL,
    \`billedCents\` int NOT NULL DEFAULT 0,
    \`allowedCents\` int NOT NULL DEFAULT 0,
    \`paidCents\` int NOT NULL DEFAULT 0,
    \`laterPayersPaidCents\` int NOT NULL DEFAULT 0,
    \`patientOwesCents\` int NOT NULL DEFAULT 0,
    \`writtenOffCents\` int NOT NULL DEFAULT 0,
    \`deniedCents\` int NOT NULL DEFAULT 0,
    \`payerName\` varchar(160),
    \`payerType\` varchar(40),
    \`filingIndicator\` varchar(4),
    \`otherPayers\` json,
    \`claimNo\` varchar(60),
    \`payerClaimNo\` varchar(60),
    \`patientName\` varchar(255),
    \`patientDob\` varchar(10),
    \`memberId\` varchar(60),
    \`subjectKey\` varchar(120),
    \`patientId\` int,
    \`matchSource\` varchar(10),
    \`providerName\` varchar(255),
    \`providerNpi\` varchar(10),
    \`providerId\` int,
    \`clinicId\` int,
    \`firstServiceDate\` varchar(10),
    \`lastPaidDate\` varchar(10),
    \`denialCodes\` json,
    \`eventCount\` int NOT NULL DEFAULT 0,
    \`updatedAt\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY \`billClaims_claimRef_unique\` (\`claimRef\`),
    INDEX \`billClaims_service_idx\` (\`firstServiceDate\`),
    INDEX \`billClaims_paid_idx\` (\`lastPaidDate\`),
    INDEX \`billClaims_alt_idx\` (\`altKey\`),
    INDEX \`billClaims_subject_idx\` (\`subjectKey\`),
    CONSTRAINT \`billClaims_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`),
    CONSTRAINT \`billClaims_providerId_fk\` FOREIGN KEY (\`providerId\`) REFERENCES \`providers\`(\`id\`),
    CONSTRAINT \`billClaims_clinicId_fk\` FOREIGN KEY (\`clinicId\`) REFERENCES \`clinics\`(\`id\`))` },
  { label: "billLines", sql: `CREATE TABLE IF NOT EXISTS \`billLines\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`claimId\` int NOT NULL,
    \`lineNo\` int NOT NULL,
    \`code\` varchar(16) NOT NULL,
    \`modifiers\` varchar(20),
    \`units\` int NOT NULL DEFAULT 1,
    \`serviceDate\` varchar(10),
    \`billedCents\` int NOT NULL DEFAULT 0,
    \`allowedCents\` int NOT NULL DEFAULT 0,
    \`paidCents\` int NOT NULL DEFAULT 0,
    \`patientOwesCents\` int NOT NULL DEFAULT 0,
    \`writtenOffCents\` int NOT NULL DEFAULT 0,
    \`deniedCents\` int NOT NULL DEFAULT 0,
    \`denialCode\` varchar(20),
    \`adjustments\` json,
    \`remarks\` json,
    INDEX \`billLines_claim_idx\` (\`claimId\`),
    INDEX \`billLines_service_idx\` (\`serviceDate\`),
    CONSTRAINT \`billLines_claimId_fk\` FOREIGN KEY (\`claimId\`) REFERENCES \`billClaims\`(\`id\`))` },
  // Payroll in Master Billing (owner only, added 2026-11-12): pay rates with start dates.
  { label: "payRates", sql: `CREATE TABLE IF NOT EXISTS \`payRates\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`userId\` int NOT NULL,
    \`payType\` varchar(10) NOT NULL,
    \`amountCents\` int NOT NULL,
    \`overtime\` boolean NOT NULL DEFAULT true,
    \`startDate\` varchar(10) NOT NULL,
    \`note\` varchar(255),
    \`createdByUserId\` int,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    INDEX \`payRates_user_idx\` (\`userId\`, \`startDate\`),
    CONSTRAINT \`payRates_userId_fk\` FOREIGN KEY (\`userId\`) REFERENCES \`users\`(\`id\`),
    CONSTRAINT \`payRates_createdByUserId_fk\` FOREIGN KEY (\`createdByUserId\`) REFERENCES \`users\`(\`id\`))` },
  // ZocDoc in Master Billing (owner only, added 2026-11-13): uploaded ZocDoc reports and their bookings.
  { label: "zocdocImports", sql: `CREATE TABLE IF NOT EXISTS \`zocdocImports\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`fileName\` varchar(255) NOT NULL,
    \`sha256\` varchar(64) NOT NULL,
    \`rowCount\` int NOT NULL DEFAULT 0,
    \`firstDate\` varchar(10),
    \`lastDate\` varchar(10),
    \`uploadedByUserId\` int,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    CONSTRAINT \`zocdocImports_uploadedByUserId_fk\` FOREIGN KEY (\`uploadedByUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "zocdocBookings", sql: `CREATE TABLE IF NOT EXISTS \`zocdocBookings\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`bookingKey\` varchar(80) NOT NULL,
    \`appointmentAt\` varchar(16) NOT NULL,
    \`appointmentDate\` varchar(10) NOT NULL,
    \`bookedAt\` varchar(16),
    \`status\` varchar(24) NOT NULL,
    \`statusText\` varchar(80),
    \`patientType\` varchar(10),
    \`costCents\` int NOT NULL DEFAULT 0,
    \`costReason\` varchar(80),
    \`bookingSource\` varchar(80),
    \`providerName\` varchar(160),
    \`locationName\` varchar(160),
    \`insuranceCarrier\` varchar(160),
    \`insurancePlan\` varchar(160),
    \`visitReason\` varchar(160),
    \`patientFirst\` varchar(100),
    \`patientLast\` varchar(100),
    \`patientDob\` varchar(10),
    \`subjectKey\` varchar(120),
    \`matchSource\` varchar(20),
    \`lastImportId\` int,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    \`updatedAt\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE INDEX \`zocdocBookings_bookingKey_unique\` (\`bookingKey\`),
    INDEX \`zocdocBookings_date_idx\` (\`appointmentDate\`),
    INDEX \`zocdocBookings_subject_idx\` (\`subjectKey\`),
    CONSTRAINT \`zocdocBookings_lastImportId_fk\` FOREIGN KEY (\`lastImportId\`) REFERENCES \`zocdocImports\`(\`id\`))` },
  // Costs in Master Billing (owner only, added 2026-11-15): monthly bills such as each clinic's rent.
  { label: "practiceCosts", sql: `CREATE TABLE IF NOT EXISTS \`practiceCosts\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`name\` varchar(120) NOT NULL,
    \`category\` varchar(20) NOT NULL,
    \`clinicId\` int,
    \`amountCents\` int NOT NULL,
    \`startMonth\` varchar(7) NOT NULL,
    \`endMonth\` varchar(7),
    \`note\` varchar(255),
    \`createdByUserId\` int,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    \`updatedAt\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT \`practiceCosts_clinicId_fk\` FOREIGN KEY (\`clinicId\`) REFERENCES \`clinics\`(\`id\`),
    CONSTRAINT \`practiceCosts_createdByUserId_fk\` FOREIGN KEY (\`createdByUserId\`) REFERENCES \`users\`(\`id\`))` },
  // Copays & deductibles (added 2026-11-17): what the AI read off insurance card photos.
  { label: "insuranceCardReads", sql: `CREATE TABLE IF NOT EXISTS \`insuranceCardReads\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`subjectKey\` varchar(120) NOT NULL,
    \`source\` varchar(10) NOT NULL,
    \`sourceId\` int NOT NULL,
    \`status\` varchar(12) NOT NULL,
    \`payer\` varchar(160),
    \`planName\` varchar(160),
    \`planType\` varchar(30),
    \`memberId\` varchar(60),
    \`groupNumber\` varchar(60),
    \`pcpCopayCents\` int,
    \`specialistCopayCents\` int,
    \`urgentCareCopayCents\` int,
    \`erCopayCents\` int,
    \`deductibleCents\` int,
    \`coinsurancePct\` int,
    \`highDeductible\` boolean NOT NULL DEFAULT false,
    \`photoAt\` datetime,
    \`readByUserId\` int,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    UNIQUE INDEX \`insuranceCardReads_source_unique\` (\`source\`, \`sourceId\`),
    INDEX \`insuranceCardReads_subject_idx\` (\`subjectKey\`),
    CONSTRAINT \`insuranceCardReads_readByUserId_fk\` FOREIGN KEY (\`readByUserId\`) REFERENCES \`users\`(\`id\`))` },
  // Plan copays in Master Billing (owner only, added 2026-11-17): what a plan charges, as the owner confirmed it.
  { label: "planCopays", sql: `CREATE TABLE IF NOT EXISTS \`planCopays\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`planKey\` varchar(200) NOT NULL,
    \`payerName\` varchar(160),
    \`planName\` varchar(160),
    \`groupNumber\` varchar(60),
    \`answer\` varchar(12) NOT NULL,
    \`copayCents\` int,
    \`coinsurancePct\` int,
    \`note\` varchar(255),
    \`updatedByUserId\` int,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    \`updatedAt\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE INDEX \`planCopays_planKey_unique\` (\`planKey\`),
    CONSTRAINT \`planCopays_updatedByUserId_fk\` FOREIGN KEY (\`updatedByUserId\`) REFERENCES \`users\`(\`id\`))` },
  // Ads in Master Billing (owner only, added 2026-11-20): campaigns, what they cost per day, their leads and calls.
  { label: "adCampaigns", sql: `CREATE TABLE IF NOT EXISTS \`adCampaigns\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`name\` varchar(120) NOT NULL,
    \`channel\` varchar(20) NOT NULL,
    \`code\` varchar(40) NOT NULL,
    \`clinicId\` int,
    \`language\` varchar(4) NOT NULL DEFAULT 'en',
    \`trackingPhone\` varchar(10),
    \`monthlyBudgetCents\` int,
    \`status\` varchar(10) NOT NULL DEFAULT 'active',
    \`landingUrl\` varchar(255),
    \`outsideName\` varchar(160),
    \`note\` varchar(255),
    \`createdByUserId\` int,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    \`updatedAt\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE INDEX \`adCampaigns_code_unique\` (\`code\`),
    INDEX \`adCampaigns_phone_idx\` (\`trackingPhone\`),
    CONSTRAINT \`adCampaigns_clinicId_fk\` FOREIGN KEY (\`clinicId\`) REFERENCES \`clinics\`(\`id\`),
    CONSTRAINT \`adCampaigns_createdByUserId_fk\` FOREIGN KEY (\`createdByUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "adSpend", sql: `CREATE TABLE IF NOT EXISTS \`adSpend\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`campaignId\` int NOT NULL,
    \`day\` varchar(10) NOT NULL,
    \`costCents\` int NOT NULL,
    \`impressions\` int NOT NULL DEFAULT 0,
    \`clicks\` int NOT NULL DEFAULT 0,
    \`source\` varchar(10) NOT NULL,
    \`createdByUserId\` int,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    \`updatedAt\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE INDEX \`adSpend_campaign_day_unique\` (\`campaignId\`, \`day\`),
    INDEX \`adSpend_day_idx\` (\`day\`),
    CONSTRAINT \`adSpend_campaignId_fk\` FOREIGN KEY (\`campaignId\`) REFERENCES \`adCampaigns\`(\`id\`),
    CONSTRAINT \`adSpend_createdByUserId_fk\` FOREIGN KEY (\`createdByUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "adLeads", sql: `CREATE TABLE IF NOT EXISTS \`adLeads\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`campaignId\` int NOT NULL,
    \`kind\` varchar(10) NOT NULL,
    \`at\` datetime NOT NULL,
    \`name\` varchar(120),
    \`phoneKey\` varchar(10),
    \`bookingRequestId\` int,
    \`subjectKey\` varchar(120),
    \`calledBackAt\` datetime,
    \`taskId\` int,
    \`outcome\` varchar(12),
    \`keyword\` varchar(120),
    \`adName\` varchar(120),
    \`clickId\` varchar(200),
    \`device\` varchar(12),
    \`landing\` varchar(160),
    \`note\` varchar(255),
    \`createdByUserId\` int,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    \`updatedAt\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE INDEX \`adLeads_bookingRequestId_unique\` (\`bookingRequestId\`),
    INDEX \`adLeads_campaign_idx\` (\`campaignId\`, \`at\`),
    INDEX \`adLeads_phone_idx\` (\`phoneKey\`),
    INDEX \`adLeads_subject_idx\` (\`subjectKey\`),
    CONSTRAINT \`adLeads_campaignId_fk\` FOREIGN KEY (\`campaignId\`) REFERENCES \`adCampaigns\`(\`id\`),
    CONSTRAINT \`adLeads_createdByUserId_fk\` FOREIGN KEY (\`createdByUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "adCalls", sql: `CREATE TABLE IF NOT EXISTS \`adCalls\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`leadId\` int NOT NULL,
    \`rcId\` varchar(120) NOT NULL,
    \`startedAt\` datetime NOT NULL,
    \`durationSec\` int NOT NULL DEFAULT 0,
    \`answered\` boolean NOT NULL DEFAULT false,
    \`result\` varchar(60),
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    UNIQUE INDEX \`adCalls_rcId_unique\` (\`rcId\`),
    INDEX \`adCalls_lead_idx\` (\`leadId\`),
    CONSTRAINT \`adCalls_leadId_fk\` FOREIGN KEY (\`leadId\`) REFERENCES \`adLeads\`(\`id\`))` },
  // Invoices (added 2026-12-29): price list, invoices, their lines and the payments recorded on them.
  { label: "invoiceItems", sql: `CREATE TABLE IF NOT EXISTS \`invoiceItems\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`business\` varchar(8) NOT NULL,
    \`kind\` varchar(12) NOT NULL DEFAULT 'service',
    \`name\` varchar(160) NOT NULL,
    \`nameEs\` varchar(160),
    \`code\` varchar(16),
    \`unitCents\` int,
    \`active\` boolean NOT NULL DEFAULT true,
    \`sortOrder\` int NOT NULL DEFAULT 0,
    \`updatedByUserId\` int,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    \`updatedAt\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    INDEX \`invoiceItems_business_idx\` (\`business\`, \`active\`, \`sortOrder\`),
    CONSTRAINT \`invoiceItems_updatedByUserId_fk\` FOREIGN KEY (\`updatedByUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "invoices", sql: `CREATE TABLE IF NOT EXISTS \`invoices\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`business\` varchar(8) NOT NULL,
    \`number\` varchar(24),
    \`numberYear\` int,
    \`numberSeq\` int,
    \`status\` varchar(8) NOT NULL DEFAULT 'draft',
    \`superbill\` boolean NOT NULL DEFAULT false,
    \`subjectKey\` varchar(120),
    \`patientId\` int,
    \`customerName\` varchar(255) NOT NULL DEFAULT '',
    \`customerDob\` varchar(10),
    \`customerAddress\` varchar(255),
    \`customerPhone\` varchar(32),
    \`customerEmail\` varchar(255),
    \`clinicId\` int,
    \`providerId\` int,
    \`providerName\` varchar(255),
    \`providerNpi\` varchar(10),
    \`serviceDate\` varchar(10),
    \`issueDate\` varchar(10),
    \`dueDate\` varchar(10),
    \`language\` varchar(2) NOT NULL DEFAULT 'en',
    \`diagnoses\` json,
    \`notes\` text,
    \`subtotalCents\` int NOT NULL DEFAULT 0,
    \`discountCents\` int NOT NULL DEFAULT 0,
    \`totalCents\` int NOT NULL DEFAULT 0,
    \`paidCents\` int NOT NULL DEFAULT 0,
    \`header\` json,
    \`tokenHash\` varchar(64),
    \`linkNonce\` varchar(32),
    \`linkExpiresAt\` datetime,
    \`linkTries\` int NOT NULL DEFAULT 0,
    \`linkLockedUntil\` datetime,
    \`sentVia\` varchar(8),
    \`sentTo\` varchar(64),
    \`sentAt\` datetime,
    \`viewedAt\` datetime,
    \`payRequestId\` int,
    \`voidReason\` varchar(255),
    \`voidedAt\` datetime,
    \`voidedByUserId\` int,
    \`issuedAt\` datetime,
    \`issuedByUserId\` int,
    \`createdByUserId\` int,
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    \`updatedAt\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY \`invoices_number_unique\` (\`number\`),
    UNIQUE KEY \`invoices_tokenHash_unique\` (\`tokenHash\`),
    UNIQUE KEY \`invoices_seq_unique\` (\`business\`, \`numberYear\`, \`numberSeq\`),
    INDEX \`invoices_subject_idx\` (\`subjectKey\`, \`createdAt\`),
    INDEX \`invoices_status_idx\` (\`business\`, \`status\`, \`createdAt\`),
    INDEX \`invoices_clinic_idx\` (\`clinicId\`, \`createdAt\`),
    CONSTRAINT \`invoices_patientId_fk\` FOREIGN KEY (\`patientId\`) REFERENCES \`patients\`(\`id\`),
    CONSTRAINT \`invoices_clinicId_fk\` FOREIGN KEY (\`clinicId\`) REFERENCES \`clinics\`(\`id\`),
    CONSTRAINT \`invoices_providerId_fk\` FOREIGN KEY (\`providerId\`) REFERENCES \`providers\`(\`id\`),
    CONSTRAINT \`invoices_voidedByUserId_fk\` FOREIGN KEY (\`voidedByUserId\`) REFERENCES \`users\`(\`id\`),
    CONSTRAINT \`invoices_issuedByUserId_fk\` FOREIGN KEY (\`issuedByUserId\`) REFERENCES \`users\`(\`id\`),
    CONSTRAINT \`invoices_createdByUserId_fk\` FOREIGN KEY (\`createdByUserId\`) REFERENCES \`users\`(\`id\`))` },
  { label: "invoiceLines", sql: `CREATE TABLE IF NOT EXISTS \`invoiceLines\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`invoiceId\` int NOT NULL,
    \`sortOrder\` int NOT NULL DEFAULT 0,
    \`itemId\` int,
    \`kind\` varchar(12) NOT NULL DEFAULT 'service',
    \`description\` varchar(255) NOT NULL,
    \`code\` varchar(16),
    \`qty\` int NOT NULL DEFAULT 1,
    \`unitCents\` int NOT NULL,
    \`listCents\` int,
    \`discountCents\` int NOT NULL DEFAULT 0,
    \`totalCents\` int NOT NULL,
    INDEX \`invoiceLines_invoice_idx\` (\`invoiceId\`, \`sortOrder\`),
    CONSTRAINT \`invoiceLines_invoiceId_fk\` FOREIGN KEY (\`invoiceId\`) REFERENCES \`invoices\`(\`id\`),
    CONSTRAINT \`invoiceLines_itemId_fk\` FOREIGN KEY (\`itemId\`) REFERENCES \`invoiceItems\`(\`id\`))` },
  { label: "invoicePayments", sql: `CREATE TABLE IF NOT EXISTS \`invoicePayments\` (
    \`id\` int AUTO_INCREMENT PRIMARY KEY,
    \`invoiceId\` int NOT NULL,
    \`amountCents\` int NOT NULL,
    \`refundedCents\` int NOT NULL DEFAULT 0,
    \`method\` varchar(8) NOT NULL,
    \`reference\` varchar(80),
    \`paidOn\` varchar(10) NOT NULL,
    \`note\` varchar(255),
    \`squareRequestId\` int,
    \`squarePaymentId\` varchar(64),
    \`recordedByUserId\` int,
    \`removedAt\` datetime,
    \`removedByUserId\` int,
    \`removeReason\` varchar(255),
    \`createdAt\` timestamp NOT NULL DEFAULT (now()),
    UNIQUE KEY \`invoicePayments_squareRequestId_unique\` (\`squareRequestId\`),
    INDEX \`invoicePayments_invoice_idx\` (\`invoiceId\`, \`paidOn\`),
    INDEX \`invoicePayments_paid_idx\` (\`paidOn\`),
    CONSTRAINT \`invoicePayments_invoiceId_fk\` FOREIGN KEY (\`invoiceId\`) REFERENCES \`invoices\`(\`id\`),
    CONSTRAINT \`invoicePayments_recordedByUserId_fk\` FOREIGN KEY (\`recordedByUserId\`) REFERENCES \`users\`(\`id\`),
    CONSTRAINT \`invoicePayments_removedByUserId_fk\` FOREIGN KEY (\`removedByUserId\`) REFERENCES \`users\`(\`id\`))` },
];

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

async function rows<T>(db: Db, query: ReturnType<typeof sql>): Promise<T[]> {
  const [r] = (await db.execute(query)) as unknown as [T[]];
  return r ?? [];
}

/** Parse "enum('a','b')" into ["a","b"]. */
export function parseEnum(columnType: string): string[] {
  const inner = columnType.replace(/^enum\(/i, "").replace(/\)$/, "");
  return Array.from(inner.matchAll(/'((?:[^']|'')*)'/g)).map((m) => m[1]!.replace(/''/g, "'"));
}

/**
 * Append missing values to the END of a live enum column, keeping every existing
 * value, its order, nullability and default. Appending is a metadata-only change
 * in MySQL 8 (ALGORITHM=INSTANT), so the table is not rebuilt or locked.
 */
async function appendEnumValues(db: Db, table: string, column: string, add: string[]): Promise<string | null> {
  const [col] = await rows<{ t: string; n: string; d: string | null }>(
    db,
    sql`SELECT COLUMN_TYPE AS t, IS_NULLABLE AS n, COLUMN_DEFAULT AS d FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${table} AND COLUMN_NAME = ${column}`,
  );
  if (!col) throw new Error(`${table}.${column} not found`);
  const existing = parseEnum(col.t);
  const missing = add.filter((v) => !existing.includes(v));
  if (!missing.length) return null;
  const quote = (v: string) => `'${v.replace(/'/g, "''")}'`;
  const def = `ENUM(${[...existing, ...missing].map(quote).join(",")}) ${col.n === "YES" ? "NULL" : "NOT NULL"}${col.d != null ? ` DEFAULT ${quote(col.d)}` : ""}`;
  const base = `ALTER TABLE \`${table}\` MODIFY COLUMN \`${column}\` ${def}`;
  try {
    await db.execute(sql.raw(`${base}, ALGORITHM=INSTANT`));
  } catch {
    await db.execute(sql.raw(`${base}, ALGORITHM=INPLACE, LOCK=NONE`));
  }
  return `${table}.${column} += ${missing.join(", ")}`;
}

/**
 * Opportunity actions can now point at people who are only on the imported schedule
 * (not the CCM roster): patientId becomes optional and a subjectKey identifies them.
 * Each step runs only if still needed.
 */
async function upgradeOpportunityActions(db: Db): Promise<string[]> {
  const done: string[] = [];
  const cols = await rows<{ c: string; n: string }>(db, sql`SELECT COLUMN_NAME AS c, IS_NULLABLE AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'opportunityActions'`);
  if (!cols.some((c) => c.c === "subjectKey")) {
    await db.execute(sql.raw("ALTER TABLE `opportunityActions` ADD COLUMN `subjectKey` varchar(120) NULL AFTER `patientId`"));
    done.push("opportunityActions.subjectKey added");
  }
  if (cols.find((c) => c.c === "patientId")?.n === "NO") {
    await db.execute(sql.raw("ALTER TABLE `opportunityActions` MODIFY COLUMN `patientId` int NULL"));
    done.push("opportunityActions.patientId now optional");
  }
  const idx = await rows<{ i: string }>(db, sql`SELECT INDEX_NAME AS i FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'opportunityActions' AND INDEX_NAME = 'opportunityActions_subject_cat_idx'`);
  if (!idx.length) {
    await db.execute(sql.raw("CREATE INDEX `opportunityActions_subject_cat_idx` ON `opportunityActions` (`subjectKey`, `category`)"));
    done.push("opportunityActions subject index added");
  }
  return done;
}

/** Call-log sync: calls may belong to no MyPCP user, and keep the RingCentral extension name (added 2026-09-25). */
async function upgradePhoneCalls(db: Db): Promise<string[]> {
  const cols = await rows<{ c: string; n: string }>(db, sql`SELECT COLUMN_NAME AS c, IS_NULLABLE AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'phoneCalls'`);
  if (!cols.length) return [];
  const applied: string[] = [];
  if (cols.find((c) => c.c === "userId")?.n === "NO") {
    await db.execute(sql.raw("ALTER TABLE `phoneCalls` MODIFY COLUMN `userId` int NULL"));
    applied.push("phoneCalls.userId now nullable");
  }
  if (!cols.some((c) => c.c === "rcExtensionName")) {
    await db.execute(sql.raw("ALTER TABLE `phoneCalls` ADD COLUMN `rcExtensionName` varchar(120) NULL AFTER `rcSessionId`"));
    applied.push("phoneCalls.rcExtensionName added");
  }
  return applied;
}

/** Practice mailbox: emails loaded from before the mailbox was connected (added 2026-09-25). */
async function upgradeEmailMessages(db: Db): Promise<string[]> {
  const cols = await rows<{ c: string }>(db, sql`SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'emailMessages'`);
  if (!cols.length || cols.some((c) => c.c === "historical")) return [];
  await db.execute(sql.raw("ALTER TABLE `emailMessages` ADD COLUMN `historical` boolean NOT NULL DEFAULT false AFTER `assignedUserId`"));
  return ["emailMessages.historical added"];
}

/**
 * Patient forms, consents (added 2026-09-29): consents can be declined and are recorded by kind,
 * someone signing for a patient states their legal authority, and a form can have an open
 * website link. Each column is added only if missing.
 */
const INTAKE_COLUMNS: { table: string; column: string; ddl: string }[] = [
  { table: "intakeDocuments", column: "consentKind", ddl: "`consentKind` varchar(20) NULL AFTER `sortOrder`" },
  { table: "intakeDocuments", column: "publicSlug", ddl: "`publicSlug` varchar(40) NULL AFTER `consentKind`, ADD UNIQUE KEY `intakeDocuments_publicSlug_unique` (`publicSlug`)" },
  { table: "intakePackets", column: "source", ddl: "`source` varchar(10) NOT NULL DEFAULT 'staff' AFTER `bookingRequestId`" },
  { table: "intakeSignatures", column: "signerAuthority", ddl: "`signerAuthority` varchar(20) NULL AFTER `signerRelation`" },
  { table: "intakeSignatures", column: "authorityNote", ddl: "`authorityNote` varchar(160) NULL AFTER `signerAuthority`" },
  { table: "intakeSignatures", column: "decision", ddl: "`decision` varchar(10) NOT NULL DEFAULT 'signed' AFTER `authorityNote`" },
  { table: "intakeSignatures", column: "consentKind", ddl: "`consentKind` varchar(20) NULL AFTER `decision`" },
  // Added 2026-09-30: Yes/No program consents in one form, and automatic enrollment.
  { table: "intakeDocuments", column: "choices", ddl: "`choices` json NULL AFTER `publicSlug`" },
  { table: "intakeSignatures", column: "choices", ddl: "`choices` json NULL AFTER `consentKind`" },
  { table: "patients", column: "ccmConsentDate", ddl: "`ccmConsentDate` datetime NULL AFTER `consentStatus`" },
  { table: "patients", column: "rpmConsentStatus", ddl: "`rpmConsentStatus` ENUM('consented','pending','declined') DEFAULT 'pending' AFTER `rpmDeviceType`" },
  { table: "patients", column: "rpmConsentDate", ddl: "`rpmConsentDate` datetime NULL AFTER `rpmConsentStatus`" },
  // Added 2026-09-30: a provider's signature applied by staff with the provider's approval.
  { table: "documentSignatures", column: "onBehalfOfUserId", ddl: "`onBehalfOfUserId` int NULL AFTER `sha256`" },
  { table: "documentSignatures", column: "approvalMethod", ddl: "`approvalMethod` varchar(20) NULL AFTER `onBehalfOfUserId`" },
  // Added 2026-10-01: patients enrolled from a program approval bill CCM only with signed consent.
  { table: "patients", column: "ccmConsentRequired", ddl: "`ccmConsentRequired` boolean DEFAULT false AFTER `rpmConsentDate`" },
  { table: "documentSignatures", column: "approvalNote", ddl: "`approvalNote` varchar(255) NULL AFTER `approvalMethod`" },
  // Added 2026-10-01: CCM call: care plan reviewed, and which conditions' teaching points were covered.
  // (carePlanReviewed may already exist from the archived June care plan; then it's left as is.)
  { table: "ccmNotes", column: "carePlanReviewed", ddl: "`carePlanReviewed` boolean DEFAULT false AFTER `bhiRiskFlag`" },
  { table: "ccmNotes", column: "educationCovered", ddl: "`educationCovered` json NULL AFTER `carePlanReviewed`" },
  // Added 2026-10-02: AI read of unmatched patient emails (who the email is about).
  { table: "emailMessages", column: "aiPatientName", ddl: "`aiPatientName` varchar(255) NULL AFTER `historical`" },
  { table: "emailMessages", column: "aiDob", ddl: "`aiDob` varchar(10) NULL AFTER `aiPatientName`" },
  { table: "emailMessages", column: "aiAt", ddl: "`aiAt` datetime NULL AFTER `aiDob`" },
  { table: "emailMessages", column: "aiError", ddl: "`aiError` varchar(255) NULL AFTER `aiAt`" },
  { table: "emailMessages", column: "suggestedKey", ddl: "`suggestedKey` varchar(120) NULL AFTER `aiError`" },
  { table: "emailMessages", column: "suggestedName", ddl: "`suggestedName` varchar(255) NULL AFTER `suggestedKey`" },
  // Added 2026-10-02: Messages — mute a conversation; messages posted by Patient Flow.
  { table: "chatMembers", column: "muted", ddl: "`muted` boolean NOT NULL DEFAULT false AFTER `leftAt`" },
  { table: "chatMessages", column: "kind", ddl: "`kind` varchar(10) NOT NULL DEFAULT 'text' AFTER `body`" },
  { table: "chatMembers", column: "lastReadMessageId", ddl: "`lastReadMessageId` int NULL AFTER `lastReadAt`" },
  // Added 2026-10-02: call lists — the day a patient asked to be called back.
  { table: "phoneCalls", column: "callBackOn", ddl: "`callBackOn` varchar(10) NULL AFTER `outcome`" },
  // Added 2026-10-04: Messages — replies, edits, pins, must-read, announcement-only conversations.
  { table: "chatMessages", column: "replyToId", ddl: "`replyToId` int NULL AFTER `taskId`" },
  { table: "chatMessages", column: "editedAt", ddl: "`editedAt` datetime NULL AFTER `replyToId`" },
  { table: "chatMessages", column: "pinnedAt", ddl: "`pinnedAt` datetime NULL AFTER `editedAt`" },
  { table: "chatMessages", column: "pinnedByUserId", ddl: "`pinnedByUserId` int NULL AFTER `pinnedAt`" },
  { table: "chatMessages", column: "requiresAck", ddl: "`requiresAck` boolean NOT NULL DEFAULT false AFTER `pinnedByUserId`" },
  { table: "chatConversations", column: "postingRestricted", ddl: "`postingRestricted` boolean NOT NULL DEFAULT false AFTER `lastMessageAt`" },
  // Added 2026-10-04: time clock — lunch breaks, and staff's own cell for reminder texts.
  { table: "timePunches", column: "outReason", ddl: "`outReason` varchar(10) NULL AFTER `minutesLate`" },
  // Added 2026-10-14: where people clock in / out (the check and distance only) and each clinic's location / internet.
  { table: "timePunches", column: "inCheck", ddl: "`inCheck` varchar(12) NULL AFTER `outReason`" },
  { table: "timePunches", column: "inDistanceM", ddl: "`inDistanceM` int NULL AFTER `inCheck`" },
  { table: "timePunches", column: "inNearClinicId", ddl: "`inNearClinicId` int NULL AFTER `inDistanceM`" },
  { table: "timePunches", column: "outCheck", ddl: "`outCheck` varchar(12) NULL AFTER `inNearClinicId`" },
  { table: "timePunches", column: "outDistanceM", ddl: "`outDistanceM` int NULL AFTER `outCheck`" },
  { table: "clinics", column: "lat", ddl: "`lat` double NULL AFTER `phone`" },
  { table: "clinics", column: "lng", ddl: "`lng` double NULL AFTER `lat`" },
  { table: "clinics", column: "clockRadiusM", ddl: "`clockRadiusM` int NULL AFTER `lng`" },
  { table: "clinics", column: "clockNetworks", ddl: "`clockNetworks` json NULL AFTER `clockRadiusM`" },
  { table: "staffProfiles", column: "mobilePhone", ddl: "`mobilePhone` varchar(10) NULL AFTER `hireDate`" },
  { table: "staffProfiles", column: "textReminders", ddl: "`textReminders` boolean NOT NULL DEFAULT false AFTER `mobilePhone`" },
  { table: "staffProfiles", column: "calendarToken", ddl: "`calendarToken` varchar(40) NULL UNIQUE AFTER `textReminders`" },
  // Added 2026-10-19: in-office tests — results, who did it, the report in the folder, the rebook task for a missed one.
  { table: "patientTests", column: "results", ddl: "`results` json NULL AFTER `createdAt`" },
  { table: "patientTests", column: "performedByUserId", ddl: "`performedByUserId` int NULL AFTER `results`" },
  { table: "patientTests", column: "fileId", ddl: "`fileId` int NULL AFTER `performedByUserId`" },
  { table: "patientTests", column: "rebookTaskId", ddl: "`rebookTaskId` int NULL AFTER `fileId`" },
  // Added 2026-11-11: Master Billing matches payment files' rendering providers by NPI.
  { table: "providers", column: "npi", ddl: "`npi` varchar(10) NULL AFTER `aliases`" },
  // Added 2026-11-14: website bookings — when the "waited 15 minutes for a call" alert went out.
  { table: "bookingRequests", column: "waitAlertAt", ddl: "`waitAlertAt` datetime NULL AFTER `firstContactAt`" },
  // Added 2026-11-16: how each provider's name prints on letterheads and excuse notes.
  { table: "providers", column: "letterName", ddl: "`letterName` varchar(120) NULL AFTER `npi`" },
  // Documents sent to the patient to sign on their phone (2026-11).
  { table: "documents", column: "patientStatus", ddl: "`patientStatus` varchar(12) NULL AFTER `message`" },
  { table: "documents", column: "patientPacketId", ddl: "`patientPacketId` int NULL AFTER `patientStatus`" },
  { table: "documents", column: "patientSignedAt", ddl: "`patientSignedAt` datetime NULL AFTER `patientPacketId`" },
  { table: "documents", column: "patientSignerName", ddl: "`patientSignerName` varchar(160) NULL AFTER `patientSignedAt`" },
  { table: "documentSignatures", column: "signerName", ddl: "`signerName` varchar(160) NULL AFTER `userId`" },
  // CCM call: care-plan goals checked, and the condition questions + readings (2026-11-17).
  { table: "ccmNotes", column: "goalChecks", ddl: "`goalChecks` json NULL AFTER `educationCovered`" },
  { table: "ccmNotes", column: "callExtras", ddl: "`callExtras` json NULL AFTER `goalChecks`" },
];
async function upgradeIntake(db: Db): Promise<string[]> {
  const applied: string[] = [];
  for (const c of INTAKE_COLUMNS) {
    const have = await rows<{ c: string }>(db, sql`SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${c.table} AND COLUMN_NAME = ${c.column}`);
    if (have.length) continue;
    await db.execute(sql.raw("ALTER TABLE `" + c.table + "` ADD COLUMN " + c.ddl));
    applied.push(`${c.table}.${c.column} added`);
  }
  return applied;
}

/** Indexes behind the top-bar "My progress" counts (added 2026-09-26). */
const METRIC_INDEXES: { table: string; name: string; cols: string }[] = [
  { table: "phoneCalls", name: "phoneCalls_user_started_idx", cols: "`userId`, `startedAt`" },
  { table: "phoneCalls", name: "phoneCalls_started_idx", cols: "`startedAt`" },
  { table: "appointmentStatusEvents", name: "appointmentStatusEvents_user_idx", cols: "`changedByUserId`, `createdAt`" },
  { table: "workTaskActivities", name: "workTaskActivities_user_idx", cols: "`userId`, `createdAt`" },
  { table: "ccmTasks", name: "ccmTasks_completedBy_idx", cols: "`completedByStaffId`, `completedAt`" },
];
async function ensureMetricIndexes(db: Db): Promise<string[]> {
  const applied: string[] = [];
  for (const ix of METRIC_INDEXES) {
    const t = await rows<{ t: string }>(db, sql`SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${ix.table}`);
    if (!t.length) continue;
    const have = await rows<{ i: string }>(db, sql`SELECT INDEX_NAME AS i FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${ix.table} AND INDEX_NAME = ${ix.name}`);
    if (have.length) continue;
    await db.execute(sql.raw("CREATE INDEX `" + ix.name + "` ON `" + ix.table + "` (" + ix.cols + ")"));
    applied.push(`${ix.table} index ${ix.name} added`);
  }
  return applied;
}

/** Remote shifts: a shift may have no clinic (added 2026-09-25). */
async function upgradeShifts(db: Db): Promise<string[]> {
  const cols = await rows<{ n: string }>(db, sql`SELECT IS_NULLABLE AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'shifts' AND COLUMN_NAME = 'clinicId'`);
  if (!cols.length || cols[0].n === "YES") return [];
  await db.execute(sql.raw("ALTER TABLE `shifts` MODIFY COLUMN `clinicId` int NULL"));
  return ["shifts.clinicId now nullable (remote shifts)"];
}

/** Time clock: hourly staff are marked on their profile (added 2026-09-24). */
async function upgradeStaffProfiles(db: Db): Promise<string[]> {
  const cols = await rows<{ c: string }>(db, sql`SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'staffProfiles'`);
  if (!cols.length) return [];
  const has = (name: string) => cols.some((c) => c.c === name);
  const applied: string[] = [];
  if (!has("usesTimeClock")) {
    await db.execute(sql.raw("ALTER TABLE `staffProfiles` ADD COLUMN `usesTimeClock` boolean NOT NULL DEFAULT false AFTER `canFloat`"));
    applied.push("staffProfiles.usesTimeClock added");
  }
  // Added 2026-09-25: the date attendance tracking starts for an hourly employee.
  if (!has("clockStartDate")) {
    await db.execute(sql.raw("ALTER TABLE `staffProfiles` ADD COLUMN `clockStartDate` varchar(10) NULL AFTER `usesTimeClock`"));
    applied.push("staffProfiles.clockStartDate added");
  }
  return applied;
}

/** Tasks about patients who aren't on the CCM roster (added 2026-10-01). */
async function upgradeWorkTasks(db: Db): Promise<string[]> {
  const cols = await rows<{ c: string }>(db, sql`SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'workTasks'`);
  if (!cols.length) return [];
  const applied: string[] = [];
  if (!cols.some((c) => c.c === "subjectKey")) {
    await db.execute(sql.raw("ALTER TABLE `workTasks` ADD COLUMN `subjectKey` varchar(120) NULL AFTER `patientId`, ADD COLUMN `subjectName` varchar(255) NULL AFTER `subjectKey`, ADD INDEX `workTasks_subject_idx` (`subjectKey`)"));
    applied.push("workTasks.subjectKey + subjectName added");
  }
  return applied;
}

const NEW_TABLES = ["workTasks", "workTaskActivities", "appointments", "appointmentStatusEvents", "scheduleImports", "opportunityActions", "playbooks", "playbookVersions"];
const WATCHED_TABLES = ["users", "patients", "clinics", "providers", "ccmTasks", "ccmNotes", "billingRecords", "followUpItems", "providerEscalations", "refillRequests", "reachOutContacts", "notifications", "auditLogs"];

/** Read-only snapshot for before/after checks: enum definitions, which new tables exist, row counts. */
export async function inspectWorkspace() {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const enums: Record<string, string> = {};
  for (const e of ENUM_ADDITIONS) {
    const [c] = await rows<{ t: string }>(db, sql`SELECT COLUMN_TYPE AS t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${e.table} AND COLUMN_NAME = ${e.column}`);
    enums[`${e.table}.${e.column}`] = c?.t ?? "(missing)";
  }
  const present = await rows<{ t: string }>(db, sql`SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()`);
  // Case-insensitive: local Windows MySQL lowercases table names, RDS (Linux) keeps them.
  const names = new Set(present.map((r) => r.t.toLowerCase()));
  const has = (t: string) => names.has(t.toLowerCase());
  const newTables = Object.fromEntries(NEW_TABLES.map((t) => [t, has(t)]));
  const counts: Record<string, number> = {};
  for (const t of [...WATCHED_TABLES, ...NEW_TABLES]) {
    if (!has(t)) continue;
    const [r] = await rows<{ n: number }>(db, sql.raw(`SELECT COUNT(*) AS n FROM \`${t}\``));
    counts[t] = Number(r?.n ?? 0);
  }
  const oppCols = await rows<{ c: string; n: string }>(db, sql`SELECT COLUMN_NAME AS c, IS_NULLABLE AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'opportunityActions' AND COLUMN_NAME IN ('patientId', 'subjectKey')`);
  const opportunityActionsColumns = Object.fromEntries(oppCols.map((c) => [c.c, c.n === "YES" ? "nullable" : "required"]));
  return { enums, newTables, opportunityActionsColumns, counts };
}

/** Insert the starter playbooks, but only into an empty table (never overwrites edits). */
async function seedPlaybooksIfEmpty(db: Db): Promise<string | null> {
  const [count] = await rows<{ n: number }>(db, sql.raw("SELECT COUNT(*) AS n FROM `playbooks`"));
  if (Number(count?.n ?? 0) > 0) return null;
  for (const pb of DEFAULT_PLAYBOOKS) {
    await db.execute(
      sql`INSERT INTO \`playbooks\` (\`slug\`, \`title\`, \`category\`, \`description\`) VALUES (${pb.slug}, ${pb.title}, ${pb.category}, ${pb.description})`,
    );
    await db.execute(
      sql`INSERT INTO \`playbookVersions\` (\`playbookId\`, \`version\`, \`steps\`, \`changeNote\`) SELECT \`id\`, 1, ${JSON.stringify(pb.steps)}, 'Starter version' FROM \`playbooks\` WHERE \`slug\` = ${pb.slug}`,
    );
  }
  return `seeded ${DEFAULT_PLAYBOOKS.length} starter playbooks`;
}

export async function runWorkspaceMigration(): Promise<string[]> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const applied: string[] = [];
  for (const e of ENUM_ADDITIONS) {
    const done = await appendEnumValues(db, e.table, e.column, e.values);
    if (done) applied.push(done);
  }
  for (const s of WORKSPACE_STATEMENTS) {
    await db.execute(sql.raw(s.sql));
    applied.push(s.label);
  }
  applied.push(...(await upgradeOpportunityActions(db)));
  applied.push(...(await upgradeWorkTasks(db)));
  applied.push(...(await upgradeStaffProfiles(db)));
  applied.push(...(await upgradeShifts(db)));
  applied.push(...(await upgradePhoneCalls(db)));
  // A patient's signature on a document has no staff account behind it.
  const sigUser = await rows<{ n: string }>(db, sql`SELECT IS_NULLABLE AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'documentSignatures' AND COLUMN_NAME = 'userId'`);
  if (sigUser[0]?.n === "NO") {
    await db.execute(sql.raw("ALTER TABLE `documentSignatures` MODIFY COLUMN `userId` int NULL"));
    applied.push("documentSignatures.userId now nullable");
  }
  applied.push(...(await upgradeEmailMessages(db)));
  const upgraded = await upgradeIntake(db);
  applied.push(...upgraded);
  // Once, with the Messages mute column (2026-10-02): channel read positions set just by loading MyPCP (not by
  // opening the channel) become "not opened yet", so read receipts only count people who really read it.
  if (upgraded.includes("chatMembers.muted added")) {
    await db.execute(sql`UPDATE chatMembers mb JOIN chatConversations c ON c.id = mb.conversationId SET mb.lastReadAt = NULL
      WHERE c.kind IN ('everyone', 'clinic', 'team') AND mb.lastReadAt = mb.createdAt`);
    applied.push("chatMembers read positions reset");
  }
  // Once, with the website-booking wait alert (2026-11-14): requests already waiting don't all alert at once
  // the first time the check runs (the page still shows how long each has waited).
  if (upgraded.includes("bookingRequests.waitAlertAt added")) {
    await db.execute(sql`UPDATE bookingRequests SET waitAlertAt = receivedAt WHERE status IN ('new', 'no_answer')`);
    applied.push("waiting website bookings marked as already flagged");
  }
  // Once, with announcement-only conversations (2026-10-04, the practice's choice): Everyone becomes
  // announcements (admins / office managers post); an admin can switch it back.
  if (upgraded.includes("chatConversations.postingRestricted added")) {
    await db.execute(sql`UPDATE chatConversations SET postingRestricted = true WHERE kind = 'everyone'`);
    applied.push("Everyone set to announcements");
  }
  // Once, with lastReadMessageId: what each person had already read, by message (not just by time).
  if (upgraded.includes("chatMembers.lastReadMessageId added")) {
    await db.execute(sql`UPDATE chatMembers mb SET mb.lastReadMessageId = (SELECT MAX(m.id) FROM chatMessages m WHERE m.conversationId = mb.conversationId AND m.createdAt <= mb.lastReadAt)
      WHERE mb.lastReadAt IS NOT NULL`);
    await db.execute(sql`UPDATE chatMembers SET lastReadMessageId = 0 WHERE lastReadAt IS NOT NULL AND lastReadMessageId IS NULL`);
    applied.push("chatMembers read messages filled in");
  }
  // Once (2026-10-04, the practice's pay calendar: Oct 5–17, Oct 19–31, …): a start saved before then on the
  // old Sep 28 cycle moves to Oct 5, unless a period has already been closed for payroll.
  const [moved] = await db.execute(sql`UPDATE appSettings SET value = JSON_SET(value, '$.anchor', '2026-10-05')
    WHERE \`key\` = 'pay_periods' AND JSON_UNQUOTE(JSON_EXTRACT(value, '$.anchor')) = '2026-09-28'
      AND COALESCE(JSON_LENGTH(JSON_EXTRACT(value, '$.locked')), 0) = 0 AND updatedAt < '2026-10-05'`);
  if ((moved as unknown as { affectedRows?: number }).affectedRows) applied.push("pay periods moved to the Oct 5 cycle");
  applied.push(...(await ensureMetricIndexes(db)));
  const seeded = await seedPlaybooksIfEmpty(db);
  if (seeded) applied.push(seeded);
  return applied;
}
