import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  MERCHANT_ID,
  MERCHANT_NAME,
  VAULT_AS_OF_DATE,
  type AgentAdapterKind,
  type AgenticChallengeRecord,
  type AgenticCheckoutRecord,
  type AgenticCheckoutStatus,
  type AgenticEventRecord,
  type AgenticOrderRecord,
  type CartLineItem,
  type CohortReplaySummary,
  type HistoricalReplayReport,
  type IssuerCohortId,
  type ProcessorId,
  type RolloutBreachDetail,
  type RolloutCohortMetric,
  type RolloutGuardrails,
  type RolloutPaymentEvent,
  type RolloutSnapshot,
  type RolloutStatus,
  type RoutingRule,
  type VaultCutoverSummary,
  type VaultInstrumentStatus,
  type VaultManifestImportLog,
  type VaultSubscriptionRecord,
  type WorkflowApprovalRecord,
  type WorkflowDiffItem,
  type WorkflowReviewPayload,
  type WorkflowRolloutState,
  type WorkflowVersionRecord
} from "../shared/types.js";
import { verifyLocalAuthProof } from "../simulators/localSimulators.js";
import {
  BASELINE_RULES,
  COHORT_LABELS,
  DEFAULT_ROLLOUT_POLICY,
  PROPOSED_V2_RULES,
  buildHistoricalTransactions,
  buildInitialVaultSubscriptions,
  classifyVaultSubscription,
  computeWorkflowPatchHash,
  evaluateRoutingRules,
  type VaultManifestRow
} from "./seedData.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveRepoRoot(): string {
  const candidates = [
    path.resolve(__dirname, "../.."),
    path.resolve(__dirname, "../../.."),
    process.cwd()
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "package.json"))) {
      return dir;
    }
  }
  return path.resolve(__dirname, "../..");
}

export const REPO_ROOT = resolveRepoRoot();
export const DEFAULT_DB_PATH = path.join(REPO_ROOT, "data", "primer-workbench.sqlite");

export interface VaultRenewalReservation {
  idempotencyKey: string;
  subscriptionId: string;
  renewalDueDate: string;
  attemptId: string;
  processInstanceId: string;
  pinnedProcessorId: ProcessorId;
  chargeId: string | null;
  amountMinor: number;
  currency: string;
  status: "PENDING" | "CHARGED" | "FAILED";
  vaultToken: string;
  originalNetworkTransactionId: string | null;
  createdAt: string;
  updatedAt: string;
}

export class PrimerWorkbenchStore {
  public readonly dbPath: string;
  public readonly processInstanceId: string;
  private readonly db: DatabaseSync;

  constructor(dbPath: string = process.env.PRIMER_WORKBENCH_DB || DEFAULT_DB_PATH) {
    this.dbPath = dbPath;
    this.processInstanceId = `proc_${crypto.randomUUID()}`;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.initSchema();
    this.ensureMigrations();
    this.ensureSeeded();
  }

