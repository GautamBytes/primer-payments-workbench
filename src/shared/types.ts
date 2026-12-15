// =============================================================================
// Shared Types — Primer Payments Workbench (Independent Local Prototype)
// Merchant: Nordic Cloud Audio (merch_nordic_audio · fictional subscription SaaS)
// =============================================================================

export type ProcessorId = "psp_a" | "psp_b";

export type IssuerCohortId =
  | "FR_BNP_VISA"
  | "UK_BARCLAYS_CREDIT"
  | "DE_SPARKASSE_DEBIT"
  | "NL_ING_DEBIT";

export const MERCHANT_ID = "merch_nordic_audio";
export const MERCHANT_NAME = "Nordic Cloud Audio";

// =============================================================================
// Demo 1: Workflow Release Review (Lead Demo)
// =============================================================================

export interface RoutingRule {
  ruleId: string;
  priority: number;
  label: string;
  currencies: string[];
  issuerCohorts: IssuerCohortId[];
  targetProcessor: ProcessorId;
}

export interface RolloutGuardrails {
  pilotPercent: number;
  controlPercent: number;
  protectedCohort: IssuerCohortId;
  minSamplePerProtectedCohort: number;
  protectedCohortMinAuthRate: number; // e.g. 0.85
  overallMinAuthRate: number; // e.g. 0.88
}

export interface WorkflowVersionRecord {
  versionId: string; // wf_v1 | wf_v2
  label: string;
  status: "ACTIVE_BASELINE" | "PROPOSED_DRAFT";
  proposer: "BASELINE" | "LOCAL_COMPANION_PROPOSER";
  draftRevision: number;
  rules: RoutingRule[];
  rolloutPolicy: RolloutGuardrails;
  patchHash: string;
  updatedAt: string;
}

export interface WorkflowDiffItem {
  kind: "ADDED" | "MODIFIED" | "REMOVED" | "UNCHANGED";
  ruleId: string;
  summary: string;
  before: string | null;
  after: string | null;
}

export interface CohortReplaySummary {
  cohort: IssuerCohortId;
  cohortLabel: string;
  isProtected: boolean;
  totalHistorical: number;
  changedRouteCount: number;
  currentRoute: ProcessorId;
  proposedRoute: ProcessorId;
  currentObservedApproved: number;
  currentObservedTotal: number;
  currentAuthRate: number;
  proposedObservedApproved: number;
  proposedObservedTotal: number;
  proposedAuthRate: number | null;
  evidenceStatus: "OBSERVED" | "INSUFFICIENT_EVIDENCE";
  evidenceNote: string;
}

export interface HistoricalReplayReport {
  totalTransactions: number;
  routingChangesCount: number;
  unchangedCount: number;
  currentOverallApproved: number;
  currentOverallRate: number;
  cohorts: CohortReplaySummary[];
}

export interface WorkflowApprovalRecord {
  approvalId: string;
  workflowVersionId: string;
  approvedDraftRevision: number;
  approvedPatchHash: string;
  approvedBy: string;
  approvedAt: string;
  isValidForCurrentDraft: boolean;
}

export type RolloutStatus = "NOT_STARTED" | "RUNNING" | "PAUSED_GUARDRAIL_BREACH" | "COMPLETED";

export interface RolloutCohortMetric {
  cohort: IssuerCohortId;
  cohortLabel: string;
  isProtected: boolean;
  pilotApproved: number;
  pilotTotal: number;
  pilotAuthRate: number;
  controlApproved: number;
  controlTotal: number;
  controlAuthRate: number;
  breached: boolean;
}

export interface RolloutBreachDetail {
  cohort: IssuerCohortId | "OVERALL";
  cohortLabel: string;
  numerator: number;
  denominator: number;
  observedRate: number;
  threshold: number;
  minSample: number;
  routingVersion: string;
  pausedAt: string;
}

export interface RolloutPaymentEvent {
  paymentId: string;
  cohort: IssuerCohortId;
  amountMinor: number;
  currency: string;
  assignmentGroup: "PILOT" | "PROBE" | "CONTROL" | "BASELINE_FALLBACK" | "INFLIGHT_ORIGINAL";
  routingVersion: string;
  processorId: ProcessorId;
  approved: boolean;
  processorChargeId: string | null;
  declineCode: string | null;
  inFlightPinned: boolean;
  createdAt: string;
}

export interface RolloutSnapshot {
  workflowVersionId: string;
  draftRevision: number;
  patchHash: string;
  cohortAssignmentSalt: string;
  affectedCohorts: IssuerCohortId[];
  rules: RoutingRule[];
  baselineRules: RoutingRule[];
  rolloutPolicy: RolloutGuardrails;
}

export interface WorkflowRolloutState {
  rolloutId: string;
  workflowVersionId: string;
  draftRevision: number;
  patchHash: string;
  approvalId: string | null;
  status: RolloutStatus;
  snapshot: RolloutSnapshot;
  pilotApproved: number;
  pilotTotal: number;
  controlApproved: number;
  controlTotal: number;
  breach: RolloutBreachDetail | null;
  cohorts: RolloutCohortMetric[];
  payments: RolloutPaymentEvent[];
  inFlightPayment: RolloutPaymentEvent | null;
  nextTrafficRouteVersion: string;
  nextTrafficProcessor: ProcessorId;
  updatedAt: string;
}

export interface WorkflowReviewPayload {
  merchantId: string;
  merchantName: string;
  baseline: WorkflowVersionRecord;
  draft: WorkflowVersionRecord;
  diff: WorkflowDiffItem[];
  replay: HistoricalReplayReport;
  latestApproval: WorkflowApprovalRecord | null;
  rollout: WorkflowRolloutState | null;
}

