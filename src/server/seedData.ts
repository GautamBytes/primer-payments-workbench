import crypto from "node:crypto";
import { VAULT_AS_OF_DATE } from "../shared/types.js";
import type {
  IssuerCohortId,
  ProcessorId,
  RolloutGuardrails,
  RoutingRule,
  VaultInstrumentStatus,
  VaultSubscriptionRecord
} from "../shared/types.js";

export const COHORT_LABELS: Record<IssuerCohortId, string> = {
  FR_BNP_VISA: "FR · BNP Paribas Visa",
  UK_BARCLAYS_CREDIT: "UK · Barclays Credit",
  DE_SPARKASSE_DEBIT: "DE · Sparkasse Debit (Protected)",
  NL_ING_DEBIT: "NL · ING Debit"
};

export const BASELINE_RULES: RoutingRule[] = [
  {
    ruleId: "r_baseline_all",
    priority: 100,
    label: "All EU/UK subscription cards → Adyen EU (Legacy)",
    currencies: ["EUR", "GBP"],
    issuerCohorts: ["FR_BNP_VISA", "UK_BARCLAYS_CREDIT", "DE_SPARKASSE_DEBIT", "NL_ING_DEBIT"],
    targetProcessor: "psp_a"
  }
];

export const PROPOSED_V2_RULES: RoutingRule[] = [
  {
    ruleId: "r_eu_target_route",
    priority: 10,
    label: "FR Visa, UK Credit & DE Debit → Checkout EU (Target)",
    currencies: ["EUR", "GBP"],
    issuerCohorts: ["FR_BNP_VISA", "UK_BARCLAYS_CREDIT", "DE_SPARKASSE_DEBIT"],
    targetProcessor: "psp_b"
  },
  {
    ruleId: "r_nl_keep_baseline",
    priority: 20,
    label: "NL ING Debit → Adyen EU (Legacy)",
    currencies: ["EUR"],
    issuerCohorts: ["NL_ING_DEBIT"],
    targetProcessor: "psp_a"
  }
];

export const DEFAULT_ROLLOUT_POLICY: RolloutGuardrails = {
  pilotPercent: 25,
  controlPercent: 75,
  protectedCohort: "DE_SPARKASSE_DEBIT",
  minSamplePerProtectedCohort: 6,
  protectedCohortMinAuthRate: 0.85,
  overallMinAuthRate: 0.88
};

