import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express, { type Express, type Request, type Response } from "express";
import {
  MERCHANT_ID,
  type AgenticWorkbenchPayload,
  type CartLineItem,
  type IssuerCohortId,
  type ProcessorId,
  type VaultCutoverPayload
} from "../shared/types.js";
import type {
  LocalSimulatorCluster,
  SimulatorChargeRecord
} from "../simulators/localSimulators.js";
import {
  formatAlphaResponse,
  formatBetaResponse,
  normalizeAlphaRequest,
  normalizeBetaRequest,
  type MockAlphaRequest,
  type MockBetaRequest,
  type NormalizedAgentCheckoutStart
} from "./agentAdapters.js";
import { PrimerWorkbenchStore, REPO_ROOT, type VaultRenewalReservation } from "./db.js";
import {
  COHORT_LABELS,
  assignStableBucket,
  buildCorrectedManifestV2Rows,
  buildStablePilotWaveInputs,
  buildStaleManifestV1Rows,
  evaluateRoutingRules,
  type VaultManifestRow
} from "./seedData.js";

async function callProcessorAuthorize(
  simulators: LocalSimulatorCluster,
  processorId: ProcessorId,
  payload: Record<string, unknown>
): Promise<{ httpStatus: number; data: Record<string, unknown> }> {
  const url = `${processorId === "psp_a" ? simulators.pspAUrl : simulators.pspBUrl}/authorize`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  const data = (await res.json()) as Record<string, unknown>;
  return { httpStatus: res.status, data };
}

async function fetchProcessorCharges(
  url: string,
  flowType?: string
): Promise<SimulatorChargeRecord[]> {
  const target = new URL("/charges", url);
  if (flowType) target.searchParams.set("flowType", flowType);
  const res = await fetch(target.toString());
  if (!res.ok) throw new Error("Processor ledger unavailable");
  const data = (await res.json()) as { charges?: SimulatorChargeRecord[] };
  if (!Array.isArray(data.charges)) throw new Error("Invalid processor ledger");
  return data.charges;
}

async function lookupProcessorChargeByIdempotency(
  simulators: LocalSimulatorCluster,
  processorId: ProcessorId,
  idempotencyKey: string
): Promise<{ found: true; charge: SimulatorChargeRecord } | { found: false }> {
  const baseUrl = processorId === "psp_a" ? simulators.pspAUrl : simulators.pspBUrl;
  const res = await fetch(
    `${baseUrl}/charges/by-idempotency/${encodeURIComponent(idempotencyKey)}`
  );
  if (res.status === 404) {
    return { found: false };
  }
  if (!res.ok) {
    throw new Error(`Processor ${processorId} lookup failed with HTTP ${res.status}`);
  }
  const data = (await res.json()) as SimulatorChargeRecord & { found?: boolean };
  return { found: true, charge: data };
}

async function reconcilePendingRenewal(
  store: PrimerWorkbenchStore,
  simulators: LocalSimulatorCluster,
  reservation: VaultRenewalReservation,
  activeInProcessKeys: Set<string>,
  options: { allowReleaseOrphaned: boolean }
): Promise<
  | { outcome: "RECONCILED_CHARGED"; processorId: ProcessorId; chargeId: string }
  | { outcome: "RECONCILED_FAILED"; processorId: ProcessorId; chargeId: string }
  | { outcome: "STILL_IN_FLIGHT"; processorId: ProcessorId }
  | { outcome: "RELEASED_ORPHANED_UNSUBMITTED" }
  | { outcome: "RECLAIMED_FOR_PINNED_RETRY"; reservation: VaultRenewalReservation }
> {
  const lookup = await lookupProcessorChargeByIdempotency(
    simulators,
    reservation.pinnedProcessorId,
    reservation.idempotencyKey
  );

  if (lookup.found) {
    const status = lookup.charge.approved ? "CHARGED" : "FAILED";
    store.finalizeRenewalReservation({
      idempotencyKey: reservation.idempotencyKey,
      subscriptionId: reservation.subscriptionId,
      processorId: reservation.pinnedProcessorId,
      chargeId: lookup.charge.chargeId,
      amountMinor: reservation.amountMinor,
      currency: reservation.currency,
      status
    });
    return {
      outcome: lookup.charge.approved ? "RECONCILED_CHARGED" : "RECONCILED_FAILED",
      processorId: reservation.pinnedProcessorId,
      chargeId: lookup.charge.chargeId
    };
  }

  // Pinned processor returned 404 (no record yet).
  // If an in-process request from THIS server boot is still actively running, stay pinned and wait!
  const isLiveInThisProcess =
    reservation.processInstanceId === store.processInstanceId &&
    activeInProcessKeys.has(reservation.idempotencyKey);
  if (isLiveInThisProcess) {
    return { outcome: "STILL_IN_FLIGHT", processorId: reservation.pinnedProcessorId };
  }

  // Prior process died before the request ever reached the pinned processor (confirmed 404).
  if (options.allowReleaseOrphaned) {
    const released = store.releaseOrphanedUnsubmittedRenewal(
      reservation.idempotencyKey,
      reservation.processInstanceId
    );
    if (released) {
      return { outcome: "RELEASED_ORPHANED_UNSUBMITTED" };
    }
    return { outcome: "STILL_IN_FLIGHT", processorId: reservation.pinnedProcessorId };
  }

  const reclaimed = store.reclaimOrphanedPendingRenewal(
    reservation.idempotencyKey,
    reservation.processInstanceId
  );
  if (!reclaimed) {
    return { outcome: "STILL_IN_FLIGHT", processorId: reservation.pinnedProcessorId };
  }
  return { outcome: "RECLAIMED_FOR_PINNED_RETRY", reservation: reclaimed };
}