  private initSchema(): void {
    this.db.exec(`
      -- Demo 1: Workflow Release Review
      CREATE TABLE IF NOT EXISTS workflow_versions (
        version_id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        status TEXT NOT NULL,
        proposer TEXT NOT NULL,
        draft_revision INTEGER NOT NULL,
        rules_json TEXT NOT NULL,
        rollout_policy_json TEXT NOT NULL,
        patch_hash TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workflow_historical_txs (
        tx_id TEXT PRIMARY KEY,
        cohort TEXT NOT NULL,
        currency TEXT NOT NULL,
        amount_minor INTEGER NOT NULL,
        processor_id TEXT NOT NULL,
        approved INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workflow_approvals (
        approval_id TEXT PRIMARY KEY,
        workflow_version_id TEXT NOT NULL,
        approved_draft_revision INTEGER NOT NULL,
        approved_patch_hash TEXT NOT NULL,
        approved_rules_json TEXT,
        approved_policy_json TEXT,
        approved_by TEXT NOT NULL,
        approved_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workflow_rollouts (
        rollout_id TEXT PRIMARY KEY,
        workflow_version_id TEXT NOT NULL,
        draft_revision INTEGER NOT NULL,
        patch_hash TEXT NOT NULL,
        approval_id TEXT,
        status TEXT NOT NULL,
        snapshot_rules_json TEXT,
        snapshot_baseline_rules_json TEXT,
        snapshot_policy_json TEXT,
        snapshot_cohort_salt TEXT,
        snapshot_cohorts_json TEXT,
        breach_json TEXT,
        next_traffic_route_version TEXT NOT NULL,
        next_traffic_processor TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workflow_rollout_payments (
        payment_id TEXT PRIMARY KEY,
        rollout_id TEXT NOT NULL,
        cohort TEXT NOT NULL,
        amount_minor INTEGER NOT NULL,
        currency TEXT NOT NULL,
        assignment_group TEXT NOT NULL,
        routing_version TEXT NOT NULL,
        processor_id TEXT NOT NULL,
        approved INTEGER NOT NULL,
        processor_charge_id TEXT,
        decline_code TEXT,
        in_flight_pinned INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      -- Demo 2: Vault Cutover Readiness
      CREATE TABLE IF NOT EXISTS vault_subscriptions (
        subscription_id TEXT PRIMARY KEY,
        customer_alias TEXT NOT NULL,
        plan_name TEXT NOT NULL,
        amount_minor INTEGER NOT NULL,
        currency TEXT NOT NULL,
        renewal_wave TEXT NOT NULL,
        renewal_due_date TEXT NOT NULL,
        scheme TEXT NOT NULL,
        issuer_cohort TEXT NOT NULL,
        requires_network_tx_ref INTEGER NOT NULL,
        imported_into_vault INTEGER NOT NULL,
        vault_token TEXT,
        legacy_processor TEXT NOT NULL,
        legacy_token_valid INTEGER NOT NULL,
        destination_processor TEXT NOT NULL,
        original_network_tx_id TEXT,
        manifest_version INTEGER NOT NULL,
        ambiguous_mapping INTEGER NOT NULL DEFAULT 0,
        conflicting_version INTEGER NOT NULL DEFAULT 0,
        currently_cut_over INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        active_route TEXT NOT NULL,
        explanation TEXT NOT NULL,
        last_charge_id TEXT,
        last_charge_processor TEXT,
        last_charge_status TEXT
      );

      CREATE TABLE IF NOT EXISTS vault_renewal_charges (
        idempotency_key TEXT PRIMARY KEY,
        subscription_id TEXT NOT NULL,
        renewal_due_date TEXT,
        attempt_id TEXT,
        process_instance_id TEXT,
        pinned_processor_id TEXT,
        processor_id TEXT NOT NULL,
        charge_id TEXT,
        amount_minor INTEGER NOT NULL,
        currency TEXT NOT NULL,
        status TEXT NOT NULL,
        vault_token TEXT,
        original_network_tx_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT
      );

      CREATE TABLE IF NOT EXISTS vault_manifest_imports (
        import_id TEXT PRIMARY KEY,
        manifest_name TEXT NOT NULL,
        manifest_version INTEGER NOT NULL,
        applied_count INTEGER NOT NULL,
        unchanged_count INTEGER NOT NULL,
        skipped_older_count INTEGER NOT NULL,
        flagged_review_count INTEGER NOT NULL,
        imported_at TEXT NOT NULL
      );

      -- Demo 3: Agentic Checkout Handoff
      CREATE TABLE IF NOT EXISTS agentic_checkouts (
        checkout_id TEXT PRIMARY KEY,
        intent_id TEXT NOT NULL UNIQUE,
        origin_adapter TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        shopper_alias TEXT NOT NULL,
        merchant_id TEXT NOT NULL,
        status TEXT NOT NULL,
        cart_revision INTEGER NOT NULL,
        items_json TEXT NOT NULL,
        amount_minor INTEGER NOT NULL,
        currency TEXT NOT NULL,
        active_challenge_id TEXT,
        in_flight_challenge_id TEXT,
        in_flight_cart_revision INTEGER,
        in_flight_amount_minor INTEGER,
        in_flight_idempotency_key TEXT,
        expires_at TEXT NOT NULL,
        last_error_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agentic_challenges (
        challenge_id TEXT PRIMARY KEY,
        checkout_id TEXT NOT NULL,
        cart_revision INTEGER NOT NULL,
        amount_minor INTEGER NOT NULL,
        currency TEXT NOT NULL,
        status TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agentic_orders (
        order_id TEXT PRIMARY KEY,
        checkout_id TEXT NOT NULL UNIQUE,
        cart_revision INTEGER NOT NULL,
        amount_minor INTEGER NOT NULL,
        currency TEXT NOT NULL,
        charge_id TEXT NOT NULL,
        processor_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agentic_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        checkout_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        actor TEXT NOT NULL,
        detail TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
  }

  private ensureMigrations(): void {
    const addColumnIfMissing = (table: string, col: string, defSql: string) => {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === col)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${defSql};`);
      }
    };

    addColumnIfMissing("workflow_approvals", "approved_rules_json", "TEXT");
    addColumnIfMissing("workflow_approvals", "approved_policy_json", "TEXT");
    addColumnIfMissing("workflow_rollouts", "snapshot_rules_json", "TEXT");
    addColumnIfMissing("workflow_rollouts", "snapshot_baseline_rules_json", "TEXT");
    addColumnIfMissing("workflow_rollouts", "snapshot_policy_json", "TEXT");
    addColumnIfMissing("workflow_rollouts", "snapshot_cohort_salt", "TEXT");
    addColumnIfMissing("workflow_rollouts", "snapshot_cohorts_json", "TEXT");

    // Migrate legacy vault_renewal_charges where charge_id had NOT NULL constraint
    const vaultCols = this.db.prepare("PRAGMA table_info(vault_renewal_charges)").all() as Array<{
      name: string;
      notnull: number;
    }>;
    const chargeIdCol = vaultCols.find((c) => c.name === "charge_id");
    if (chargeIdCol && chargeIdCol.notnull === 1) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.exec(`
          CREATE TABLE vault_renewal_charges_v2 (
            idempotency_key TEXT PRIMARY KEY,
            subscription_id TEXT NOT NULL,
            renewal_due_date TEXT,
            attempt_id TEXT,
            process_instance_id TEXT,
            pinned_processor_id TEXT,
            processor_id TEXT NOT NULL,
            charge_id TEXT,
            amount_minor INTEGER NOT NULL,
            currency TEXT NOT NULL,
            status TEXT NOT NULL,
            vault_token TEXT,
            original_network_tx_id TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT
          );
          INSERT INTO vault_renewal_charges_v2 (
            idempotency_key, subscription_id, pinned_processor_id, processor_id,
            charge_id, amount_minor, currency, status, created_at, updated_at
          )
          SELECT idempotency_key, subscription_id, processor_id, processor_id,
                 charge_id, amount_minor, currency, status, created_at, created_at
          FROM vault_renewal_charges;
          DROP TABLE vault_renewal_charges;
          ALTER TABLE vault_renewal_charges_v2 RENAME TO vault_renewal_charges;
        `);
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    } else {
      addColumnIfMissing("vault_renewal_charges", "renewal_due_date", "TEXT");
      addColumnIfMissing("vault_renewal_charges", "attempt_id", "TEXT");
      addColumnIfMissing("vault_renewal_charges", "process_instance_id", "TEXT");
      addColumnIfMissing("vault_renewal_charges", "pinned_processor_id", "TEXT");
      addColumnIfMissing("vault_renewal_charges", "vault_token", "TEXT");
      addColumnIfMissing("vault_renewal_charges", "original_network_tx_id", "TEXT");
      addColumnIfMissing("vault_renewal_charges", "updated_at", "TEXT");
    }

    addColumnIfMissing("agentic_checkouts", "in_flight_challenge_id", "TEXT");
    addColumnIfMissing("agentic_checkouts", "in_flight_cart_revision", "INTEGER");
    addColumnIfMissing("agentic_checkouts", "in_flight_amount_minor", "INTEGER");
    addColumnIfMissing("agentic_checkouts", "in_flight_idempotency_key", "TEXT");
  }

  private ensureSeeded(): void {
    const existing = this.db
      .prepare("SELECT version_id FROM workflow_versions WHERE version_id = 'wf_v1'")
      .get() as { version_id: string } | undefined;
    if (!existing) {
      this.seedAllInsideTx();
    }
  }

  private seedAllInsideTx(): void {
    const now = VAULT_AS_OF_DATE + "T08:00:00.000Z";
    const v1Hash = computeWorkflowPatchHash(BASELINE_RULES, DEFAULT_ROLLOUT_POLICY);
    const v2Hash = computeWorkflowPatchHash(PROPOSED_V2_RULES, DEFAULT_ROLLOUT_POLICY);

    const insertWf = this.db.prepare(
      `INSERT INTO workflow_versions (
        version_id, label, status, proposer, draft_revision,
        rules_json, rollout_policy_json, patch_hash, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    insertWf.run(
      "wf_v1",
      "Baseline Routing v1 (Approved)",
      "ACTIVE_BASELINE",
      "BASELINE",
      1,
      JSON.stringify(BASELINE_RULES),
      JSON.stringify(DEFAULT_ROLLOUT_POLICY),
      v1Hash,
      now
    );
    insertWf.run(
      "wf_v2",
      "Proposed EU Processor Split v2",
      "PROPOSED_DRAFT",
      "LOCAL_COMPANION_PROPOSER",
      1,
      JSON.stringify(PROPOSED_V2_RULES),
      JSON.stringify(DEFAULT_ROLLOUT_POLICY),
      v2Hash,
      now
    );

    const insertHist = this.db.prepare(
      `INSERT INTO workflow_historical_txs (
        tx_id, cohort, currency, amount_minor, processor_id, approved
      ) VALUES (?, ?, ?, ?, ?, ?)`
    );
    for (const h of buildHistoricalTransactions()) {
      insertHist.run(
        h.txId,
        h.cohort,
        h.currency,
        h.amountMinor,
        h.processorId,
        h.approved ? 1 : 0
      );
    }

    const insertSub = this.db.prepare(
      `INSERT INTO vault_subscriptions (
        subscription_id, customer_alias, plan_name, amount_minor, currency,
        renewal_wave, renewal_due_date, scheme, issuer_cohort,
        requires_network_tx_ref, imported_into_vault, vault_token,
        legacy_processor, legacy_token_valid, destination_processor,
        original_network_tx_id, manifest_version,
        ambiguous_mapping, conflicting_version, currently_cut_over,
        status, active_route, explanation,
        last_charge_id, last_charge_processor, last_charge_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const s of buildInitialVaultSubscriptions()) {
      insertSub.run(
        s.subscriptionId,
        s.customerAlias,
        s.planName,
        s.amountMinor,
        s.currency,
        s.renewalWave,
        s.renewalDueDate,
        s.scheme,
        s.issuerCohort,
        s.requiresNetworkTxRef ? 1 : 0,
        s.importedIntoVault ? 1 : 0,
        s.vaultToken,
        s.legacyProcessor,
        s.legacyTokenValid ? 1 : 0,
        s.destinationProcessor,
        s.originalNetworkTransactionId,
        s.manifestVersion,
        s.status === "NEEDS_REVIEW_AMBIGUOUS" ? 1 : 0,
        s.status === "NEEDS_REVIEW_CONFLICT" ? 1 : 0,
        0,
        s.status,
        s.activeRoute,
        s.explanation,
        null,
        null,
        null
      );
    }

    this.db
      .prepare(
        `INSERT INTO vault_manifest_imports (
          import_id, manifest_name, manifest_version,
          applied_count, unchanged_count, skipped_older_count, flagged_review_count, imported_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        "imp_initial_v1",
        "initial-vault-export-v1.json",
        1,
        49,
        0,
        0,
        5,
        now
      );
  }

  public resetDemo(): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(`
        DELETE FROM workflow_rollout_payments;
        DELETE FROM workflow_rollouts;
        DELETE FROM workflow_approvals;
        DELETE FROM workflow_historical_txs;
        DELETE FROM workflow_versions;
        DELETE FROM vault_renewal_charges;
        DELETE FROM vault_manifest_imports;
        DELETE FROM vault_subscriptions;
        DELETE FROM agentic_events;
        DELETE FROM agentic_orders;
        DELETE FROM agentic_challenges;
        DELETE FROM agentic_checkouts;
      `);
      this.seedAllInsideTx();
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  // ===========================================================================
  // Demo 1: Workflow Release Review Methods
  // ===========================================================================

  private mapWorkflowRow(row: Record<string, unknown>): WorkflowVersionRecord {
    return {
      versionId: String(row.version_id),
      label: String(row.label),
      status: row.status as WorkflowVersionRecord["status"],
      proposer: row.proposer as WorkflowVersionRecord["proposer"],
      draftRevision: Number(row.draft_revision),
      rules: JSON.parse(String(row.rules_json)) as RoutingRule[],
      rolloutPolicy: JSON.parse(String(row.rollout_policy_json)) as RolloutGuardrails,
      patchHash: String(row.patch_hash),
      updatedAt: String(row.updated_at)
    };
  }

  public getWorkflowVersion(versionId: string): WorkflowVersionRecord {
    const row = this.db
      .prepare("SELECT * FROM workflow_versions WHERE version_id = ?")
      .get(versionId) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`Workflow version not found: ${versionId}`);
    return this.mapWorkflowRow(row);
  }

  public computeWorkflowDiff(
    baseline: WorkflowVersionRecord,
    draft: WorkflowVersionRecord
  ): WorkflowDiffItem[] {
    const diffs: WorkflowDiffItem[] = [];
    for (const rule of draft.rules) {
      const targetName = rule.targetProcessor === "psp_b" ? "Checkout EU (Target)" : "Adyen EU (Legacy)";
      if (rule.targetProcessor === "psp_b") {
        diffs.push({
          kind: "ADDED",
          ruleId: rule.ruleId,
          summary: `Route ${rule.issuerCohorts.join(", ")} (${rule.currencies.join("/")}) to ${targetName}`,
          before: "Adyen EU (Legacy) · wf_v1",
          after: `${targetName} · priority ${rule.priority}`
        });
      } else {
        diffs.push({
          kind: "UNCHANGED",
          ruleId: rule.ruleId,
          summary: `Keep ${rule.issuerCohorts.join(", ")} on ${targetName}`,
          before: "Adyen EU (Legacy)",
          after: targetName
        });
      }
    }
    diffs.push({
      kind: "MODIFIED",
      ruleId: "rollout_guardrails",
      summary: `Rollout policy: ${draft.rolloutPolicy.pilotPercent}% pilot / ${draft.rolloutPolicy.controlPercent}% control; pause if overall < ${(draft.rolloutPolicy.overallMinAuthRate * 100).toFixed(0)}% or ${draft.rolloutPolicy.protectedCohort} < ${(draft.rolloutPolicy.protectedCohortMinAuthRate * 100).toFixed(0)}% (n ≥ ${draft.rolloutPolicy.minSamplePerProtectedCohort})`,
      before: `Baseline v1 (100% psp_a · hash ${baseline.patchHash})`,
      after: `Draft v2 rev ${draft.draftRevision} (hash ${draft.patchHash})`
    });
    return diffs;
  }

  public computeHistoricalReplay(
    baseline: WorkflowVersionRecord,
    draft: WorkflowVersionRecord
  ): HistoricalReplayReport {
    const allHist = this.db
      .prepare("SELECT * FROM workflow_historical_txs ORDER BY tx_id ASC")
      .all() as Array<{
      tx_id: string;
      cohort: IssuerCohortId;
      currency: string;
      amount_minor: number;
      processor_id: ProcessorId;
      approved: number;
    }>;

    // Historical baseline dataset (the 60 baseline merchant payments on psp_a)
    const baselineTxs = allHist.filter((h) => h.processor_id === "psp_a");
    // Historical observations that actually ran on psp_b in the past
    const targetHistTxs = allHist.filter((h) => h.processor_id === "psp_b");

    const cohortsList: IssuerCohortId[] = [
      "FR_BNP_VISA",
      "UK_BARCLAYS_CREDIT",
      "DE_SPARKASSE_DEBIT",
      "NL_ING_DEBIT"
    ];

    let routingChangesCount = 0;
    let currentOverallApproved = 0;
    const cohorts: CohortReplaySummary[] = [];

    for (const cohort of cohortsList) {
      const cohortBaseline = baselineTxs.filter((t) => t.cohort === cohort);
      const sampleCurrency = cohortBaseline[0]?.currency ?? "EUR";
      const currentRoute = evaluateRoutingRules(baseline.rules, cohort, sampleCurrency);
      const proposedRoute = evaluateRoutingRules(draft.rules, cohort, sampleCurrency);

      const changedCount = currentRoute !== proposedRoute ? cohortBaseline.length : 0;
      routingChangesCount += changedCount;

      const curApproved = cohortBaseline.filter((t) => t.approved === 1).length;
      currentOverallApproved += curApproved;

      if (proposedRoute === currentRoute) {
        cohorts.push({
          cohort,
          cohortLabel: COHORT_LABELS[cohort],
          isProtected: cohort === draft.rolloutPolicy.protectedCohort,
          totalHistorical: cohortBaseline.length,
          changedRouteCount: 0,
          currentRoute,
          proposedRoute,
          currentObservedApproved: curApproved,
          currentObservedTotal: cohortBaseline.length,
          currentAuthRate: cohortBaseline.length > 0 ? curApproved / cohortBaseline.length : 0,
          proposedObservedApproved: curApproved,
          proposedObservedTotal: cohortBaseline.length,
          proposedAuthRate: cohortBaseline.length > 0 ? curApproved / cohortBaseline.length : 0,
          evidenceStatus: "OBSERVED",
          evidenceNote: "Route unchanged — retains observed baseline history on Adyen EU."
        });
      } else {
        const propHist = targetHistTxs.filter((t) => t.cohort === cohort);
        if (propHist.length === 0) {
          cohorts.push({
            cohort,
            cohortLabel: COHORT_LABELS[cohort],
            isProtected: cohort === draft.rolloutPolicy.protectedCohort,
            totalHistorical: cohortBaseline.length,
            changedRouteCount: changedCount,
            currentRoute,
            proposedRoute,
            currentObservedApproved: curApproved,
            currentObservedTotal: cohortBaseline.length,
            currentAuthRate: cohortBaseline.length > 0 ? curApproved / cohortBaseline.length : 0,
            proposedObservedApproved: 0,
            proposedObservedTotal: 0,
            proposedAuthRate: null,
            evidenceStatus: "INSUFFICIENT_EVIDENCE",
            evidenceNote:
              "Untried route: 0 historical observations on Checkout EU for this issuer cohort. Requires guarded pilot."
          });
        } else {
          const propApp = propHist.filter((t) => t.approved === 1).length;
          cohorts.push({
            cohort,
            cohortLabel: COHORT_LABELS[cohort],
            isProtected: cohort === draft.rolloutPolicy.protectedCohort,
            totalHistorical: cohortBaseline.length,
            changedRouteCount: changedCount,
            currentRoute,
            proposedRoute,
            currentObservedApproved: curApproved,
            currentObservedTotal: cohortBaseline.length,
            currentAuthRate: cohortBaseline.length > 0 ? curApproved / cohortBaseline.length : 0,
            proposedObservedApproved: propApp,
            proposedObservedTotal: propHist.length,
            proposedAuthRate: propApp / propHist.length,
            evidenceStatus: "OBSERVED",
            evidenceNote: `Observed on Checkout EU across ${propHist.length} historical transactions.`
          });
        }
      }
    }

    return {
      totalTransactions: baselineTxs.length,
      routingChangesCount,
      unchangedCount: baselineTxs.length - routingChangesCount,
      currentOverallApproved,
      currentOverallRate: baselineTxs.length > 0 ? currentOverallApproved / baselineTxs.length : 0,
      cohorts
    };
  }

  public getLatestWorkflowApproval(draft: WorkflowVersionRecord): WorkflowApprovalRecord | null {
    const row = this.db
      .prepare("SELECT * FROM workflow_approvals ORDER BY rowid DESC LIMIT 1")
      .get() as Record<string, unknown> | undefined;
    if (!row) return null;

    const approvedDraftRevision = Number(row.approved_draft_revision);
    const approvedPatchHash = String(row.approved_patch_hash);
    return {
      approvalId: String(row.approval_id),
      workflowVersionId: String(row.workflow_version_id),
      approvedDraftRevision,
      approvedPatchHash,
      approvedBy: String(row.approved_by),
      approvedAt: String(row.approved_at),
      isValidForCurrentDraft:
        String(row.workflow_version_id) === draft.versionId &&
        approvedDraftRevision === draft.draftRevision &&
        approvedPatchHash === draft.patchHash
    };
  }

  public approveWorkflowDraft(approvedBy = "payments-lead@nordic-audio.example"): WorkflowApprovalRecord {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const draft = this.getWorkflowVersion("wf_v2");
      const approvalId = `appr_${crypto.randomBytes(4).toString("hex")}`;
      const approvedAt = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO workflow_approvals (
            approval_id, workflow_version_id, approved_draft_revision,
            approved_patch_hash, approved_rules_json, approved_policy_json,
            approved_by, approved_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          approvalId,
          draft.versionId,
          draft.draftRevision,
          draft.patchHash,
          JSON.stringify(draft.rules),
          JSON.stringify(draft.rolloutPolicy),
          approvedBy,
          approvedAt
        );
      this.db.exec("COMMIT");
      return {
        approvalId,
        workflowVersionId: draft.versionId,
        approvedDraftRevision: draft.draftRevision,
        approvedPatchHash: draft.patchHash,
        approvedBy,
        approvedAt,
        isValidForCurrentDraft: true
      };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  public editWorkflowDraft(patch: {
    pilotPercent?: number;
    protectedCohortMinAuthRate?: number;
    overallMinAuthRate?: number;
  }): WorkflowVersionRecord {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const draft = this.getWorkflowVersion("wf_v2");
      const nextPilot =
        typeof patch.pilotPercent === "number" && patch.pilotPercent >= 5 && patch.pilotPercent <= 50
          ? Math.round(patch.pilotPercent)
          : draft.rolloutPolicy.pilotPercent === 25
            ? 35
            : 25;
      const nextThreshold =
        typeof patch.protectedCohortMinAuthRate === "number" &&
        patch.protectedCohortMinAuthRate >= 0.5 &&
        patch.protectedCohortMinAuthRate <= 0.99
          ? patch.protectedCohortMinAuthRate
          : draft.rolloutPolicy.protectedCohortMinAuthRate;

      const nextPolicy: RolloutGuardrails = {
        ...draft.rolloutPolicy,
        pilotPercent: nextPilot,
        controlPercent: 100 - nextPilot,
        protectedCohortMinAuthRate: nextThreshold,
        overallMinAuthRate: patch.overallMinAuthRate ?? draft.rolloutPolicy.overallMinAuthRate
      };
      const nextRev = draft.draftRevision + 1;
      const nextHash = computeWorkflowPatchHash(draft.rules, nextPolicy);
      const updatedAt = new Date().toISOString();

      this.db
        .prepare(
          `UPDATE workflow_versions
           SET draft_revision = ?, rollout_policy_json = ?, patch_hash = ?, updated_at = ?
           WHERE version_id = 'wf_v2'`
        )
        .run(nextRev, JSON.stringify(nextPolicy), nextHash, updatedAt);

      this.db.exec("COMMIT");
      return this.getWorkflowVersion("wf_v2");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  public getApprovalById(approvalId: string): WorkflowApprovalRecord | null {
    const draft = this.getWorkflowVersion("wf_v2");
    const row = this.db
      .prepare("SELECT * FROM workflow_approvals WHERE approval_id = ?")
      .get(approvalId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const approvedDraftRevision = Number(row.approved_draft_revision);
    const approvedPatchHash = String(row.approved_patch_hash);
    return {
      approvalId: String(row.approval_id),
      workflowVersionId: String(row.workflow_version_id),
      approvedDraftRevision,
      approvedPatchHash,
      approvedBy: String(row.approved_by),
      approvedAt: String(row.approved_at),
      isValidForCurrentDraft:
        String(row.workflow_version_id) === draft.versionId &&
        approvedDraftRevision === draft.draftRevision &&
        approvedPatchHash === draft.patchHash
    };
  }

  private hydrateRolloutRow(row: Record<string, unknown>): WorkflowRolloutState {
    const rolloutId = String(row.rollout_id);
    const paymentRows = this.db
      .prepare("SELECT * FROM workflow_rollout_payments WHERE rollout_id = ? ORDER BY rowid ASC")
      .all(rolloutId) as Array<Record<string, unknown>>;

    const payments: RolloutPaymentEvent[] = paymentRows.map((p) => ({
      paymentId: String(p.payment_id),
      cohort: p.cohort as IssuerCohortId,
      amountMinor: Number(p.amount_minor),
      currency: String(p.currency),
      assignmentGroup: p.assignment_group as RolloutPaymentEvent["assignmentGroup"],
      routingVersion: String(p.routing_version),
      processorId: p.processor_id as ProcessorId,
      approved: Number(p.approved) === 1,
      processorChargeId: p.processor_charge_id ? String(p.processor_charge_id) : null,
      declineCode: p.decline_code ? String(p.decline_code) : null,
      inFlightPinned: Number(p.in_flight_pinned) === 1,
      createdAt: String(p.created_at)
    }));

    // Always read frozen immutable snapshot persisted at rollout launch — never mutable live draft!
    const fallbackDraft =
      !row.snapshot_rules_json || !row.snapshot_policy_json
        ? this.getWorkflowVersion("wf_v2")
        : null;
    const fallbackBaseline = !row.snapshot_baseline_rules_json
      ? this.getWorkflowVersion("wf_v1")
      : null;

    const snapshotRules = row.snapshot_rules_json
      ? (JSON.parse(String(row.snapshot_rules_json)) as RoutingRule[])
      : fallbackDraft!.rules;
    const snapshotBaselineRules = row.snapshot_baseline_rules_json
      ? (JSON.parse(String(row.snapshot_baseline_rules_json)) as RoutingRule[])
      : fallbackBaseline!.rules;
    const snapshotPolicy = row.snapshot_policy_json
      ? (JSON.parse(String(row.snapshot_policy_json)) as RolloutGuardrails)
      : fallbackDraft!.rolloutPolicy;
    const snapshotCohortSalt = row.snapshot_cohort_salt
      ? String(row.snapshot_cohort_salt)
      : rolloutId;
    const snapshotCohorts: IssuerCohortId[] = row.snapshot_cohorts_json
      ? (JSON.parse(String(row.snapshot_cohorts_json)) as IssuerCohortId[])
      : ["FR_BNP_VISA", "UK_BARCLAYS_CREDIT", "DE_SPARKASSE_DEBIT"];

    const snapshot: RolloutSnapshot = {
      workflowVersionId: String(row.workflow_version_id),
      draftRevision: Number(row.draft_revision),
      patchHash: String(row.patch_hash),
      cohortAssignmentSalt: snapshotCohortSalt,
      affectedCohorts: snapshotCohorts,
      rules: snapshotRules,
      baselineRules: snapshotBaselineRules,
      rolloutPolicy: snapshotPolicy
    };

    const pilotPayments = payments.filter((p) => p.assignmentGroup === "PILOT");
    const controlPayments = payments.filter((p) => p.assignmentGroup === "CONTROL");
    const breach: RolloutBreachDetail | null = row.breach_json
      ? (JSON.parse(String(row.breach_json)) as RolloutBreachDetail)
      : null;

    const cohorts: RolloutCohortMetric[] = snapshot.affectedCohorts.map((c) => {
      const pList = pilotPayments.filter((x) => x.cohort === c);
      const cList = controlPayments.filter((x) => x.cohort === c);
      const pApp = pList.filter((x) => x.approved).length;
      const cApp = cList.filter((x) => x.approved).length;
      const pRate = pList.length > 0 ? pApp / pList.length : 0;
      const cRate = cList.length > 0 ? cApp / cList.length : 0;
      return {
        cohort: c,
        cohortLabel: COHORT_LABELS[c],
        isProtected: c === snapshot.rolloutPolicy.protectedCohort,
        pilotApproved: pApp,
        pilotTotal: pList.length,
        pilotAuthRate: pRate,
        controlApproved: cApp,
        controlTotal: cList.length,
        controlAuthRate: cRate,
        breached: breach?.cohort === c
      };
    });

    const inFlightPayment = payments.find((p) => p.inFlightPinned) ?? null;

    return {
      rolloutId,
      workflowVersionId: String(row.workflow_version_id),
      draftRevision: Number(row.draft_revision),
      patchHash: String(row.patch_hash),
      approvalId: row.approval_id ? String(row.approval_id) : null,
      status: row.status as RolloutStatus,
      snapshot,
      pilotApproved: pilotPayments.filter((p) => p.approved).length,
      pilotTotal: pilotPayments.length,
      controlApproved: controlPayments.filter((p) => p.approved).length,
      controlTotal: controlPayments.length,
      breach,
      cohorts,
      payments,
      inFlightPayment,
      nextTrafficRouteVersion: String(row.next_traffic_route_version),
      nextTrafficProcessor: row.next_traffic_processor as ProcessorId,
      updatedAt: String(row.updated_at)
    };
  }

  public getLatestRollout(): WorkflowRolloutState | null {
    const row = this.db
      .prepare("SELECT * FROM workflow_rollouts ORDER BY rowid DESC LIMIT 1")
      .get() as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.hydrateRolloutRow(row);
  }

  public getRolloutById(rolloutId: string): WorkflowRolloutState | null {
    const row = this.db
      .prepare("SELECT * FROM workflow_rollouts WHERE rollout_id = ?")
      .get(rolloutId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.hydrateRolloutRow(row);
  }

  public launchWorkflowRolloutAtomic(approvalId?: string):
    | { ok: true; rolloutId: string; snapshot: RolloutSnapshot }
    | { ok: false; errorCode: "APPROVAL_REQUIRED" | "APPROVAL_STALE_FOR_DRAFT"; error: string } {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const baseline = this.getWorkflowVersion("wf_v1");
      const draft = this.getWorkflowVersion("wf_v2");
      const approval = approvalId
        ? this.getApprovalById(approvalId)
        : this.getLatestWorkflowApproval(draft);

      if (!approval) {
        this.db.exec("COMMIT");
        return {
          ok: false,
          errorCode: "APPROVAL_REQUIRED",
          error: "An explicit approval for the current draft version is required before launch."
        };
      }

      if (!approval.isValidForCurrentDraft) {
        this.db.exec("COMMIT");
        return {
          ok: false,
          errorCode: "APPROVAL_STALE_FOR_DRAFT",
          error: `Approval ${approval.approvalId} is bound to rev ${approval.approvedDraftRevision} (${approval.approvedPatchHash}), but current draft is rev ${draft.draftRevision} (${draft.patchHash}). Re-approve the updated draft before launching.`
        };
      }

      const approvalRow = this.db
        .prepare("SELECT approved_rules_json, approved_policy_json FROM workflow_approvals WHERE approval_id = ?")
        .get(approval.approvalId) as
        | { approved_rules_json: string | null; approved_policy_json: string | null }
        | undefined;

      const frozenRules: RoutingRule[] = approvalRow?.approved_rules_json
        ? (JSON.parse(approvalRow.approved_rules_json) as RoutingRule[])
        : draft.rules;
      const frozenPolicy: RolloutGuardrails = approvalRow?.approved_policy_json
        ? (JSON.parse(approvalRow.approved_policy_json) as RolloutGuardrails)
        : draft.rolloutPolicy;

      const canonicalCohorts: IssuerCohortId[] = [
        "FR_BNP_VISA",
        "UK_BARCLAYS_CREDIT",
        "DE_SPARKASSE_DEBIT",
        "NL_ING_DEBIT"
      ];
      const affectedCohorts = canonicalCohorts.filter((c) => {
        const cur = evaluateRoutingRules(baseline.rules, c, c === "UK_BARCLAYS_CREDIT" ? "GBP" : "EUR");
        const prop = evaluateRoutingRules(frozenRules, c, c === "UK_BARCLAYS_CREDIT" ? "GBP" : "EUR");
        return cur !== prop || c === frozenPolicy.protectedCohort;
      });

      const rolloutId = `roll_${crypto.randomBytes(4).toString("hex")}`;
      const now = new Date().toISOString();
      const snapshot: RolloutSnapshot = {
        workflowVersionId: draft.versionId,
        draftRevision: draft.draftRevision,
        patchHash: draft.patchHash,
        cohortAssignmentSalt: rolloutId,
        affectedCohorts,
        rules: frozenRules,
        baselineRules: baseline.rules,
        rolloutPolicy: frozenPolicy
      };

      this.db
        .prepare(
          `INSERT INTO workflow_rollouts (
            rollout_id, workflow_version_id, draft_revision, patch_hash,
            approval_id, status,
            snapshot_rules_json, snapshot_baseline_rules_json,
            snapshot_policy_json, snapshot_cohort_salt, snapshot_cohorts_json,
            breach_json, next_traffic_route_version, next_traffic_processor, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          rolloutId,
          snapshot.workflowVersionId,
          snapshot.draftRevision,
          snapshot.patchHash,
          approval.approvalId,
          "RUNNING",
          JSON.stringify(snapshot.rules),
          JSON.stringify(snapshot.baselineRules),
          JSON.stringify(snapshot.rolloutPolicy),
          snapshot.cohortAssignmentSalt,
          JSON.stringify(snapshot.affectedCohorts),
          null,
          snapshot.workflowVersionId,
          "psp_b",
          now
        );

      this.db.exec("COMMIT");
      return { ok: true, rolloutId, snapshot };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  public recordRolloutPayment(
    rolloutId: string,
    payment: Omit<RolloutPaymentEvent, "createdAt">
  ): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO workflow_rollout_payments (
          payment_id, rollout_id, cohort, amount_minor, currency,
          assignment_group, routing_version, processor_id, approved,
          processor_charge_id, decline_code, in_flight_pinned, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        payment.paymentId,
        rolloutId,
        payment.cohort,
        payment.amountMinor,
        payment.currency,
        payment.assignmentGroup,
        payment.routingVersion,
        payment.processorId,
        payment.approved ? 1 : 0,
        payment.processorChargeId,
        payment.declineCode,
        payment.inFlightPinned ? 1 : 0,
        now
      );
  }

  public pauseRolloutForBreach(rolloutId: string, breach: RolloutBreachDetail): void {
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `UPDATE workflow_rollouts
           SET status = 'PAUSED_GUARDRAIL_BREACH',
               breach_json = ?,
               next_traffic_route_version = 'wf_v1',
               next_traffic_processor = 'psp_a',
               updated_at = ?
           WHERE rollout_id = ?`
        )
        .run(JSON.stringify(breach), now, rolloutId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  public getWorkflowReviewPayload(): WorkflowReviewPayload {
    const baseline = this.getWorkflowVersion("wf_v1");
    const draft = this.getWorkflowVersion("wf_v2");
    return {
      merchantId: MERCHANT_ID,
      merchantName: MERCHANT_NAME,
      baseline,
      draft,
      diff: this.computeWorkflowDiff(baseline, draft),
      replay: this.computeHistoricalReplay(baseline, draft),
      latestApproval: this.getLatestWorkflowApproval(draft),
      rollout: this.getLatestRollout()
    };
  }

  // ===========================================================================
  // Demo 2: Vault Cutover Readiness Methods
  // ===========================================================================

  public listVaultSubscriptions(): VaultSubscriptionRecord[] {
    const chargeCounts = this.db
      .prepare(
        `SELECT subscription_id, COUNT(*) AS cnt
         FROM vault_renewal_charges
         WHERE status = 'CHARGED'
         GROUP BY subscription_id`
      )
      .all() as Array<{ subscription_id: string; cnt: number }>;
    const countMap = new Map(chargeCounts.map((r) => [r.subscription_id, Number(r.cnt)]));

    const pendingRows = this.db
      .prepare(
        `SELECT subscription_id, idempotency_key, COALESCE(pinned_processor_id, processor_id) AS pinned_proc
         FROM vault_renewal_charges
         WHERE status = 'PENDING'`
      )
      .all() as Array<{
      subscription_id: string;
      idempotency_key: string;
      pinned_proc: ProcessorId;
    }>;
    const pendingMap = new Map(
      pendingRows.map((p) => [
        p.subscription_id,
        { processorId: p.pinned_proc, idempotencyKey: p.idempotency_key }
      ])
    );

    const rows = this.db
      .prepare("SELECT * FROM vault_subscriptions ORDER BY subscription_id ASC")
      .all() as Array<Record<string, unknown>>;

    return rows.map((r) => {
      const id = String(r.subscription_id);
      const pending = pendingMap.get(id) ?? null;
      return {
        subscriptionId: id,
        customerAlias: String(r.customer_alias),
        planName: String(r.plan_name),
        amountMinor: Number(r.amount_minor),
        currency: String(r.currency),
        renewalWave: r.renewal_wave as VaultSubscriptionRecord["renewalWave"],
        renewalDueDate: String(r.renewal_due_date),
        scheme: r.scheme as VaultSubscriptionRecord["scheme"],
        issuerCohort: r.issuer_cohort as IssuerCohortId,
        requiresNetworkTxRef: Number(r.requires_network_tx_ref) === 1,
        importedIntoVault: Number(r.imported_into_vault) === 1,
        vaultToken: r.vault_token ? String(r.vault_token) : null,
        legacyProcessor: r.legacy_processor as ProcessorId,
        legacyTokenValid: Number(r.legacy_token_valid) === 1,
        destinationProcessor: r.destination_processor as ProcessorId,
        originalNetworkTransactionId: r.original_network_tx_id
          ? String(r.original_network_tx_id)
          : null,
        manifestVersion: Number(r.manifest_version),
        status: r.status as VaultInstrumentStatus,
        activeRoute: r.active_route as ProcessorId | "REVIEW_HOLD",
        explanation: String(r.explanation),
        lastChargeId: r.last_charge_id ? String(r.last_charge_id) : null,
        lastChargeProcessor: r.last_charge_processor
          ? (r.last_charge_processor as ProcessorId)
          : null,
        lastChargeStatus: r.last_charge_status
          ? (r.last_charge_status as "PENDING" | "CHARGED" | "FAILED")
          : null,
        pendingChargeProcessor: pending ? pending.processorId : null,
        pendingIdempotencyKey: pending ? pending.idempotencyKey : null,
        duplicateChargeDetected: (countMap.get(id) ?? 0) > 1,
        chargeCount: countMap.get(id) ?? 0
      };
    });
  }

  public listVaultRenewalCharges(): VaultRenewalReservation[] {
    const rows = this.db
      .prepare("SELECT * FROM vault_renewal_charges ORDER BY created_at ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRenewalReservationRow(r));
  }

  private mapRenewalReservationRow(r: Record<string, unknown>): VaultRenewalReservation {
    return {
      idempotencyKey: String(r.idempotency_key),
      subscriptionId: String(r.subscription_id),
      renewalDueDate: String(r.renewal_due_date ?? ""),
      attemptId: String(r.attempt_id ?? ""),
      processInstanceId: String(r.process_instance_id ?? ""),
      pinnedProcessorId: (r.pinned_processor_id || r.processor_id) as ProcessorId,
      chargeId: r.charge_id ? String(r.charge_id) : null,
      amountMinor: Number(r.amount_minor),
      currency: String(r.currency),
      status: r.status as VaultRenewalReservation["status"],
      vaultToken: String(r.vault_token ?? ""),
      originalNetworkTransactionId: r.original_network_tx_id
        ? String(r.original_network_tx_id)
        : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at ?? r.created_at)
    };
  }

  public listPendingRenewalReservations(): VaultRenewalReservation[] {
    const rows = this.db
      .prepare("SELECT * FROM vault_renewal_charges WHERE status = 'PENDING' ORDER BY created_at ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRenewalReservationRow(r));
  }

  public listVaultImportLogs(): VaultManifestImportLog[] {
    const rows = this.db
      .prepare("SELECT * FROM vault_manifest_imports ORDER BY rowid DESC")
      .all() as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      importId: String(r.import_id),
      manifestName: String(r.manifest_name),
      manifestVersion: Number(r.manifest_version),
      appliedCount: Number(r.applied_count),
      unchangedCount: Number(r.unchanged_count),
      skippedOlderCount: Number(r.skipped_older_count),
      flaggedReviewCount: Number(r.flagged_review_count),
      importedAt: String(r.imported_at)
    }));
  }

  public getVaultSummary(subs: VaultSubscriptionRecord[]): VaultCutoverSummary {
    const totalSubscriptions = subs.length;
    const importedCount = subs.filter((s) => s.importedIntoVault).length;
    const readyToRenewNewCount = subs.filter(
      (s) => s.status === "READY_FOR_CUTOVER" || s.status === "CUT_OVER_TO_NEW"
    ).length;
    const cutOverCount = subs.filter((s) => s.status === "CUT_OVER_TO_NEW").length;
    const blockedMissingRefCount = subs.filter(
      (s) => s.status === "BLOCKED_MISSING_REF_KEEP_OLD"
    ).length;
    const blockedDueTomorrowCount = subs.filter(
      (s) =>
        s.status === "BLOCKED_MISSING_REF_KEEP_OLD" &&
        (s.renewalWave === "TOMORROW_WAVE_1" || s.renewalWave === "TOMORROW_WAVE_2")
    ).length;
    const needsReviewCount = subs.filter((s) => s.status.startsWith("NEEDS_REVIEW_")).length;
    const notImportedCount = subs.filter((s) => !s.importedIntoVault).length;

    const charges = this.db
      .prepare("SELECT subscription_id, processor_id, status FROM vault_renewal_charges")
      .all() as Array<{ subscription_id: string; processor_id: ProcessorId; status: string }>;
    const okCharges = charges.filter((c) => c.status === "CHARGED");
    const pendingRenewalCount = charges.filter((c) => c.status === "PENDING").length;
    const chargesOnOldProcessor = okCharges.filter((c) => c.processor_id === "psp_a").length;
    const chargesOnNewProcessor = okCharges.filter((c) => c.processor_id === "psp_b").length;

    const perSub = new Map<string, number>();
    for (const c of okCharges) {
      perSub.set(c.subscription_id, (perSub.get(c.subscription_id) ?? 0) + 1);
    }
    let duplicateChargeCount = 0;
    for (const cnt of perSub.values()) {
      if (cnt > 1) duplicateChargeCount += cnt - 1;
    }

    return {
      totalSubscriptions,
      importedCount,
      importedPct: totalSubscriptions > 0 ? Math.round((importedCount / totalSubscriptions) * 100) : 0,
      readyToRenewNewCount,
      cutOverCount,
      blockedMissingRefCount,
      blockedDueTomorrowCount,
      needsReviewCount,
      notImportedCount,
      chargesOnOldProcessor,
      chargesOnNewProcessor,
      totalSuccessfulCharges: okCharges.length,
      pendingRenewalCount,
      duplicateChargeCount,
      crossPspDuplicateCount: 0,
      ledgerDiscrepancyCount: 0
    };
  }

  public cutOverEligibleRenewals(): { movedCount: number; deferredPendingCount: number } {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const allReady = this.db
        .prepare("SELECT subscription_id FROM vault_subscriptions WHERE status = 'READY_FOR_CUTOVER'")
        .all() as Array<{ subscription_id: string }>;

      const pendingSubIds = new Set(
        (
          this.db
            .prepare("SELECT subscription_id FROM vault_renewal_charges WHERE status = 'PENDING'")
            .all() as Array<{ subscription_id: string }>
        ).map((r) => r.subscription_id)
      );

      const eligible = allReady.filter((r) => !pendingSubIds.has(r.subscription_id));
      const deferredPendingCount = allReady.length - eligible.length;

      const stmt = this.db.prepare(
        `UPDATE vault_subscriptions
         SET currently_cut_over = 1,
             status = 'CUT_OVER_TO_NEW',
             active_route = destination_processor,
             explanation = 'Verified vault token and required network transaction reference present. Cut over to Checkout EU.'
         WHERE subscription_id = ?`
      );
      for (const row of eligible) {
        stmt.run(row.subscription_id);
      }
      this.db.exec("COMMIT");
      return { movedCount: eligible.length, deferredPendingCount };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * Idempotently ingests a vault migration manifest.
   * - Never overwrites a newer verified manifest_version with an older manifest_version.
   * - Replaying the exact same manifest leaves mappings and assignments untouched.
   * - Only advances subscriptions whose incoming manifest is newer and fixes missing references.
   */
  public importVaultManifest(
    manifestName: string,
    manifestVersion: number,
    rows: VaultManifestRow[]
  ): VaultManifestImportLog {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      let appliedCount = 0;
      let unchangedCount = 0;
      let skippedOlderCount = 0;
      let flaggedReviewCount = 0;

      const selectStmt = this.db.prepare(
        "SELECT * FROM vault_subscriptions WHERE subscription_id = ?"
      );
      const updateStmt = this.db.prepare(
        `UPDATE vault_subscriptions
         SET imported_into_vault = ?,
             vault_token = ?,
             original_network_tx_id = ?,
             manifest_version = ?,
             ambiguous_mapping = ?,
             conflicting_version = ?,
             status = ?,
             active_route = ?,
             explanation = ?
         WHERE subscription_id = ?`
      );

      for (const incoming of rows) {
        const current = selectStmt.get(incoming.subscriptionId) as
          | Record<string, unknown>
          | undefined;
        if (!current) continue;

        const currentVer = Number(current.manifest_version);
        if (incoming.manifestVersion < currentVer) {
          // Strict monotonic protection: older manifest NEVER overwrites a newer verified mapping
          skippedOlderCount += 1;
          continue;
        }

        const sameToken = (current.vault_token ?? null) === (incoming.vaultToken ?? null);
        const sameRef =
          (current.original_network_tx_id ?? null) ===
          (incoming.originalNetworkTransactionId ?? null);
        const sameVer = currentVer === incoming.manifestVersion;
        if (sameVer && sameToken && sameRef) {
          unchangedCount += 1;
          continue;
        }

        const nextImported = Boolean(incoming.vaultToken);
        const nextAmbiguous = Boolean(incoming.ambiguousMapping);
        const nextConflict = Boolean(incoming.conflictingVersion);
        const currentlyCutOver = Number(current.currently_cut_over) === 1;

        const classified = classifyVaultSubscription({
          importedIntoVault: nextImported,
          vaultToken: incoming.vaultToken,
          requiresNetworkTxRef: Number(current.requires_network_tx_ref) === 1,
          originalNetworkTransactionId: incoming.originalNetworkTransactionId,
          legacyTokenValid: Number(current.legacy_token_valid) === 1,
          ambiguousMapping: nextAmbiguous,
          conflictingVersion: nextConflict,
          currentlyCutOver
        });

        updateStmt.run(
          nextImported ? 1 : 0,
          incoming.vaultToken,
          incoming.originalNetworkTransactionId,
          incoming.manifestVersion,
          nextAmbiguous ? 1 : 0,
          nextConflict ? 1 : 0,
          classified.status,
          classified.activeRoute,
          classified.explanation,
          incoming.subscriptionId
        );

        if (classified.status.startsWith("NEEDS_REVIEW_")) {
          flaggedReviewCount += 1;
        }
        appliedCount += 1;
      }

      const importId = `imp_${crypto.randomBytes(4).toString("hex")}`;
      const importedAt = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO vault_manifest_imports (
            import_id, manifest_name, manifest_version,
            applied_count, unchanged_count, skipped_older_count, flagged_review_count, imported_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          importId,
          manifestName,
          manifestVersion,
          appliedCount,
          unchangedCount,
          skippedOlderCount,
          flaggedReviewCount,
          importedAt
        );

      this.db.exec("COMMIT");
      return {
        importId,
        manifestName,
        manifestVersion,
        appliedCount,
        unchangedCount,
        skippedOlderCount,
        flaggedReviewCount,
        importedAt
      };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  public getVaultSubscription(subscriptionId: string): VaultSubscriptionRecord | null {
    const all = this.listVaultSubscriptions();
    return all.find((s) => s.subscriptionId === subscriptionId) ?? null;
  }

  /**
   * Atomically reserves a renewal attempt BEFORE contacting any processor.
   * - Re-reads the fresh subscription row inside BEGIN IMMEDIATE (never trusts stale pre-await lists).
   * - Pins both `idempotency_key` and `pinned_processor_id` atomically while unresolved (`PENDING`).
   * - If a `PENDING` reservation already exists, returns `PENDING_RECONCILE` so the caller MUST
   *   reconcile against the pinned processor before retrying or switching routes.
   */
  public reserveRenewalAttempt(subscriptionId: string):
    | { action: "NOT_FOUND" }
    | { action: "HELD_FOR_REVIEW" }
    | { action: "ALREADY_CHARGED"; reservation: VaultRenewalReservation }
    | {
        action: "PENDING_RECONCILE";
        reservation: VaultRenewalReservation;
        subscription: VaultSubscriptionRecord;
      }
    | {
        action: "RESERVED";
        reservation: VaultRenewalReservation;
        subscription: VaultSubscriptionRecord;
      } {
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const subRow = this.db
        .prepare("SELECT * FROM vault_subscriptions WHERE subscription_id = ?")
        .get(subscriptionId) as Record<string, unknown> | undefined;
      if (!subRow) {
        this.db.exec("COMMIT");
        return { action: "NOT_FOUND" };
      }

      const renewalDueDate = String(subRow.renewal_due_date);
      const idempotencyKey = `renewal:${subscriptionId}:${renewalDueDate}`;

      const existingRow = this.db
        .prepare("SELECT * FROM vault_renewal_charges WHERE idempotency_key = ?")
        .get(idempotencyKey) as Record<string, unknown> | undefined;

      if (existingRow) {
        const existing = this.mapRenewalReservationRow(existingRow);
        if (existing.status === "CHARGED") {
          this.db.exec("COMMIT");
          return { action: "ALREADY_CHARGED", reservation: existing };
        }
        if (existing.status === "PENDING") {
          this.db.exec("COMMIT");
          return {
            action: "PENDING_RECONCILE",
            reservation: existing,
            subscription: this.getVaultSubscription(subscriptionId)!
          };
        }
      }

      const activeRoute = String(subRow.active_route) as ProcessorId | "REVIEW_HOLD";
      if (activeRoute === "REVIEW_HOLD") {
        this.db.exec("COMMIT");
        return { action: "HELD_FOR_REVIEW" };
      }

      const attemptId = `att_${crypto.randomBytes(4).toString("hex")}`;
      const vaultToken = subRow.vault_token
        ? String(subRow.vault_token)
        : `tok_legacy_${subscriptionId}`;
      const originalNetworkTxId = subRow.original_network_tx_id
        ? String(subRow.original_network_tx_id)
        : null;

      if (existingRow) {
        // Prior attempt was definitively FAILED -> re-pin cleanly on current activeRoute
        this.db
          .prepare(
            `UPDATE vault_renewal_charges
             SET attempt_id = ?, process_instance_id = ?, pinned_processor_id = ?,
                 processor_id = ?, charge_id = NULL, status = 'PENDING',
                 vault_token = ?, original_network_tx_id = ?, updated_at = ?
             WHERE idempotency_key = ? AND status = 'FAILED'`
          )
          .run(
            attemptId,
            this.processInstanceId,
            activeRoute,
            activeRoute,
            vaultToken,
            originalNetworkTxId,
            now,
            idempotencyKey
          );
      } else {
        this.db
          .prepare(
            `INSERT INTO vault_renewal_charges (
              idempotency_key, subscription_id, renewal_due_date, attempt_id,
              process_instance_id, pinned_processor_id, processor_id, charge_id,
              amount_minor, currency, status, vault_token, original_network_tx_id,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 'PENDING', ?, ?, ?, ?)`
          )
          .run(
            idempotencyKey,
            subscriptionId,
            renewalDueDate,
            attemptId,
            this.processInstanceId,
            activeRoute,
            activeRoute,
            Number(subRow.amount_minor),
            String(subRow.currency),
            vaultToken,
            originalNetworkTxId,
            now,
            now
          );
      }

      this.db
        .prepare(
          `UPDATE vault_subscriptions
           SET last_charge_processor = ?, last_charge_status = 'PENDING'
           WHERE subscription_id = ? AND (last_charge_status IS NULL OR last_charge_status != 'CHARGED')`
        )
        .run(activeRoute, subscriptionId);

      const createdRow = this.db
        .prepare("SELECT * FROM vault_renewal_charges WHERE idempotency_key = ?")
        .get(idempotencyKey) as Record<string, unknown>;
      this.db.exec("COMMIT");

      return {
        action: "RESERVED",
        reservation: this.mapRenewalReservationRow(createdRow),
        subscription: this.getVaultSubscription(subscriptionId)!
      };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * Re-claims an orphaned PENDING reservation left behind by a previous process boot
   * (only after confirming via processor reconciliation that the pinned processor returned 404).
   * Keeps `idempotency_key` and `pinned_processor_id` strictly pinned!
   */
  public reclaimOrphanedPendingRenewal(
    idempotencyKey: string,
    expectedOldProcessId: string
  ): VaultRenewalReservation | null {
    const now = new Date().toISOString();
    const newAttemptId = `att_${crypto.randomBytes(4).toString("hex")}`;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const res = this.db
        .prepare(
          `UPDATE vault_renewal_charges
           SET attempt_id = ?, process_instance_id = ?, updated_at = ?
           WHERE idempotency_key = ?
             AND status = 'PENDING'
             AND process_instance_id = ?`
        )
        .run(newAttemptId, this.processInstanceId, now, idempotencyKey, expectedOldProcessId);
      if (Number(res.changes) === 0) {
        this.db.exec("COMMIT");
        return null;
      }
      const row = this.db
        .prepare("SELECT * FROM vault_renewal_charges WHERE idempotency_key = ?")
        .get(idempotencyKey) as Record<string, unknown>;
      this.db.exec("COMMIT");
      return this.mapRenewalReservationRow(row);
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * Releases an orphaned PENDING reservation from a previous process boot ONLY after confirming
   * via processor lookup (404) that the pinned processor never received the charge.
   */
  public releaseOrphanedUnsubmittedRenewal(
    idempotencyKey: string,
    expectedOldProcessId: string
  ): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare(
          `SELECT subscription_id FROM vault_renewal_charges
           WHERE idempotency_key = ? AND status = 'PENDING' AND process_instance_id = ?`
        )
        .get(idempotencyKey, expectedOldProcessId) as { subscription_id: string } | undefined;
      if (!row) {
        this.db.exec("COMMIT");
        return false;
      }
      this.db
        .prepare(
          `DELETE FROM vault_renewal_charges
           WHERE idempotency_key = ? AND status = 'PENDING' AND process_instance_id = ?`
        )
        .run(idempotencyKey, expectedOldProcessId);
      this.db
        .prepare(
          `UPDATE vault_subscriptions
           SET last_charge_processor = NULL, last_charge_status = NULL
           WHERE subscription_id = ? AND last_charge_status = 'PENDING'`
        )
        .run(row.subscription_id);
      this.db.exec("COMMIT");
      return true;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  public finalizeRenewalReservation(input: {
    idempotencyKey: string;
    subscriptionId: string;
    processorId: ProcessorId;
    chargeId: string;
    amountMinor: number;
    currency: string;
    status: "CHARGED" | "FAILED";
  }): { finalizedNow: boolean; alreadyCharged: boolean; processorId: ProcessorId } {
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existingRow = this.db
        .prepare("SELECT * FROM vault_renewal_charges WHERE idempotency_key = ?")
        .get(input.idempotencyKey) as Record<string, unknown> | undefined;

      if (existingRow) {
        const existing = this.mapRenewalReservationRow(existingRow);
        if (existing.status === "CHARGED") {
          // Never overwrite an already-finalized CHARGED record or switch its recorded processor!
          this.db.exec("COMMIT");
          return {
            finalizedNow: false,
            alreadyCharged: true,
            processorId: existing.pinnedProcessorId
          };
        }
        if (existing.pinnedProcessorId !== input.processorId) {
          throw new Error(
            `Pinned processor mismatch for ${input.idempotencyKey}: pinned=${existing.pinnedProcessorId}, incoming=${input.processorId}`
          );
        }
        this.db
          .prepare(
            `UPDATE vault_renewal_charges
             SET charge_id = ?, processor_id = ?, status = ?, updated_at = ?
             WHERE idempotency_key = ? AND status = 'PENDING'`
          )
          .run(input.chargeId, input.processorId, input.status, now, input.idempotencyKey);
      } else {
        this.db
          .prepare(
            `INSERT INTO vault_renewal_charges (
              idempotency_key, subscription_id, renewal_due_date, attempt_id,
              process_instance_id, pinned_processor_id, processor_id, charge_id,
              amount_minor, currency, status, vault_token, original_network_tx_id,
              created_at, updated_at
            ) VALUES (?, ?, '', '', ?, ?, ?, ?, ?, ?, ?, '', NULL, ?, ?)`
          )
          .run(
            input.idempotencyKey,
            input.subscriptionId,
            this.processInstanceId,
            input.processorId,
            input.processorId,
            input.chargeId,
            input.amountMinor,
            input.currency,
            input.status,
            now,
            now
          );
      }

      this.db
        .prepare(
          `UPDATE vault_subscriptions
           SET last_charge_id = ?, last_charge_processor = ?, last_charge_status = ?
           WHERE subscription_id = ? AND (last_charge_status IS NULL OR last_charge_status != 'CHARGED')`
        )
        .run(input.chargeId, input.processorId, input.status, input.subscriptionId);

      this.db.exec("COMMIT");
      return { finalizedNow: true, alreadyCharged: false, processorId: input.processorId };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  // ===========================================================================
  // Demo 3: Agentic Checkout Handoff Methods
  // ===========================================================================

  public findAgenticCheckoutByIntent(intentId: string): AgenticCheckoutRecord | null {
    const row = this.db
      .prepare("SELECT checkout_id FROM agentic_checkouts WHERE intent_id = ?")
      .get(intentId) as { checkout_id: string } | undefined;
    if (!row) return null;
    return this.getAgenticCheckout(row.checkout_id);
  }

  public getAgenticCheckout(checkoutId: string): AgenticCheckoutRecord | null {
    const row = this.db
      .prepare("SELECT * FROM agentic_checkouts WHERE checkout_id = ?")
      .get(checkoutId) as Record<string, unknown> | undefined;
    if (!row) return null;

    const challengeRows = this.db
      .prepare("SELECT * FROM agentic_challenges WHERE checkout_id = ? ORDER BY rowid ASC")
      .all(checkoutId) as Array<Record<string, unknown>>;
    const challenges: AgenticChallengeRecord[] = challengeRows.map((c) => ({
      challengeId: String(c.challenge_id),
      checkoutId: String(c.checkout_id),
      cartRevision: Number(c.cart_revision),
      amountMinor: Number(c.amount_minor),
      currency: String(c.currency),
      status: c.status as AgenticChallengeRecord["status"],
      expiresAt: String(c.expires_at),
      createdAt: String(c.created_at)
    }));

    const eventRows = this.db
      .prepare("SELECT * FROM agentic_events WHERE checkout_id = ? ORDER BY seq ASC")
      .all(checkoutId) as Array<Record<string, unknown>>;
    const events: AgenticEventRecord[] = eventRows.map((e) => ({
      seq: Number(e.seq),
      checkoutId: String(e.checkout_id),
      eventType: String(e.event_type),
      actor: e.actor as AgenticEventRecord["actor"],
      detail: String(e.detail),
      createdAt: String(e.created_at)
    }));

    const orderRow = this.db
      .prepare("SELECT * FROM agentic_orders WHERE checkout_id = ?")
      .get(checkoutId) as Record<string, unknown> | undefined;
    const order: AgenticOrderRecord | null = orderRow
      ? {
          orderId: String(orderRow.order_id),
          checkoutId: String(orderRow.checkout_id),
          cartRevision: Number(orderRow.cart_revision),
          amountMinor: Number(orderRow.amount_minor),
          currency: String(orderRow.currency),
          chargeId: String(orderRow.charge_id),
          processorId: orderRow.processor_id as ProcessorId,
          createdAt: String(orderRow.created_at)
        }
      : null;

    return {
      checkoutId: String(row.checkout_id),
      intentId: String(row.intent_id),
      originAdapter: row.origin_adapter as AgentAdapterKind,
      agentId: String(row.agent_id),
      shopperAlias: String(row.shopper_alias),
      merchantId: String(row.merchant_id),
      status: row.status as AgenticCheckoutStatus,
      cartRevision: Number(row.cart_revision),
      items: JSON.parse(String(row.items_json)) as CartLineItem[],
      amountMinor: Number(row.amount_minor),
      currency: String(row.currency),
      activeChallengeId: row.active_challenge_id ? String(row.active_challenge_id) : null,
      inFlightChallengeId: row.in_flight_challenge_id ? String(row.in_flight_challenge_id) : null,
      inFlightCartRevision:
        row.in_flight_cart_revision !== null && row.in_flight_cart_revision !== undefined
          ? Number(row.in_flight_cart_revision)
          : null,
      inFlightAmountMinor:
        row.in_flight_amount_minor !== null && row.in_flight_amount_minor !== undefined
          ? Number(row.in_flight_amount_minor)
          : null,
      expiresAt: String(row.expires_at),
      lastErrorReason: row.last_error_reason ? String(row.last_error_reason) : null,
      order,
      challenges,
      events,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at)
    };
  }

  public listAgenticCheckouts(): AgenticCheckoutRecord[] {
    const rows = this.db
      .prepare("SELECT checkout_id FROM agentic_checkouts ORDER BY rowid DESC")
      .all() as Array<{ checkout_id: string }>;
    return rows
      .map((r) => this.getAgenticCheckout(r.checkout_id))
      .filter((x): x is AgenticCheckoutRecord => x !== null);
  }

  public countAgenticOrders(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS cnt FROM agentic_orders").get() as {
      cnt: number;
    };
    return Number(row.cnt);
  }

  public appendAgenticEvent(
    checkoutId: string,
    eventType: string,
    actor: AgenticEventRecord["actor"],
    detail: string
  ): void {
    this.db
      .prepare(
        `INSERT INTO agentic_events (checkout_id, event_type, actor, detail, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(checkoutId, eventType, actor, detail, new Date().toISOString());
  }

  public createAgenticCheckout(input: {
    checkoutId: string;
    intentId: string;
    originAdapter: AgentAdapterKind;
    agentId: string;
    shopperAlias: string;
    items: CartLineItem[];
    amountMinor: number;
    currency: string;
    challenge: {
      challengeId: string;
      expiresAt: string;
    };
  }): AgenticCheckoutRecord {
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `INSERT INTO agentic_checkouts (
            checkout_id, intent_id, origin_adapter, agent_id, shopper_alias,
            merchant_id, status, cart_revision, items_json, amount_minor, currency,
            active_challenge_id, expires_at, last_error_reason, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.checkoutId,
          input.intentId,
          input.originAdapter,
          input.agentId,
          input.shopperAlias,
          MERCHANT_ID,
          "AWAITING_SHOPPER_ACTION",
          1,
          JSON.stringify(input.items),
          input.amountMinor,
          input.currency,
          input.challenge.challengeId,
          input.challenge.expiresAt,
          null,
          now,
          now
        );

      this.db
        .prepare(
          `INSERT INTO agentic_challenges (
            challenge_id, checkout_id, cart_revision, amount_minor, currency,
            status, expires_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.challenge.challengeId,
          input.checkoutId,
          1,
          input.amountMinor,
          input.currency,
          "OPEN",
          input.challenge.expiresAt,
          now
        );

      const adapterActor =
        input.originAdapter === "mock_alpha_v1" ? "ADAPTER_ALPHA" : "ADAPTER_BETA";
      this.appendAgenticEvent(
        input.checkoutId,
        "CHECKOUT_STARTED",
        adapterActor,
        `Normalized ${input.originAdapter} request (${input.intentId}) into checkout ${input.checkoutId} (rev 1, €${(input.amountMinor / 100).toFixed(2)}).`
      );
      this.appendAgenticEvent(
        input.checkoutId,
        "SHOPPER_ACTION_REQUIRED",
        "PSP_B",
        `Processor returned SHOPPER_ACTION_REQUIRED; issued bound challenge ${input.challenge.challengeId} for cart rev 1.`
      );

      this.db.exec("COMMIT");
      return this.getAgenticCheckout(input.checkoutId)!;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  public updateAgenticCart(
    checkoutId: string,
    newItems?: CartLineItem[]
  ):
    | { ok: true; checkout: AgenticCheckoutRecord }
    | { ok: false; httpStatus: number; errorCode: string; error: string } {
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.getAgenticCheckout(checkoutId);
      if (!existing) {
        this.db.exec("COMMIT");
        return {
          ok: false,
          httpStatus: 404,
          errorCode: "NOT_FOUND",
          error: `Checkout not found: ${checkoutId}`
        };
      }
      if (existing.status === "COMPLETED") {
        this.db.exec("COMMIT");
        return {
          ok: false,
          httpStatus: 409,
          errorCode: "CHECKOUT_ALREADY_COMPLETED",
          error: "Cannot modify cart of a completed checkout."
        };
      }
      if (existing.status === "PAYMENT_IN_FLIGHT" || existing.inFlightChallengeId !== null) {
        const reason = `Cart edit rejected while payment attempt for cart rev ${existing.inFlightCartRevision ?? existing.cartRevision} (€${((existing.inFlightAmountMinor ?? existing.amountMinor) / 100).toFixed(2)}) is in flight on challenge ${existing.inFlightChallengeId ?? existing.activeChallengeId}. Wait for the active attempt to resolve.`;
        this.appendAgenticEvent(
          checkoutId,
          "CART_UPDATE_BLOCKED_PAYMENT_IN_FLIGHT",
          "MERCHANT",
          reason
        );
        this.db.exec("COMMIT");
        return {
          ok: false,
          httpStatus: 409,
          errorCode: "PAYMENT_ATTEMPT_IN_FLIGHT",
          error: reason
        };
      }
      if (existing.status === "EXPIRED") {
        this.db.exec("COMMIT");
        return {
          ok: false,
          httpStatus: 409,
          errorCode: "CHECKOUT_EXPIRED",
          error: "Cannot modify cart of an expired checkout."
        };
      }

      const resolvedItems: CartLineItem[] =
        Array.isArray(newItems) && newItems.length > 0
          ? newItems
          : [
              ...existing.items,
              {
                sku: "nca_extra_seats_2",
                name: "2 Additional Producer Seats",
                quantity: 2,
                unitPriceMinor: 4000
              }
            ];
      const nextAmountMinor = resolvedItems.reduce(
        (sum, it) => sum + it.quantity * it.unitPriceMinor,
        0
      );
      const nextRev = existing.cartRevision + 1;

      this.db
        .prepare(
          `UPDATE agentic_checkouts
           SET cart_revision = ?, items_json = ?, amount_minor = ?,
               status = 'CART_UPDATED_RECONFIRM_REQUIRED',
               last_error_reason = ?, updated_at = ?
           WHERE checkout_id = ?`
        )
        .run(
          nextRev,
          JSON.stringify(resolvedItems),
          nextAmountMinor,
          `Cart updated from €${(existing.amountMinor / 100).toFixed(2)} (rev ${existing.cartRevision}) to €${(nextAmountMinor / 100).toFixed(2)} (rev ${nextRev}) while challenge ${existing.activeChallengeId ?? ""} was open. Fresh confirmation & authentication required.`,
          now,
          checkoutId
        );

      this.appendAgenticEvent(
        checkoutId,
        "CART_MODIFIED_MID_CHALLENGE",
        "SHOPPER",
        `Updated cart to rev ${nextRev} (€${(existing.amountMinor / 100).toFixed(2)} → €${(nextAmountMinor / 100).toFixed(2)}). Previous challenge ${existing.activeChallengeId ?? ""} is now stale.`
      );

      this.db.exec("COMMIT");
      return { ok: true, checkout: this.getAgenticCheckout(checkoutId)! };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  public recordFreshAgenticChallenge(
    checkoutId: string,
    challengeId: string,
    cartRevision: number,
    amountMinor: number,
    currency: string,
    expiresAt: string
  ):
    | { ok: true; checkout: AgenticCheckoutRecord }
    | { ok: false; httpStatus: number; errorCode: string; error: string } {
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.getAgenticCheckout(checkoutId);
      if (!existing) {
        this.db.exec("COMMIT");
        return { ok: false, httpStatus: 404, errorCode: "NOT_FOUND", error: "Checkout not found." };
      }
      if (existing.status === "COMPLETED") {
        this.db.exec("COMMIT");
        return {
          ok: false,
          httpStatus: 409,
          errorCode: "CHECKOUT_ALREADY_COMPLETED",
          error: "Checkout already completed."
        };
      }
      if (existing.status === "PAYMENT_IN_FLIGHT" || existing.inFlightChallengeId !== null) {
        this.db.exec("COMMIT");
        return {
          ok: false,
          httpStatus: 409,
          errorCode: "PAYMENT_ATTEMPT_IN_FLIGHT",
          error: "Cannot issue a new challenge while a payment attempt is in flight."
        };
      }
      if (existing.cartRevision !== cartRevision || existing.amountMinor !== amountMinor) {
        this.db.exec("COMMIT");
        return {
          ok: false,
          httpStatus: 409,
          errorCode: "CART_CHANGED_DURING_CONFIRMATION",
          error: "Cart changed while issuing fresh challenge; re-confirm the latest cart."
        };
      }

      this.db
        .prepare(
          `UPDATE agentic_challenges
           SET status = 'SUPERSEDED'
           WHERE checkout_id = ? AND status = 'OPEN'`
        )
        .run(checkoutId);

      this.db
        .prepare(
          `INSERT INTO agentic_challenges (
            challenge_id, checkout_id, cart_revision, amount_minor, currency,
            status, expires_at, created_at
          ) VALUES (?, ?, ?, ?, ?, 'OPEN', ?, ?)`
        )
        .run(challengeId, checkoutId, cartRevision, amountMinor, currency, expiresAt, now);

      this.db
        .prepare(
          `UPDATE agentic_checkouts
           SET active_challenge_id = ?, expires_at = ?,
               status = 'AWAITING_SHOPPER_ACTION',
               last_error_reason = NULL, updated_at = ?
           WHERE checkout_id = ?`
        )
        .run(challengeId, expiresAt, now, checkoutId);

      this.appendAgenticEvent(
        checkoutId,
        "FRESH_CHALLENGE_ISSUED",
        "SHOPPER",
        `Shopper confirmed updated cart rev ${cartRevision} (€${(amountMinor / 100).toFixed(2)}); issued fresh challenge ${challengeId}.`
      );

      this.db.exec("COMMIT");
      return { ok: true, checkout: this.getAgenticCheckout(checkoutId)! };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * Atomically validates an auth callback against the FRESH persisted checkout, active challenge,
   * and current cart revision inside BEGIN IMMEDIATE, and if valid claims PAYMENT_IN_FLIGHT
   * BEFORE contacting PSP B so concurrent cart edits or duplicate callbacks cannot corrupt state.
   */
  public claimAgenticPaymentAttempt(input: {
    checkoutId: string;
    challengeId: string;
    callbackPayload: {
      challengeId: string;
      merchantId: string;
      checkoutId: string;
      cartRevision: number;
      amountMinor: number;
      currency: string;
      expiresAt: string;
      authProof: string;
    };
  }):
    | { decision: "NOT_FOUND"; httpStatus: 404; error: string }
    | { decision: "CHALLENGE_NOT_FOUND"; httpStatus: 404; error: string }
    | { decision: "DUPLICATE_CALLBACK_IGNORED"; httpStatus: 200 }
    | { decision: "IGNORED_OUT_OF_ORDER_CALLBACK"; httpStatus: 200 }
    | {
        decision: "ALREADY_IN_FLIGHT_SAME";
        httpStatus: 200;
        idempotencyKey: string;
        claimedRevision: number;
        claimedAmountMinor: number;
        claimedCurrency: string;
      }
    | { decision: "ALREADY_IN_FLIGHT_OTHER"; httpStatus: 409; error: string }
    | { decision: "INVALID_PROOF"; httpStatus: 400; error: string }
    | { decision: "EXPIRED"; httpStatus: 410; error: string }
    | { decision: "CART_MISMATCH"; httpStatus: 409; error: string }
    | {
        decision: "CLAIMED";
        httpStatus: 200;
        claimedRevision: number;
        claimedAmountMinor: number;
        claimedCurrency: string;
        idempotencyKey: string;
      } {
    const now = new Date().toISOString();
    const { checkoutId, challengeId, callbackPayload } = input;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const checkout = this.getAgenticCheckout(checkoutId);
      if (!checkout) {
        this.db.exec("COMMIT");
        return { decision: "NOT_FOUND", httpStatus: 404, error: "Checkout not found." };
      }

      const localChallenge = checkout.challenges.find((c) => c.challengeId === challengeId);
      if (!localChallenge) {
        this.db.exec("COMMIT");
        return {
          decision: "CHALLENGE_NOT_FOUND",
          httpStatus: 404,
          error: `Challenge ${challengeId} not found on checkout.`
        };
      }

      // 1. Terminal COMPLETED: duplicate vs out-of-order late callback
      if (checkout.status === "COMPLETED" && checkout.order) {
        const isSameCompletedChallenge =
          localChallenge.cartRevision === checkout.order.cartRevision &&
          localChallenge.status === "COMPLETED";
        if (isSameCompletedChallenge) {
          this.appendAgenticEvent(
            checkoutId,
            "DUPLICATE_CALLBACK_IGNORED",
            "AUTH_SIM",
            `Duplicate callback for ${challengeId} ignored idempotently; existing order ${checkout.order.orderId} and charge ${checkout.order.chargeId} preserved.`
          );
          this.db.exec("COMMIT");
          return { decision: "DUPLICATE_CALLBACK_IGNORED", httpStatus: 200 };
        }
        this.appendAgenticEvent(
          checkoutId,
          "IGNORED_OUT_OF_ORDER_CALLBACK",
          "AUTH_SIM",
          `Out-of-order late callback for stale challenge ${challengeId} (rev ${localChallenge.cartRevision}) ignored because checkout is already COMPLETED at rev ${checkout.order.cartRevision}.`
        );
        this.db.exec("COMMIT");
        return { decision: "IGNORED_OUT_OF_ORDER_CALLBACK", httpStatus: 200 };
      }

      // 2. Active PAYMENT_IN_FLIGHT lock check
      if (checkout.status === "PAYMENT_IN_FLIGHT" && checkout.inFlightChallengeId) {
        const row = this.db
          .prepare("SELECT in_flight_idempotency_key FROM agentic_checkouts WHERE checkout_id = ?")
          .get(checkoutId) as { in_flight_idempotency_key: string | null } | undefined;
        if (
          checkout.inFlightChallengeId === challengeId &&
          checkout.inFlightCartRevision === callbackPayload.cartRevision
        ) {
          this.db.exec("COMMIT");
          return {
            decision: "ALREADY_IN_FLIGHT_SAME",
            httpStatus: 200,
            idempotencyKey:
              row?.in_flight_idempotency_key ||
              `agentic:auth:${checkoutId}:rev${checkout.inFlightCartRevision}`,
            claimedRevision: checkout.inFlightCartRevision!,
            claimedAmountMinor: checkout.inFlightAmountMinor!,
            claimedCurrency: checkout.currency
          };
        }
        const reason = `Ignored callback for challenge ${challengeId} (rev ${callbackPayload.cartRevision}) while payment attempt for rev ${checkout.inFlightCartRevision} (${checkout.inFlightChallengeId}) is already in flight.`;
        this.appendAgenticEvent(checkoutId, "IGNORED_OUT_OF_ORDER_CALLBACK", "MERCHANT", reason);
        this.db.exec("COMMIT");
        return { decision: "ALREADY_IN_FLIGHT_OTHER", httpStatus: 409, error: reason };
      }

      // 3. Verify cryptographic HMAC binding on callback proof
      if (
        !verifyLocalAuthProof(
          {
            challengeId: callbackPayload.challengeId,
            merchantId: callbackPayload.merchantId,
            checkoutId: callbackPayload.checkoutId,
            cartRevision: callbackPayload.cartRevision,
            amountMinor: callbackPayload.amountMinor,
            currency: callbackPayload.currency,
            expiresAt: callbackPayload.expiresAt
          },
          callbackPayload.authProof
        )
      ) {
        this.db.exec("COMMIT");
        return {
          decision: "INVALID_PROOF",
          httpStatus: 400,
          error: "Invalid authentication proof signature."
        };
      }

      // 4. Expiry check against fresh persisted challenge & callback expiry
      const effectiveExpiryMs = Math.min(
        Date.parse(localChallenge.expiresAt),
        Date.parse(callbackPayload.expiresAt)
      );
      if (checkout.status === "EXPIRED" || Date.now() > effectiveExpiryMs) {
        const reason = `Handoff challenge ${challengeId} expired at ${localChallenge.expiresAt}. Payment blocked; zero charges recorded.`;
        this.db
          .prepare(
            `UPDATE agentic_challenges SET status = 'EXPIRED'
             WHERE checkout_id = ? AND status = 'OPEN'`
          )
          .run(checkoutId);
        this.db
          .prepare(
            `UPDATE agentic_checkouts
             SET status = 'EXPIRED', last_error_reason = ?, updated_at = ?
             WHERE checkout_id = ? AND status != 'COMPLETED'`
          )
          .run(reason, now, checkoutId);
        this.appendAgenticEvent(checkoutId, "HANDOFF_EXPIRED", "MERCHANT", reason);
        this.db.exec("COMMIT");
        return { decision: "EXPIRED", httpStatus: 410, error: reason };
      }

      // 5. Strict validation against FRESH persisted active challenge & current cart!
      const matchesActiveAndCart =
        checkout.status === "AWAITING_SHOPPER_ACTION" &&
        checkout.activeChallengeId === challengeId &&
        localChallenge.status === "OPEN" &&
        localChallenge.cartRevision === checkout.cartRevision &&
        localChallenge.amountMinor === checkout.amountMinor &&
        localChallenge.currency === checkout.currency &&
        callbackPayload.challengeId === challengeId &&
        callbackPayload.merchantId === checkout.merchantId &&
        callbackPayload.checkoutId === checkout.checkoutId &&
        callbackPayload.cartRevision === checkout.cartRevision &&
        callbackPayload.amountMinor === checkout.amountMinor &&
        callbackPayload.currency === checkout.currency;

      if (!matchesActiveAndCart) {
        const reason = `Original challenge ${challengeId} was bound to cart rev ${callbackPayload.cartRevision} (€${(callbackPayload.amountMinor / 100).toFixed(2)}), but current cart is rev ${checkout.cartRevision} (€${(checkout.amountMinor / 100).toFixed(2)}). Order kept uncharged; fresh shopper confirmation and authentication required.`;
        this.db
          .prepare(
            `UPDATE agentic_challenges
             SET status = 'REJECTED_MISMATCH'
             WHERE challenge_id = ? AND status NOT IN ('COMPLETED', 'SUPERSEDED')`
          )
          .run(challengeId);

        // Preserve AWAITING_SHOPPER_ACTION only if a newer OPEN challenge already matches current cart
        const activeChallengeObj = checkout.challenges.find(
          (c) => c.challengeId === checkout.activeChallengeId
        );
        const hasFreshMatchingActive =
          checkout.status === "AWAITING_SHOPPER_ACTION" &&
          activeChallengeObj !== undefined &&
          activeChallengeObj.challengeId !== challengeId &&
          activeChallengeObj.status === "OPEN" &&
          activeChallengeObj.cartRevision === checkout.cartRevision &&
          activeChallengeObj.amountMinor === checkout.amountMinor;

        if (!hasFreshMatchingActive) {
          this.db
            .prepare(
              `UPDATE agentic_checkouts
               SET status = 'AWAITING_FRESH_CONFIRMATION',
                   last_error_reason = ?, updated_at = ?
               WHERE checkout_id = ?`
            )
            .run(reason, now, checkoutId);
        }

        this.appendAgenticEvent(checkoutId, "CALLBACK_REJECTED_CART_MISMATCH", "MERCHANT", reason);
        this.db.exec("COMMIT");
        return { decision: "CART_MISMATCH", httpStatus: 409, error: reason };
      }

      // 6. Atomically claim PAYMENT_IN_FLIGHT & lock cart revision BEFORE contacting PSP B!
      const idempotencyKey = `agentic:auth:${checkoutId}:rev${checkout.cartRevision}`;
      const claimRes = this.db
        .prepare(
          `UPDATE agentic_checkouts
           SET status = 'PAYMENT_IN_FLIGHT',
               in_flight_challenge_id = ?,
               in_flight_cart_revision = ?,
               in_flight_amount_minor = ?,
               in_flight_idempotency_key = ?,
               last_error_reason = NULL,
               updated_at = ?
           WHERE checkout_id = ?
             AND status = 'AWAITING_SHOPPER_ACTION'
             AND active_challenge_id = ?
             AND cart_revision = ?
             AND amount_minor = ?`
        )
        .run(
          challengeId,
          checkout.cartRevision,
          checkout.amountMinor,
          idempotencyKey,
          now,
          checkoutId,
          challengeId,
          checkout.cartRevision,
          checkout.amountMinor
        );

      if (Number(claimRes.changes) !== 1) {
        this.db.exec("ROLLBACK");
        throw new Error(`Failed to atomically claim payment attempt for ${checkoutId}`);
      }

      this.db
        .prepare("UPDATE agentic_challenges SET status = 'PAYMENT_IN_FLIGHT' WHERE challenge_id = ?")
        .run(challengeId);

      this.appendAgenticEvent(
        checkoutId,
        "PAYMENT_ATTEMPT_CLAIMED",
        "MERCHANT",
        `Atomically claimed payment for cart rev ${checkout.cartRevision} (€${(checkout.amountMinor / 100).toFixed(2)}) on challenge ${challengeId}; cart edits locked until PSP B resolves.`
      );

      this.db.exec("COMMIT");
      return {
        decision: "CLAIMED",
        httpStatus: 200,
        claimedRevision: checkout.cartRevision,
        claimedAmountMinor: checkout.amountMinor,
        claimedCurrency: checkout.currency,
        idempotencyKey
      };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  public releaseFailedAgenticPaymentAttempt(
    checkoutId: string,
    challengeId: string,
    reason: string
  ): AgenticCheckoutRecord {
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `UPDATE agentic_challenges SET status = 'OPEN'
           WHERE challenge_id = ? AND status = 'PAYMENT_IN_FLIGHT'`
        )
        .run(challengeId);
      this.db
        .prepare(
          `UPDATE agentic_checkouts
           SET status = 'AWAITING_SHOPPER_ACTION',
               in_flight_challenge_id = NULL,
               in_flight_cart_revision = NULL,
               in_flight_amount_minor = NULL,
               in_flight_idempotency_key = NULL,
               last_error_reason = ?,
               updated_at = ?
           WHERE checkout_id = ? AND status = 'PAYMENT_IN_FLIGHT' AND in_flight_challenge_id = ?`
        )
        .run(reason, now, checkoutId, challengeId);
      this.appendAgenticEvent(checkoutId, "PROCESSOR_AUTH_FAILED", "PSP_B", reason);
      this.db.exec("COMMIT");
      return this.getAgenticCheckout(checkoutId)!;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  public expireChallengeTimestampForSimulation(
    checkoutId: string
  ):
    | { ok: true; checkout: AgenticCheckoutRecord }
    | { ok: false; httpStatus: number; errorCode: string; error: string } {
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.getAgenticCheckout(checkoutId);
      if (!existing) {
        this.db.exec("COMMIT");
        return { ok: false, httpStatus: 404, errorCode: "NOT_FOUND", error: "Checkout not found." };
      }
      if (existing.status === "PAYMENT_IN_FLIGHT") {
        this.db.exec("COMMIT");
        return {
          ok: false,
          httpStatus: 409,
          errorCode: "PAYMENT_ATTEMPT_IN_FLIGHT",
          error: "Cannot expire checkout while payment attempt is in flight."
        };
      }
      this.db
        .prepare(
          `UPDATE agentic_checkouts SET expires_at = ?, updated_at = ? WHERE checkout_id = ?`
        )
        .run(pastIso, new Date().toISOString(), checkoutId);
      this.db
        .prepare(
          `UPDATE agentic_challenges SET expires_at = ? WHERE checkout_id = ? AND status = 'OPEN'`
        )
        .run(pastIso, checkoutId);
      this.appendAgenticEvent(
        checkoutId,
        "SIMULATED_CLOCK_PAST_EXPIRY",
        "MERCHANT",
        `Moved challenge deadline to ${pastIso} (past expiry) to test expired handoff rejection.`
      );
      this.db.exec("COMMIT");
      return { ok: true, checkout: this.getAgenticCheckout(checkoutId)! };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  public completeAgenticCheckoutAtomic(input: {
    checkoutId: string;
    challengeId: string;
    cartRevision: number;
    amountMinor: number;
    currency: string;
    chargeId: string;
    processorId: ProcessorId;
  }): { checkout: AgenticCheckoutRecord; createdOrder: boolean } {
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existingOrder = this.db
        .prepare("SELECT order_id FROM agentic_orders WHERE checkout_id = ?")
        .get(input.checkoutId) as { order_id: string } | undefined;

      if (existingOrder) {
        this.appendAgenticEvent(
          input.checkoutId,
          "DUPLICATE_CALLBACK_IGNORED",
          "MERCHANT",
          `Idempotent replay: checkout already completed with order ${existingOrder.order_id}. Zero extra charges or orders.`
        );
        this.db.exec("COMMIT");
        return { checkout: this.getAgenticCheckout(input.checkoutId)!, createdOrder: false };
      }

      const checkout = this.getAgenticCheckout(input.checkoutId);
      if (
        !checkout ||
        checkout.status !== "PAYMENT_IN_FLIGHT" ||
        checkout.inFlightChallengeId !== input.challengeId ||
        checkout.inFlightCartRevision !== input.cartRevision ||
        checkout.cartRevision !== input.cartRevision ||
        checkout.amountMinor !== input.amountMinor
      ) {
        throw new Error(
          `Refusing to complete checkout ${input.checkoutId}: persisted cart/in-flight state does not match claimed rev ${input.cartRevision}.`
        );
      }

      const orderId = `ord_${crypto.randomBytes(4).toString("hex")}`;
      this.db
        .prepare(
          `INSERT INTO agentic_orders (
            order_id, checkout_id, cart_revision, amount_minor, currency,
            charge_id, processor_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          orderId,
          input.checkoutId,
          input.cartRevision,
          input.amountMinor,
          input.currency,
          input.chargeId,
          input.processorId,
          now
        );

      this.db
        .prepare("UPDATE agentic_challenges SET status = 'COMPLETED' WHERE challenge_id = ?")
        .run(input.challengeId);

      this.db
        .prepare(
          `UPDATE agentic_checkouts
           SET status = 'COMPLETED',
               in_flight_challenge_id = NULL,
               in_flight_cart_revision = NULL,
               in_flight_amount_minor = NULL,
               in_flight_idempotency_key = NULL,
               last_error_reason = NULL,
               updated_at = ?
           WHERE checkout_id = ?`
        )
        .run(now, input.checkoutId);

      this.appendAgenticEvent(
        input.checkoutId,
        "PAYMENT_AUTHORIZED_AND_ORDER_CREATED",
        "PSP_B",
        `Verified auth proof for rev ${input.cartRevision}; authorized ${input.chargeId} (€${(input.amountMinor / 100).toFixed(2)}) and persisted order ${orderId}.`
      );

      this.db.exec("COMMIT");
      return { checkout: this.getAgenticCheckout(input.checkoutId)!, createdOrder: true };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  public close(): void {
    this.db.close();
  }
}