// =============================================================================
// Demo 2: Vault Cutover Readiness (Renewal Continuity)
// =============================================================================

export type VaultInstrumentStatus =
  | "READY_FOR_CUTOVER"
  | "CUT_OVER_TO_NEW"
  | "BLOCKED_MISSING_REF_KEEP_OLD"
  | "NOT_IMPORTED_KEEP_OLD"
  | "NEEDS_REVIEW_AMBIGUOUS"
  | "NEEDS_REVIEW_CONFLICT"
  | "NEEDS_REVIEW_NO_ROUTE";

export interface VaultSubscriptionRecord {
  subscriptionId: string;
  customerAlias: string;
  planName: string;
  amountMinor: number;
  currency: string;
  renewalWave: "TOMORROW_WAVE_1" | "TOMORROW_WAVE_2" | "NEXT_WEEK";
  renewalDueDate: string;
  scheme: "VISA" | "MASTERCARD";
  issuerCohort: IssuerCohortId;
  requiresNetworkTxRef: boolean;
  importedIntoVault: boolean;
  vaultToken: string | null; // opaque test token e.g. tok_primer_...
  legacyProcessor: ProcessorId;
  legacyTokenValid: boolean;
  destinationProcessor: ProcessorId;
  originalNetworkTransactionId: string | null;
  manifestVersion: number;
  status: VaultInstrumentStatus;
  activeRoute: ProcessorId | "REVIEW_HOLD";
  explanation: string;
  lastChargeId: string | null;
  lastChargeProcessor: ProcessorId | null;
  lastChargeStatus: "PENDING" | "CHARGED" | "FAILED" | null;
  pendingChargeProcessor: ProcessorId | null;
  pendingIdempotencyKey: string | null;
  duplicateChargeDetected: boolean;
  chargeCount: number;
}

export interface VaultManifestImportLog {
  importId: string;
  manifestName: string;
  manifestVersion: number;
  appliedCount: number;
  unchangedCount: number;
  skippedOlderCount: number;
  flaggedReviewCount: number;
  importedAt: string;
}

export const VAULT_AS_OF_DATE = "2026-12-10";

export interface VaultCutoverSummary {
  totalSubscriptions: number;
  importedCount: number;
  importedPct: number;
  readyToRenewNewCount: number;
  cutOverCount: number;
  blockedMissingRefCount: number;
  blockedDueTomorrowCount: number;
  needsReviewCount: number;
  notImportedCount: number;
  chargesOnOldProcessor: number;
  chargesOnNewProcessor: number;
  totalSuccessfulCharges: number;
  pendingRenewalCount: number;
  duplicateChargeCount: number;
  crossPspDuplicateCount: number;
  ledgerDiscrepancyCount: number;
}

export interface VaultCutoverPayload {
  summary: VaultCutoverSummary;
  subscriptions: VaultSubscriptionRecord[];
  importLogs: VaultManifestImportLog[];
  processorLedgers: {
    psp_a_count: number;
    psp_b_count: number;
    cross_psp_duplicates: number;
    duplicateSubscriptions: string[];
  };
}

// =============================================================================
// Demo 3: Agentic Checkout Handoff (Future Product Demo)
// =============================================================================

export type AgentAdapterKind = "mock_alpha_v1" | "mock_beta_v2";

export type AgenticCheckoutStatus =
  | "AWAITING_SHOPPER_ACTION"
  | "PAYMENT_IN_FLIGHT"
  | "CART_UPDATED_RECONFIRM_REQUIRED"
  | "AWAITING_FRESH_CONFIRMATION"
  | "COMPLETED"
  | "EXPIRED";

export interface CartLineItem {
  sku: string;
  name: string;
  quantity: number;
  unitPriceMinor: number;
}

export interface AgenticChallengeRecord {
  challengeId: string;
  checkoutId: string;
  cartRevision: number;
  amountMinor: number;
  currency: string;
  status: "OPEN" | "PAYMENT_IN_FLIGHT" | "COMPLETED" | "SUPERSEDED" | "EXPIRED" | "REJECTED_MISMATCH";
  expiresAt: string;
  createdAt: string;
}

export interface AgenticEventRecord {
  seq: number;
  checkoutId: string;
  eventType: string;
  actor: "ADAPTER_ALPHA" | "ADAPTER_BETA" | "MERCHANT" | "SHOPPER" | "AUTH_SIM" | "PSP_B";
  detail: string;
  createdAt: string;
}

export interface AgenticOrderRecord {
  orderId: string;
  checkoutId: string;
  cartRevision: number;
  amountMinor: number;
  currency: string;
  chargeId: string;
  processorId: ProcessorId;
  createdAt: string;
}

export interface AgenticCheckoutRecord {
  checkoutId: string;
  intentId: string;
  originAdapter: AgentAdapterKind;
  agentId: string;
  shopperAlias: string;
  merchantId: string;
  status: AgenticCheckoutStatus;
  cartRevision: number;
  items: CartLineItem[];
  amountMinor: number;
  currency: string;
  activeChallengeId: string | null;
  inFlightChallengeId: string | null;
  inFlightCartRevision: number | null;
  inFlightAmountMinor: number | null;
  expiresAt: string;
  lastErrorReason: string | null;
  order: AgenticOrderRecord | null;
  challenges: AgenticChallengeRecord[];
  events: AgenticEventRecord[];
  createdAt: string;
  updatedAt: string;
}

export interface AgenticWorkbenchPayload {
  checkouts: AgenticCheckoutRecord[];
  activeCheckout: AgenticCheckoutRecord | null;
  totalOrdersCount: number;
  pspBChargeCount: number;
  activeCheckoutChargeCount: number;
  adapterViews: {
    alpha: Record<string, unknown> | null;
    beta: Record<string, unknown> | null;
  };
}