export function createApp(
  store: PrimerWorkbenchStore,
  simulators: LocalSimulatorCluster
): Express {
  const app = express();
  app.use(express.json({ limit: "2mb" }));

  // In-process trackers layered over SQLite persistence so concurrent overlapping requests
  // know whether a PENDING / PAYMENT_IN_FLIGHT row belongs to a live call in this boot vs a restart.
  const activeVaultRenewalKeys = new Set<string>();
  const inFlightAgenticAttempts = new Map<string, Promise<void>>();

  app.get("/api/health", (_req: Request, res: Response) => {
    res.json({
      ok: true,
      service: "primer-payments-workbench",
      dbPath: store.dbPath,
      simulators: {
        pspAUrl: simulators.pspAUrl,
        pspBUrl: simulators.pspBUrl,
        authSimUrl: simulators.authSimUrl
      }
    });
  });

  app.post("/api/reset", async (_req: Request, res: Response) => {
    activeVaultRenewalKeys.clear();
    inFlightAgenticAttempts.clear();
    store.resetDemo();
    simulators.resetAll();
    const [vault, agentic] = await Promise.all([
      buildVaultPayload(store, simulators),
      buildAgenticPayload(store, simulators, null)
    ]);
    res.json({
      ok: true,
      workflow: store.getWorkflowReviewPayload(),
      vault,
      agentic
    });
  });

  // ===========================================================================
  // DEMO 1: Workflow Release Review (Lead Demo)
  // ===========================================================================
  app.get("/api/workflow", (_req: Request, res: Response) => {
    res.json(store.getWorkflowReviewPayload());
  });

  app.post("/api/workflow/approve", (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { approvedBy?: string };
    const approval = store.approveWorkflowDraft(
      body.approvedBy || "payments-lead@nordic-audio.example"
    );
    res.status(201).json({
      approval,
      workflow: store.getWorkflowReviewPayload()
    });
  });

  app.post("/api/workflow/draft/edit", (req: Request, res: Response) => {
    const body = (req.body ?? {}) as {
      pilotPercent?: number;
      protectedCohortMinAuthRate?: number;
      overallMinAuthRate?: number;
    };
    const floor = body.overallMinAuthRate;
    if (floor !== undefined && (!Number.isFinite(floor) || floor < 0 || floor > 1)) {
      res.status(400).json({ error: "Overall authorization floor must be between 0 and 1." });
      return;
    }
    const updatedDraft = store.editWorkflowDraft(body);
    res.json({
      draft: updatedDraft,
      workflow: store.getWorkflowReviewPayload()
    });
  });

  app.post("/api/workflow/rollout/launch", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { approvalId?: string };
    const launched = store.launchWorkflowRolloutAtomic(body.approvalId);
    if (!launched.ok) {
      res.status(409).json({
        errorCode: launched.errorCode,
        error: launched.error
      });
      return;
    }

    const { rolloutId, snapshot } = launched;

    // This reference authorization belongs to the original route and is outside the pilot sample.
    const inFlightId = `pay_inflight_${rolloutId}`;
    const inFlightProcessor = evaluateRoutingRules(snapshot.rules, "FR_BNP_VISA", "EUR");
    const inFlightResp = await callProcessorAuthorize(simulators, inFlightProcessor, {
      idempotencyKey: `wf:${rolloutId}:${inFlightId}`,
      flowType: "WORKFLOW_PILOT",
      merchantId: MERCHANT_ID,
      referenceId: inFlightId,
      amountMinor: 2400,
      currency: "EUR",
      issuerCohort: "FR_BNP_VISA",
      sequenceNumber: 1,
      vaultToken: "tok_inflight_v2_01"
    });
    store.recordRolloutPayment(rolloutId, {
      paymentId: inFlightId,
      cohort: "FR_BNP_VISA",
      amountMinor: 2400,
      currency: "EUR",
      assignmentGroup: "INFLIGHT_ORIGINAL",
      routingVersion: snapshot.workflowVersionId,
      processorId: inFlightProcessor,
      approved: Boolean(inFlightResp.data.approved),
      processorChargeId: inFlightResp.data.chargeId ? String(inFlightResp.data.chargeId) : null,
      declineCode: inFlightResp.data.declineCode ? String(inFlightResp.data.declineCode) : null,
      inFlightPinned: true
    });

    res.status(201).json({
      rolloutId,
      workflow: store.getWorkflowReviewPayload()
    });
  });

  app.post("/api/workflow/rollout/run-pilot", async (_req: Request, res: Response) => {
    const rollout = store.getLatestRollout();
    if (!rollout) {
      res.status(409).json({
        errorCode: "NO_ACTIVE_ROLLOUT",
        error: "Launch an approved rollout before running simulated pilot traffic."
      });
      return;
    }
    if (rollout.status !== "RUNNING") {
      res.status(409).json({
        errorCode: "ROLLOUT_NOT_RUNNING",
        error: `Rollout ${rollout.rolloutId} is ${rollout.status}; new pilot traffic is paused.`
      });
      return;
    }

    // Strictly execute against the immutable snapshot frozen at rollout launch — never live draft!
    const snapshot = rollout.snapshot;
    const policy = snapshot.rolloutPolicy;
    const inputs = buildStablePilotWaveInputs(snapshot.cohortAssignmentSalt, policy.pilotPercent);

    const existingPaymentIds = new Set(rollout.payments.map((p) => p.paymentId));
    let protectedPilotApproved = rollout.payments.filter(
      (p) => p.assignmentGroup === "PILOT" && p.cohort === policy.protectedCohort && p.approved
    ).length;
    let protectedPilotTotal = rollout.payments.filter(
      (p) => p.assignmentGroup === "PILOT" && p.cohort === policy.protectedCohort
    ).length;

    for (const item of inputs) {
      if (existingPaymentIds.has(item.paymentKey)) continue;

      const assignedGroup = assignStableBucket(
        item.paymentKey,
        snapshot.cohortAssignmentSalt,
        policy.pilotPercent
      );
      const routingVersion = assignedGroup === "PILOT" ? snapshot.workflowVersionId : "wf_v1";
      const rules = assignedGroup === "PILOT" ? snapshot.rules : snapshot.baselineRules;
      const processorId = evaluateRoutingRules(rules, item.cohort, item.currency);

      const authResp = await callProcessorAuthorize(simulators, processorId, {
        idempotencyKey: `wf:${rollout.rolloutId}:${item.paymentKey}`,
        flowType: "WORKFLOW_PILOT",
        merchantId: MERCHANT_ID,
        referenceId: item.paymentKey,
        amountMinor: item.amountMinor,
        currency: item.currency,
        issuerCohort: item.cohort,
        sequenceNumber: item.sequenceNumber,
        vaultToken: `tok_pilot_${item.paymentKey}`
      });

      const approved = Boolean(authResp.data.approved);
      store.recordRolloutPayment(rollout.rolloutId, {
        paymentId: item.paymentKey,
        cohort: item.cohort,
        amountMinor: item.amountMinor,
        currency: item.currency,
        assignmentGroup: assignedGroup,
        routingVersion,
        processorId,
        approved,
        processorChargeId: authResp.data.chargeId ? String(authResp.data.chargeId) : null,
        declineCode: authResp.data.declineCode ? String(authResp.data.declineCode) : null,
        inFlightPinned: false
      });

      if (assignedGroup === "PILOT" && item.cohort === policy.protectedCohort) {
        protectedPilotTotal += 1;
        if (approved) protectedPilotApproved += 1;

        if (protectedPilotTotal >= policy.minSamplePerProtectedCohort) {
          const rate = protectedPilotApproved / protectedPilotTotal;
          if (rate < policy.protectedCohortMinAuthRate) {
            store.pauseRolloutForBreach(rollout.rolloutId, {
              cohort: policy.protectedCohort,
              cohortLabel: COHORT_LABELS[policy.protectedCohort],
              numerator: protectedPilotApproved,
              denominator: protectedPilotTotal,
              observedRate: rate,
              threshold: policy.protectedCohortMinAuthRate,
              minSample: policy.minSamplePerProtectedCohort,
              routingVersion: snapshot.workflowVersionId,
              pausedAt: new Date().toISOString()
            });
            break;
          }
        }
      }
    }

    // Only compare the aggregate after the whole wave. Early rows come from one issuer.
    const wave = store.getLatestRollout();
    if (wave?.rolloutId === rollout.rolloutId && wave.status === "RUNNING" &&
        wave.pilotTotal > 0 && wave.pilotApproved / wave.pilotTotal < policy.overallMinAuthRate) {
      store.pauseRolloutForBreach(wave.rolloutId, {
        cohort: "OVERALL",
        cohortLabel: "Overall pilot",
        numerator: wave.pilotApproved,
        denominator: wave.pilotTotal,
        observedRate: wave.pilotApproved / wave.pilotTotal,
        threshold: policy.overallMinAuthRate,
        minSample: wave.pilotTotal,
        routingVersion: snapshot.workflowVersionId,
        pausedAt: new Date().toISOString()
      });
    }

    res.json({
      workflow: store.getWorkflowReviewPayload()
    });
  });

  app.post("/api/workflow/payment/probe", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { cohort?: IssuerCohortId; currency?: string };
    const cohort: IssuerCohortId = body.cohort ?? "DE_SPARKASSE_DEBIT";
    const currency = body.currency ?? (cohort === "UK_BARCLAYS_CREDIT" ? "GBP" : "EUR");

    const baseline = store.getWorkflowVersion("wf_v1");
    const rollout = store.getLatestRollout();

    // New eligible traffic routes strictly to approved baseline wf_v1 whenever rollout is absent or PAUSED,
    // and strictly to the frozen rollout snapshot when RUNNING (never mutable draft rules!).
    const usePilot = rollout !== null && rollout.status === "RUNNING";
    const routingVersion = usePilot ? rollout.snapshot.workflowVersionId : "wf_v1";
    const processorId = evaluateRoutingRules(
      usePilot ? rollout.snapshot.rules : baseline.rules,
      cohort,
      currency
    );

    const paymentId = `pay_next_${crypto.randomBytes(3).toString("hex")}`;
    const authResp = await callProcessorAuthorize(simulators, processorId, {
      idempotencyKey: `probe:${paymentId}`,
      flowType: "WORKFLOW_PROBE",
      merchantId: MERCHANT_ID,
      referenceId: paymentId,
      amountMinor: 2400,
      currency,
      issuerCohort: cohort,
      sequenceNumber: 1,
      vaultToken: `tok_probe_${paymentId}`
    });

    if (rollout) {
      store.recordRolloutPayment(rollout.rolloutId, {
        paymentId,
        cohort,
        amountMinor: 2400,
        currency,
        assignmentGroup: usePilot ? "PROBE" : "BASELINE_FALLBACK",
        routingVersion,
        processorId,
        approved: Boolean(authResp.data.approved),
        processorChargeId: authResp.data.chargeId ? String(authResp.data.chargeId) : null,
        declineCode: authResp.data.declineCode ? String(authResp.data.declineCode) : null,
        inFlightPinned: false
      });
    }

    res.json({
      probe: {
        paymentId,
        cohort,
        routingVersion,
        processorId,
        approved: Boolean(authResp.data.approved),
        chargeId: authResp.data.chargeId ?? null
      },
      workflow: store.getWorkflowReviewPayload()
    });
  });

  // ===========================================================================
  // DEMO 2: Vault Cutover Readiness (Renewal Continuity)
  // ===========================================================================
  app.get("/api/vault", async (_req: Request, res: Response) => {
    res.json(await buildVaultPayload(store, simulators));
  });

  app.post("/api/vault/cutover", async (_req: Request, res: Response) => {
    // Reconcile any unresolved PENDING renewals against their pinned processors BEFORE switching routes!
    const pendingList = store.listPendingRenewalReservations();
    let reconciledCount = 0;
    for (const pending of pendingList) {
      const rec = await reconcilePendingRenewal(
        store,
        simulators,
        pending,
        activeVaultRenewalKeys,
        { allowReleaseOrphaned: true }
      );
      if (rec.outcome === "RECONCILED_CHARGED" || rec.outcome === "RECONCILED_FAILED") {
        reconciledCount += 1;
      }
    }

    const result = store.cutOverEligibleRenewals();
    res.json({
      movedCount: result.movedCount,
      deferredPendingCount: result.deferredPendingCount,
      reconciledCount,
      vault: await buildVaultPayload(store, simulators)
    });
  });

  app.post("/api/vault/manifests/import", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as {
      preset?: "corrected_v2" | "stale_v1";
      manifestName?: string;
      manifestVersion?: number;
      rows?: VaultManifestRow[];
    };

    let manifestName: string;
    let manifestVersion: number;
    let rows: VaultManifestRow[];

    if (body.preset === "corrected_v2") {
      manifestName = "corrected-network-refs-v2.json";
      manifestVersion = 2;
      rows = buildCorrectedManifestV2Rows();
    } else if (body.preset === "stale_v1") {
      manifestName = "stale-legacy-export-v1.json";
      manifestVersion = 1;
      rows = buildStaleManifestV1Rows();
    } else if (Array.isArray(body.rows) && typeof body.manifestVersion === "number") {
      manifestName = String(body.manifestName || "custom-manifest.json");
      manifestVersion = body.manifestVersion;
      rows = body.rows;
    } else {
      res.status(400).json({ error: "Provide preset ('corrected_v2' | 'stale_v1') or rows." });
      return;
    }

    const importLog = store.importVaultManifest(manifestName, manifestVersion, rows);
    res.json({
      importLog,
      vault: await buildVaultPayload(store, simulators)
    });
  });

  app.post("/api/vault/renewals/run", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as {
      wave?: "TOMORROW_WAVE_1" | "TOMORROW_WAVE_2" | "ALL_TOMORROW";
    };
    const wave = body.wave ?? "TOMORROW_WAVE_1";

    const dueSubIds = store
      .listVaultSubscriptions()
      .filter((s) => {
        if (wave === "ALL_TOMORROW") {
          return s.renewalWave === "TOMORROW_WAVE_1" || s.renewalWave === "TOMORROW_WAVE_2";
        }
        return s.renewalWave === wave;
      })
      .map((s) => s.subscriptionId);

    let chargedNew = 0;
    let chargedOld = 0;
    let idempotentSkipped = 0;
    let reconciledCount = 0;
    let pendingSkipped = 0;
    let heldForReview = 0;

    for (const subscriptionId of dueSubIds) {
      // Reserve atomically inside BEGIN IMMEDIATE right before contacting ANY processor.
      const step = store.reserveRenewalAttempt(subscriptionId);
      if (step.action === "NOT_FOUND") continue;
      if (step.action === "HELD_FOR_REVIEW") {
        heldForReview += 1;
        continue;
      }
      if (step.action === "ALREADY_CHARGED") {
        idempotentSkipped += 1;
        continue;
      }

      let activeReservation: VaultRenewalReservation;
      let activeSub = step.subscription;

      if (step.action === "PENDING_RECONCILE") {
        const rec = await reconcilePendingRenewal(
          store,
          simulators,
          step.reservation,
          activeVaultRenewalKeys,
          { allowReleaseOrphaned: false }
        );
        if (rec.outcome === "RECONCILED_CHARGED") {
          reconciledCount += 1;
          idempotentSkipped += 1;
          continue;
        }
        if (rec.outcome === "RECONCILED_FAILED") {
          reconciledCount += 1;
          continue;
        }
        if (rec.outcome === "STILL_IN_FLIGHT" || rec.outcome === "RELEASED_ORPHANED_UNSUBMITTED") {
          pendingSkipped += 1;
          continue;
        }
        // Orphaned pre-restart reservation confirmed 404 on pinned processor -> retry on PINNED route
        activeReservation = rec.reservation;
      } else {
        activeReservation = step.reservation;
      }

      const processorId = activeReservation.pinnedProcessorId;
      const idempotencyKey = activeReservation.idempotencyKey;
      activeVaultRenewalKeys.add(idempotencyKey);
      try {
        const authResp = await callProcessorAuthorize(simulators, processorId, {
          idempotencyKey,
          flowType: "MIT_RENEWAL",
          merchantId: MERCHANT_ID,
          referenceId: activeReservation.subscriptionId,
          amountMinor: activeReservation.amountMinor,
          currency: activeReservation.currency,
          vaultToken: activeReservation.vaultToken,
          requiresNetworkTxRef: activeSub.requiresNetworkTxRef,
          originalNetworkTransactionId: activeReservation.originalNetworkTransactionId,
          legacyTokenValid: activeSub.legacyTokenValid
        });

        const approved = Boolean(authResp.data.approved);
        const chargeId = String(authResp.data.chargeId || `chg_err_${subscriptionId}`);
        const finalized = store.finalizeRenewalReservation({
          idempotencyKey,
          subscriptionId,
          processorId,
          chargeId,
          amountMinor: activeReservation.amountMinor,
          currency: activeReservation.currency,
          status: approved ? "CHARGED" : "FAILED"
        });

        if (finalized.alreadyCharged) {
          idempotentSkipped += 1;
        } else if (approved) {
          if (processorId === "psp_b") chargedNew += 1;
          else chargedOld += 1;
        }
      } finally {
        activeVaultRenewalKeys.delete(idempotencyKey);
      }
    }

    res.json({
      runSummary: {
        wave,
        chargedNew,
        chargedOld,
        idempotentSkipped,
        reconciledCount,
        pendingSkipped,
        heldForReview
      },
      vault: await buildVaultPayload(store, simulators)
    });
  });

  // ===========================================================================
  // DEMO 3: Agentic Checkout Handoff (Two Mock Adapters + Local Auth Sim + PSP B)
  // ===========================================================================
  const startNormalizedCheckout = async (
    normalized: NormalizedAgentCheckoutStart
  ): Promise<{ checkout: ReturnType<PrimerWorkbenchStore["getAgenticCheckout"]>; replayed: boolean }> => {
    const existing = store.findAgenticCheckoutByIntent(normalized.intentId);
    if (existing) {
      store.appendAgenticEvent(
        existing.checkoutId,
        "AGENT_RETRY_RETURNED_EXISTING",
        normalized.originAdapter === "mock_alpha_v1" ? "ADAPTER_ALPHA" : "ADAPTER_BETA",
        `Agent retried ${normalized.intentId}; returned existing checkout ${existing.checkoutId} (status: ${existing.status}, order: ${existing.order?.orderId ?? "none"}).`
      );
      return { checkout: store.getAgenticCheckout(existing.checkoutId)!, replayed: true };
    }

    const checkoutId = `chk_${crypto.randomBytes(4).toString("hex")}`;

    // 1. Initial authorization attempt on loopback PSP B -> returns SHOPPER_ACTION_REQUIRED
    await callProcessorAuthorize(simulators, "psp_b", {
      idempotencyKey: `agentic:init:${checkoutId}:r1`,
      flowType: "AGENTIC_CHECKOUT",
      merchantId: MERCHANT_ID,
      referenceId: checkoutId,
      amountMinor: normalized.amountMinor,
      currency: normalized.currency,
      cartRevision: 1
    });

    // 2. Issue bound challenge on local Auth Simulator
    const chalRes = await fetch(`${simulators.authSimUrl}/challenges`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        merchantId: MERCHANT_ID,
        checkoutId,
        cartRevision: 1,
        amountMinor: normalized.amountMinor,
        currency: normalized.currency,
        ttlSeconds: 300
      })
    });
    const chalData = (await chalRes.json()) as { challengeId: string; expiresAt: string };

    const created = store.createAgenticCheckout({
      checkoutId,
      intentId: normalized.intentId,
      originAdapter: normalized.originAdapter,
      agentId: normalized.agentId,
      shopperAlias: normalized.shopperAlias,
      items: normalized.items,
      amountMinor: normalized.amountMinor,
      currency: normalized.currency,
      challenge: {
        challengeId: chalData.challengeId,
        expiresAt: chalData.expiresAt
      }
    });

    return { checkout: created, replayed: false };
  };

  // Mock Adapter A ("Protocol Alpha" — snake_case)
  app.post("/api/adapters/alpha/sessions", async (req: Request, res: Response) => {
    const normalized = normalizeAlphaRequest((req.body ?? {}) as MockAlphaRequest);
    const { checkout, replayed } = await startNormalizedCheckout(normalized);
    res.status(replayed ? 200 : 201).json({
      replayed,
      adapterPayload: formatAlphaResponse(checkout!),
      agentic: await buildAgenticPayload(store, simulators, checkout!.checkoutId)
    });
  });

  app.get("/api/adapters/alpha/sessions/:checkoutId", (req: Request, res: Response) => {
    const checkout = store.getAgenticCheckout(String(req.params.checkoutId));
    if (!checkout) {
      res.status(404).json({ error: "Checkout session not found." });
      return;
    }
    res.json(formatAlphaResponse(checkout));
  });

  // Mock Adapter B ("Protocol Beta" — camelCase)
  app.post("/api/adapters/beta/checkouts", async (req: Request, res: Response) => {
    const normalized = normalizeBetaRequest((req.body ?? {}) as MockBetaRequest);
    const { checkout, replayed } = await startNormalizedCheckout(normalized);
    res.status(replayed ? 200 : 201).json({
      replayed,
      adapterPayload: formatBetaResponse(checkout!),
      agentic: await buildAgenticPayload(store, simulators, checkout!.checkoutId)
    });
  });

  app.get("/api/adapters/beta/checkouts/:checkoutId", (req: Request, res: Response) => {
    const checkout = store.getAgenticCheckout(String(req.params.checkoutId));
    if (!checkout) {
      res.status(404).json({ error: "Checkout not found." });
      return;
    }
    res.json(formatBetaResponse(checkout));
  });

  app.get("/api/agentic", async (req: Request, res: Response) => {
    const activeId = typeof req.query.checkoutId === "string" ? req.query.checkoutId : null;
    res.json(await buildAgenticPayload(store, simulators, activeId));
  });

  app.post("/api/agentic/checkouts/:id/cart-update", async (req: Request, res: Response) => {
    const checkoutId = String(req.params.id);
    const body = (req.body ?? {}) as { items?: CartLineItem[] };
    const result = store.updateAgenticCart(checkoutId, body.items);
    if (!result.ok) {
      res.status(result.httpStatus).json({
        errorCode: result.errorCode,
        error: result.error,
        agentic: await buildAgenticPayload(store, simulators, checkoutId)
      });
      return;
    }

    res.json({
      agentic: await buildAgenticPayload(store, simulators, checkoutId)
    });
  });

  app.post("/api/agentic/checkouts/:id/confirm-fresh", async (req: Request, res: Response) => {
    const checkoutId = String(req.params.id);
    const existing = store.getAgenticCheckout(checkoutId);
    if (!existing) {
      res.status(404).json({ error: "Checkout not found." });
      return;
    }
    if (existing.status === "COMPLETED") {
      res.status(409).json({
        errorCode: "CHECKOUT_ALREADY_COMPLETED",
        error: "Checkout already completed."
      });
      return;
    }
    if (existing.status === "PAYMENT_IN_FLIGHT") {
      res.status(409).json({
        errorCode: "PAYMENT_ATTEMPT_IN_FLIGHT",
        error: "Cannot confirm a new cart while a payment attempt is in flight."
      });
      return;
    }

    const chalRes = await fetch(`${simulators.authSimUrl}/challenges`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        merchantId: existing.merchantId,
        checkoutId: existing.checkoutId,
        cartRevision: existing.cartRevision,
        amountMinor: existing.amountMinor,
        currency: existing.currency,
        ttlSeconds: 300
      })
    });
    const chalData = (await chalRes.json()) as { challengeId: string; expiresAt: string };

    const recorded = store.recordFreshAgenticChallenge(
      checkoutId,
      chalData.challengeId,
      existing.cartRevision,
      existing.amountMinor,
      existing.currency,
      chalData.expiresAt
    );
    if (!recorded.ok) {
      res.status(recorded.httpStatus).json({
        errorCode: recorded.errorCode,
        error: recorded.error,
        agentic: await buildAgenticPayload(store, simulators, checkoutId)
      });
      return;
    }

    res.json({
      challengeId: chalData.challengeId,
      agentic: await buildAgenticPayload(store, simulators, checkoutId)
    });
  });

  app.post("/api/agentic/checkouts/:id/expire", async (req: Request, res: Response) => {
    const checkoutId = String(req.params.id);
    const result = store.expireChallengeTimestampForSimulation(checkoutId);
    if (!result.ok) {
      res.status(result.httpStatus).json({
        errorCode: result.errorCode,
        error: result.error,
        agentic: await buildAgenticPayload(store, simulators, checkoutId)
      });
      return;
    }
    res.json({
      agentic: await buildAgenticPayload(store, simulators, checkoutId)
    });
  });

  app.post("/api/agentic/checkouts/:id/deliver-callback", async (req: Request, res: Response) => {
    const checkoutId = String(req.params.id);
    const body = (req.body ?? {}) as { challengeId?: string };
    const initialCheckout = store.getAgenticCheckout(checkoutId);
    if (!initialCheckout) {
      res.status(404).json({ error: "Checkout not found." });
      return;
    }

    const targetChallengeId = body.challengeId || initialCheckout.activeChallengeId;
    if (!targetChallengeId) {
      res.status(400).json({ error: "No challengeId available to deliver." });
      return;
    }

    const initialChallenge = initialCheckout.challenges.find(
      (c) => c.challengeId === targetChallengeId
    );
    if (!initialChallenge) {
      res.status(404).json({ error: `Challenge ${targetChallengeId} not found on checkout.` });
      return;
    }

    // Complete challenge on local Auth Simulator to obtain signed HMAC authProof.
    // Note: while this network call is in flight, a shopper cart edit can still win;
    // the authoritative validation + atomic claim happens AFTER this returns inside BEGIN IMMEDIATE!
    const simRes = await fetch(
      `${simulators.authSimUrl}/challenges/${encodeURIComponent(targetChallengeId)}/complete`,
      { method: "POST" }
    );
    if (!simRes.ok) {
      res.status(502).json({ error: "Local Auth Simulator failed to sign challenge." });
      return;
    }
    const callbackPayload = (await simRes.json()) as {
      challengeId: string;
      merchantId: string;
      checkoutId: string;
      cartRevision: number;
      amountMinor: number;
      currency: string;
      expiresAt: string;
      authProof: string;
    };

    // Atomically validate against FRESH persisted checkout, active challenge, and cart revision,
    // and transition to PAYMENT_IN_FLIGHT BEFORE contacting PSP B.
    const claim = store.claimAgenticPaymentAttempt({
      checkoutId,
      challengeId: targetChallengeId,
      callbackPayload
    });

    if (claim.decision === "NOT_FOUND" || claim.decision === "CHALLENGE_NOT_FOUND") {
      res.status(404).json({ error: claim.error });
      return;
    }
    if (claim.decision === "INVALID_PROOF") {
      res.status(400).json({ error: claim.error });
      return;
    }
    if (
      claim.decision === "DUPLICATE_CALLBACK_IGNORED" ||
      claim.decision === "IGNORED_OUT_OF_ORDER_CALLBACK"
    ) {
      res.status(200).json({
        outcome: claim.decision,
        agentic: await buildAgenticPayload(store, simulators, checkoutId)
      });
      return;
    }
    if (claim.decision === "EXPIRED") {
      res.status(410).json({
        outcome: "CALLBACK_REJECTED_EXPIRED",
        error: claim.error,
        agentic: await buildAgenticPayload(store, simulators, checkoutId)
      });
      return;
    }
    if (claim.decision === "CART_MISMATCH") {
      res.status(409).json({
        outcome: "CALLBACK_REJECTED_CART_MISMATCH",
        error: claim.error,
        agentic: await buildAgenticPayload(store, simulators, checkoutId)
      });
      return;
    }
    if (claim.decision === "ALREADY_IN_FLIGHT_OTHER") {
      res.status(409).json({
        outcome: "IGNORED_OUT_OF_ORDER_CALLBACK",
        error: claim.error,
        agentic: await buildAgenticPayload(store, simulators, checkoutId)
      });
      return;
    }

    const attemptKey = `${checkoutId}:${targetChallengeId}`;
    if (claim.decision === "ALREADY_IN_FLIGHT_SAME") {
      const liveAttempt = inFlightAgenticAttempts.get(attemptKey);
      if (liveAttempt) {
        await liveAttempt;
        const fresh = store.getAgenticCheckout(checkoutId);
        if (fresh?.status === "COMPLETED" && fresh.order) {
          store.appendAgenticEvent(
            checkoutId,
            "DUPLICATE_CALLBACK_IGNORED",
            "AUTH_SIM",
            `Concurrent duplicate callback for ${targetChallengeId} waited for in-flight attempt and returned existing order ${fresh.order.orderId} (${fresh.order.chargeId}).`
          );
          res.status(200).json({
            outcome: "DUPLICATE_CALLBACK_IGNORED",
            agentic: await buildAgenticPayload(store, simulators, checkoutId)
          });
          return;
        }
        res.status(409).json({
          outcome: "IN_FLIGHT_ATTEMPT_DID_NOT_COMPLETE",
          error:
            "Concurrent payment attempt did not complete; re-verify checkout state before retrying.",
          agentic: await buildAgenticPayload(store, simulators, checkoutId)
        });
        return;
      }

      // Restart recovery if an earlier process crashed while PAYMENT_IN_FLIGHT:
      // reconcile against PSP B before retrying with the exact same idempotency key!
      const lookup = await lookupProcessorChargeByIdempotency(
        simulators,
        "psp_b",
        claim.idempotencyKey
      );
      if (lookup.found && lookup.charge.approved) {
        const completed = store.completeAgenticCheckoutAtomic({
          checkoutId,
          challengeId: targetChallengeId,
          cartRevision: claim.claimedRevision,
          amountMinor: claim.claimedAmountMinor,
          currency: claim.claimedCurrency,
          chargeId: lookup.charge.chargeId,
          processorId: "psp_b"
        });
        res.status(200).json({
          outcome: completed.createdOrder ? "COMPLETED" : "DUPLICATE_CALLBACK_IGNORED",
          agentic: await buildAgenticPayload(store, simulators, checkoutId)
        });
        return;
      }

      // If still unresolved and not found on PSP B after restart, fall through with the exact claimed revision
    }

    let resolveAttempt!: () => void;
    const attemptPromise = new Promise<void>((resolve) => {
      resolveAttempt = resolve;
    });
    inFlightAgenticAttempts.set(attemptKey, attemptPromise);
    try {
      const authResp = await callProcessorAuthorize(simulators, "psp_b", {
        idempotencyKey: claim.idempotencyKey,
        flowType: "AGENTIC_CHECKOUT",
        merchantId: callbackPayload.merchantId,
        referenceId: checkoutId,
        amountMinor: claim.claimedAmountMinor,
        currency: claim.claimedCurrency,
        cartRevision: claim.claimedRevision,
        vaultToken: `tok_agentic_${checkoutId}`,
        authProof: callbackPayload.authProof,
        authChallenge: {
          challengeId: callbackPayload.challengeId,
          merchantId: callbackPayload.merchantId,
          checkoutId: callbackPayload.checkoutId,
          cartRevision: callbackPayload.cartRevision,
          amountMinor: callbackPayload.amountMinor,
          currency: callbackPayload.currency,
          expiresAt: callbackPayload.expiresAt
        }
      });

      if (authResp.httpStatus !== 200 || !authResp.data.approved) {
        store.releaseFailedAgenticPaymentAttempt(
          checkoutId,
          targetChallengeId,
          "Processor refused authorization despite auth callback."
        );
        res.status(502).json({
          outcome: "PROCESSOR_AUTH_FAILED",
          error: "Processor refused authorization despite auth callback.",
          agentic: await buildAgenticPayload(store, simulators, checkoutId)
        });
        return;
      }

      const completed = store.completeAgenticCheckoutAtomic({
        checkoutId,
        challengeId: targetChallengeId,
        cartRevision: claim.claimedRevision,
        amountMinor: claim.claimedAmountMinor,
        currency: claim.claimedCurrency,
        chargeId: String(authResp.data.chargeId),
        processorId: "psp_b"
      });

      res.status(200).json({
        outcome: completed.createdOrder ? "COMPLETED" : "DUPLICATE_CALLBACK_IGNORED",
        agentic: await buildAgenticPayload(store, simulators, checkoutId)
      });
    } finally {
      inFlightAgenticAttempts.delete(attemptKey);
      resolveAttempt();
    }
  });

  // ===========================================================================
  // Serve Built React Production Bundle
  // ===========================================================================
  const clientDistDir = path.join(REPO_ROOT, "dist", "client");
  if (fs.existsSync(clientDistDir)) {
    app.use(express.static(clientDistDir));
    app.get("/{*splat}", (req: Request, res: Response, next) => {
      if (req.path.startsWith("/api/")) {
        next();
        return;
      }
      res.sendFile(path.join(clientDistDir, "index.html"));
    });
  }

  return app;
}