export function computeWorkflowPatchHash(
  rules: RoutingRule[],
  rolloutPolicy: RolloutGuardrails
): string {
  const canonical = JSON.stringify({ rules, rolloutPolicy });
  return crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

export function evaluateRoutingRules(
  rules: RoutingRule[],
  cohort: IssuerCohortId,
  currency: string
): ProcessorId {
  const sorted = [...rules].sort((a, b) => a.priority - b.priority);
  for (const r of sorted) {
    if (r.issuerCohorts.includes(cohort) && r.currencies.includes(currency)) {
      return r.targetProcessor;
    }
  }
  return "psp_a";
}

/**
 * Stable deterministic cohort assignment based on SHA-256 of paymentKey + rolloutSalt.
 * Guarantees the same payment always maps to the same control/pilot bucket.
 */
export function assignStableBucket(
  paymentKey: string,
  rolloutSalt: string,
  pilotPercent: number
): "PILOT" | "CONTROL" {
  const digest = crypto.createHash("sha256").update(`${rolloutSalt}:${paymentKey}`).digest();
  const bucket = digest.readUInt16BE(0) % 100;
  return bucket < pilotPercent ? "PILOT" : "CONTROL";
}

export interface HistoricalTransactionSeed {
  txId: string;
  cohort: IssuerCohortId;
  currency: string;
  amountMinor: number;
  processorId: ProcessorId;
  approved: boolean;
}

export function buildHistoricalTransactions(): HistoricalTransactionSeed[] {
  const rows: HistoricalTransactionSeed[] = [];
  let seq = 0;

  const pushGroup = (
    cohort: IssuerCohortId,
    currency: string,
    processorId: ProcessorId,
    total: number,
    approvedCount: number
  ) => {
    for (let i = 0; i < total; i += 1) {
      seq += 1;
      rows.push({
        txId: `hist_${String(seq).padStart(3, "0")}`,
        cohort,
        currency,
        amountMinor: currency === "GBP" ? 1900 : 2400,
        processorId,
        approved: i < approvedCount
      });
    }
  };

  // Current baseline (psp_a) historical set: 60 transactions (overall 52/60 = 86.7%)
  pushGroup("FR_BNP_VISA", "EUR", "psp_a", 20, 17); // 85.0%
  pushGroup("UK_BARCLAYS_CREDIT", "GBP", "psp_a", 15, 12); // 80.0%
  pushGroup("DE_SPARKASSE_DEBIT", "EUR", "psp_a", 15, 14); // 93.3%
  pushGroup("NL_ING_DEBIT", "EUR", "psp_a", 10, 9); // 90.0%

  // Historical observations on psp_b: FR_BNP_VISA and UK_BARCLAYS_CREDIT observed,
  // DE_SPARKASSE_DEBIT intentionally has ZERO historical observations on psp_b -> "Insufficient evidence"
  pushGroup("FR_BNP_VISA", "EUR", "psp_b", 20, 19); // 95.0%
  pushGroup("UK_BARCLAYS_CREDIT", "GBP", "psp_b", 15, 14); // 93.3%

  return rows;
}

export interface PilotPaymentInput {
  paymentKey: string;
  cohort: IssuerCohortId;
  currency: string;
  amountMinor: number;
  sequenceNumber: number;
  targetGroup: "PILOT" | "CONTROL";
}

/**
 * Generates deterministic payment keys that hash cleanly into the requested PILOT vs CONTROL
 * bucket under `assignStableBucket` for the given pilotPercent, ensuring stable cohort assignment
 * while deterministically delivering enough protected-cohort pilot samples to test the guardrail.
 */
export function buildStablePilotWaveInputs(
  rolloutSalt: string,
  pilotPercent: number
): PilotPaymentInput[] {
  const findKeyForBucket = (
    prefix: string,
    desired: "PILOT" | "CONTROL",
    startIdx: number
  ): { key: string; nextIdx: number } => {
    let idx = startIdx;
    while (idx < startIdx + 5000) {
      const candidate = `${prefix}_${idx}`;
      if (assignStableBucket(candidate, rolloutSalt, pilotPercent) === desired) {
        return { key: candidate, nextIdx: idx + 1 };
      }
      idx += 1;
    }
    return { key: `${prefix}_${startIdx}`, nextIdx: startIdx + 1 };
  };

  const results: PilotPaymentInput[] = [];
  let cursor = 1;

  const addBatch = (
    cohort: IssuerCohortId,
    currency: string,
    amountMinor: number,
    desired: "PILOT" | "CONTROL",
    count: number
  ) => {
    for (let i = 1; i <= count; i += 1) {
      const found = findKeyForBucket(`pay_${rolloutSalt}_${cohort.toLowerCase()}_${desired.toLowerCase()}`, desired, cursor);
      cursor = found.nextIdx;
      results.push({
        paymentKey: found.key,
        cohort,
        currency,
        amountMinor,
        sequenceNumber: i,
        targetGroup: desired
      });
    }
  };

  // Fixed control group baseline traffic (stays on wf_v1 -> psp_a)
  addBatch("FR_BNP_VISA", "EUR", 2400, "CONTROL", 6);
  addBatch("UK_BARCLAYS_CREDIT", "GBP", 1900, "CONTROL", 5);
  addBatch("DE_SPARKASSE_DEBIT", "EUR", 2400, "CONTROL", 6);

  // Pilot traffic (routes through wf_v2 -> psp_b):
  // FR_BNP_VISA: 10/10 (100%), UK_BARCLAYS_CREDIT: 8/8 (100%), DE_SPARKASSE_DEBIT: 4/6 (66.7% -> breaches 85%!)
  // Overall pilot: 22/24 = 91.7% (vs control 14/17 = 82.4%), yet protected cohort breaches!
  addBatch("FR_BNP_VISA", "EUR", 2400, "PILOT", 10);
  addBatch("UK_BARCLAYS_CREDIT", "GBP", 1900, "PILOT", 8);
  addBatch("DE_SPARKASSE_DEBIT", "EUR", 2400, "PILOT", 6);

  return results;
}

// =============================================================================
// Demo 2: Vault Cutover Manifest Fixtures (50 Subscriptions, 49/50 = 98% Imported)
// =============================================================================

export interface VaultManifestRow {
  subscriptionId: string;
  vaultToken: string | null;
  originalNetworkTransactionId: string | null;
  manifestVersion: number;
  ambiguousMapping?: boolean;
  conflictingVersion?: boolean;
}

export function classifyVaultSubscription(sub: {
  importedIntoVault: boolean;
  vaultToken: string | null;
  requiresNetworkTxRef: boolean;
  originalNetworkTransactionId: string | null;
  legacyTokenValid: boolean;
  ambiguousMapping?: boolean;
  conflictingVersion?: boolean;
  currentlyCutOver?: boolean;
}): {
  status: VaultInstrumentStatus;
  activeRoute: ProcessorId | "REVIEW_HOLD";
  explanation: string;
} {
  if (sub.ambiguousMapping) {
    return {
      status: "NEEDS_REVIEW_AMBIGUOUS",
      activeRoute: "REVIEW_HOLD",
      explanation:
        "Ambiguous credential mapping: two legacy tokens matched this subscription. Held for manual review."
    };
  }
  if (sub.conflictingVersion) {
    return {
      status: "NEEDS_REVIEW_CONFLICT",
      activeRoute: "REVIEW_HOLD",
      explanation:
        "Conflicting manifest versions disagreed on token expiry/network reference. Held for manual review."
    };
  }
  if (!sub.importedIntoVault || !sub.vaultToken) {
    if (!sub.legacyTokenValid) {
      return {
        status: "NEEDS_REVIEW_NO_ROUTE",
        activeRoute: "REVIEW_HOLD",
        explanation: "Not imported into Primer Vault and legacy processor token is invalid."
      };
    }
    return {
      status: "NOT_IMPORTED_KEEP_OLD",
      activeRoute: "psp_a",
      explanation: "Not yet exported from legacy vault; legacy Adyen EU route remains valid."
    };
  }

  // Imported into Primer Vault — now check destination processor recurring requirements!
  if (sub.requiresNetworkTxRef && !sub.originalNetworkTransactionId) {
    if (!sub.legacyTokenValid) {
      return {
        status: "NEEDS_REVIEW_NO_ROUTE",
        activeRoute: "REVIEW_HOLD",
        explanation:
          "Missing original network transaction reference for Checkout EU AND legacy Adyen token expired. No usable route."
      };
    }
    return {
      status: "BLOCKED_MISSING_REF_KEEP_OLD",
      activeRoute: "psp_a",
      explanation:
        "Imported into vault, but missing required originalNetworkTransactionId for MIT recurring on Checkout EU. Kept safely on valid Adyen EU route."
    };
  }

  if (sub.currentlyCutOver) {
    return {
      status: "CUT_OVER_TO_NEW",
      activeRoute: "psp_b",
      explanation:
        "Verified vault token and required network transaction reference present. Cut over to Checkout EU."
    };
  }

  return {
    status: "READY_FOR_CUTOVER",
    activeRoute: "psp_a",
    explanation:
      "Verified vault token and network transaction reference ready for cutover to Checkout EU."
  };
}

export function buildInitialVaultSubscriptions(): VaultSubscriptionRecord[] {
  const subs: VaultSubscriptionRecord[] = [];
  const day = Date.parse(VAULT_AS_OF_DATE);
  const dueDate = (days: number) => new Date(day + days * 86_400_000).toISOString().slice(0, 10);

  for (let i = 1; i <= 50; i += 1) {
    const id = `sub_${String(i).padStart(3, "0")}`;
    const scheme: "VISA" | "MASTERCARD" = i % 2 === 0 ? "MASTERCARD" : "VISA";
    const isTomorrowWave1 =
      (i >= 1 && i <= 6) || (i >= 37 && i <= 40) || (i >= 45 && i <= 49);
    const isTomorrowWave2 = i >= 41 && i <= 44;
    const renewalWave: VaultSubscriptionRecord["renewalWave"] = isTomorrowWave1
      ? "TOMORROW_WAVE_1"
      : isTomorrowWave2
        ? "TOMORROW_WAVE_2"
        : "NEXT_WEEK";
    const renewalDueDate =
      dueDate(renewalWave === "NEXT_WEEK" ? 7 : 1);

    const importedIntoVault = i !== 50; // 49 / 50 = 98.0% imported!
    const vaultToken = importedIntoVault ? `tok_primer_v1_${String(i).padStart(3, "0")}` : null;
    const isMissingRefCohort = i >= 37 && i <= 44; // 8 tomorrow renewals missing network tx ref!
    const isAmbiguous = i === 45 || i === 46;
    const isConflict = i === 47 || i === 48;
    const isNoUsableRoute = i === 49;

    const legacyTokenValid = !isNoUsableRoute;
    const originalNetworkTransactionId =
      importedIntoVault && !isMissingRefCohort && !isNoUsableRoute && !isAmbiguous && !isConflict
        ? `ntid_${scheme.toLowerCase()}_2026_${String(i).padStart(4, "0")}`
        : null;

    const classified = classifyVaultSubscription({
      importedIntoVault,
      vaultToken,
      requiresNetworkTxRef: true,
      originalNetworkTransactionId,
      legacyTokenValid,
      ambiguousMapping: isAmbiguous,
      conflictingVersion: isConflict,
      currentlyCutOver: false
    });

    subs.push({
      subscriptionId: id,
      customerAlias: `member_${String(i).padStart(3, "0")}@nordic-audio.example`,
      planName: i % 3 === 0 ? "Studio Annual" : "Pro Monthly",
      amountMinor: i % 3 === 0 ? 14900 : 2400,
      currency: i % 5 === 0 ? "GBP" : "EUR",
      renewalWave,
      renewalDueDate,
      scheme,
      issuerCohort:
        i % 4 === 0
          ? "DE_SPARKASSE_DEBIT"
          : i % 3 === 0
            ? "UK_BARCLAYS_CREDIT"
            : "FR_BNP_VISA",
      requiresNetworkTxRef: true,
      importedIntoVault,
      vaultToken,
      legacyProcessor: "psp_a",
      legacyTokenValid,
      destinationProcessor: "psp_b",
      originalNetworkTransactionId,
      manifestVersion: importedIntoVault ? 1 : 0,
      status: classified.status,
      activeRoute: classified.activeRoute,
      explanation: classified.explanation,
      lastChargeId: null,
      lastChargeProcessor: null,
      lastChargeStatus: null,
      pendingChargeProcessor: null,
      pendingIdempotencyKey: null,
      duplicateChargeDetected: false,
      chargeCount: 0
    });
  }

  return subs;
}

/** Corrected Manifest v2 supplies verified originalNetworkTransactionId for the 8 blocked tomorrow renewals */
export function buildCorrectedManifestV2Rows(): VaultManifestRow[] {
  const rows: VaultManifestRow[] = [];
  for (let i = 37; i <= 44; i += 1) {
    const scheme = i % 2 === 0 ? "mastercard" : "visa";
    rows.push({
      subscriptionId: `sub_${String(i).padStart(3, "0")}`,
      vaultToken: `tok_primer_v1_${String(i).padStart(3, "0")}`,
      originalNetworkTransactionId: `ntid_${scheme}_2026_corr_${String(i).padStart(4, "0")}`,
      manifestVersion: 2
    });
  }
  return rows;
}

/** Stale Manifest v1 rows (older manifestVersion=1 missing refs) that must NEVER overwrite manifestVersion=2 */
export function buildStaleManifestV1Rows(): VaultManifestRow[] {
  const rows: VaultManifestRow[] = [];
  for (let i = 37; i <= 44; i += 1) {
    rows.push({
      subscriptionId: `sub_${String(i).padStart(3, "0")}`,
      vaultToken: `tok_primer_v1_${String(i).padStart(3, "0")}`,
      originalNetworkTransactionId: null,
      manifestVersion: 1
    });
  }
  return rows;
}