async function buildVaultPayload(
  store: PrimerWorkbenchStore,
  simulators: LocalSimulatorCluster
): Promise<VaultCutoverPayload> {
  const subscriptions = store.listVaultSubscriptions();
  const baseSummary = store.getVaultSummary(subscriptions);
  const sqliteCharges = store.listVaultRenewalCharges();

  const [pspACharges, pspBCharges] = await Promise.all([
    fetchProcessorCharges(simulators.pspAUrl, "MIT_RENEWAL"),
    fetchProcessorCharges(simulators.pspBUrl, "MIT_RENEWAL")
  ]);

  const approvedA = pspACharges.filter((c) => c.approved);
  const approvedB = pspBCharges.filter((c) => c.approved);
  const allApprovedLedger = [...approvedA, ...approvedB];

  // Cross-PSP ledger audit: NEVER allow SQLite single-row primary keys to hide a cross-PSP duplicate!
  const ledgerBySub = new Map<string, SimulatorChargeRecord[]>();
  const ledgerByIdemKey = new Map<string, SimulatorChargeRecord[]>();
  for (const ch of allApprovedLedger) {
    const subList = ledgerBySub.get(ch.referenceId) ?? [];
    subList.push(ch);
    ledgerBySub.set(ch.referenceId, subList);

    const keyList = ledgerByIdemKey.get(ch.idempotencyKey) ?? [];
    keyList.push(ch);
    ledgerByIdemKey.set(ch.idempotencyKey, keyList);
  }

  let crossPspDuplicateCount = 0;
  const duplicateSubscriptions: string[] = [];
  for (const [subId, list] of ledgerBySub.entries()) {
    if (list.length > 1) {
      crossPspDuplicateCount += list.length - 1;
      duplicateSubscriptions.push(subId);
    }
  }

  // Also detect any ledger discrepancy where an approved charge in a PSP ledger isn't matched in SQLite
  const sqliteChargedSet = new Set(
    sqliteCharges
      .filter((c) => c.status === "CHARGED" && c.chargeId)
      .map((c) => `${c.pinnedProcessorId}:${c.chargeId}`)
  );
  const ledgerChargedSet = new Set(
    allApprovedLedger.map((c) => `${c.processorId}:${c.chargeId}`)
  );
  let ledgerDiscrepancyCount = 0;
  for (const id of ledgerChargedSet) {
    if (!sqliteChargedSet.has(id)) ledgerDiscrepancyCount += 1;
  }
  for (const id of sqliteChargedSet) {
    if (!ledgerChargedSet.has(id)) ledgerDiscrepancyCount += 1;
  }

  const dupSet = new Set(duplicateSubscriptions);
  const enrichedSubscriptions = subscriptions.map((s) => {
    const ledgerCount = ledgerBySub.get(s.subscriptionId)?.length ?? 0;
    const effectiveCount = Math.max(s.chargeCount, ledgerCount);
    return {
      ...s,
      chargeCount: effectiveCount,
      duplicateChargeDetected: s.duplicateChargeDetected || dupSet.has(s.subscriptionId)
    };
  });

  const duplicateChargeCount = Math.max(baseSummary.duplicateChargeCount, crossPspDuplicateCount);

  return {
    summary: {
      ...baseSummary,
      chargesOnOldProcessor: Math.max(baseSummary.chargesOnOldProcessor, approvedA.length),
      chargesOnNewProcessor: Math.max(baseSummary.chargesOnNewProcessor, approvedB.length),
      totalSuccessfulCharges: Math.max(
        baseSummary.totalSuccessfulCharges,
        allApprovedLedger.length
      ),
      duplicateChargeCount,
      crossPspDuplicateCount,
      ledgerDiscrepancyCount
    },
    subscriptions: enrichedSubscriptions,
    importLogs: store.listVaultImportLogs(),
    processorLedgers: {
      psp_a_count: approvedA.length,
      psp_b_count: approvedB.length,
      cross_psp_duplicates: crossPspDuplicateCount,
      duplicateSubscriptions
    }
  };
}

async function buildAgenticPayload(
  store: PrimerWorkbenchStore,
  simulators: LocalSimulatorCluster,
  preferredCheckoutId: string | null
): Promise<AgenticWorkbenchPayload> {
  const checkouts = store.listAgenticCheckouts();
  const activeCheckout =
    (preferredCheckoutId
      ? checkouts.find((c) => c.checkoutId === preferredCheckoutId)
      : null) ??
    checkouts[0] ??
    null;

  const approved = (await fetchProcessorCharges(simulators.pspBUrl, "AGENTIC_CHECKOUT"))
    .filter((charge) => charge.approved);

  return {
    checkouts,
    activeCheckout,
    totalOrdersCount: store.countAgenticOrders(),
    pspBChargeCount: approved.length,
    activeCheckoutChargeCount: approved.filter(
      (charge) => charge.referenceId === activeCheckout?.checkoutId
    ).length,
    adapterViews: {
      alpha: activeCheckout ? formatAlphaResponse(activeCheckout) : null,
      beta: activeCheckout ? formatBetaResponse(activeCheckout) : null
    }
  };
}
