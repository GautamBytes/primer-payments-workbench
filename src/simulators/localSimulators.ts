import crypto from "node:crypto";
import type { Server } from "node:http";
import express from "express";
import type { IssuerCohortId, ProcessorId } from "../shared/types.js";

const LOCAL_AUTH_HMAC_SECRET = "primer-workbench-local-auth-sim-hmac-v1";

export interface SimulatorChargeRecord {
  chargeId: string;
  processorId: ProcessorId;
  idempotencyKey: string;
  flowType: "WORKFLOW_PILOT" | "WORKFLOW_PROBE" | "MIT_RENEWAL" | "AGENTIC_CHECKOUT";
  merchantId: string;
  referenceId: string;
  amountMinor: number;
  currency: string;
  approved: boolean;
  declineCode: string | null;
  vaultToken: string;
  originalNetworkTransactionId: string | null;
  cartRevision: number | null;
  createdAt: string;
}

export interface AuthChallengeState {
  challengeId: string;
  merchantId: string;
  checkoutId: string;
  cartRevision: number;
  amountMinor: number;
  currency: string;
  expiresAt: string;
  completed: boolean;
  authProof: string | null;
  createdAt: string;
}

export function signLocalAuthProof(payload: {
  challengeId: string;
  merchantId: string;
  checkoutId: string;
  cartRevision: number;
  amountMinor: number;
  currency: string;
  expiresAt: string;
}): string {
  const canonical = [
    payload.challengeId,
    payload.merchantId,
    payload.checkoutId,
    String(payload.cartRevision),
    String(payload.amountMinor),
    payload.currency,
    payload.expiresAt
  ].join("|");
  return crypto.createHmac("sha256", LOCAL_AUTH_HMAC_SECRET).update(canonical).digest("hex");
}

export function verifyLocalAuthProof(
  payload: {
    challengeId: string;
    merchantId: string;
    checkoutId: string;
    cartRevision: number;
    amountMinor: number;
    currency: string;
    expiresAt: string;
  },
  proof: string
): boolean {
  const expected = signLocalAuthProof(payload);
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(proof || "", "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export interface LocalSimulatorCluster {
  pspAUrl: string;
  pspBUrl: string;
  authSimUrl: string;
  resetAll: () => void;
  closeAll: () => Promise<void>;
}

function createProcessorApp(processorId: ProcessorId) {
  const app = express();
  app.use(express.json());

  const chargesByIdempotencyKey = new Map<string, SimulatorChargeRecord>();
  const chargeHistory: SimulatorChargeRecord[] = [];
  let seq = 0;

  const reset = () => {
    chargesByIdempotencyKey.clear();
    chargeHistory.length = 0;
    seq = 0;
  };

  app.get("/health", (_req, res) => {
    res.json({ ok: true, processorId, chargesCount: chargeHistory.length });
  });

  app.post("/reset", (_req, res) => {
    reset();
    res.json({ ok: true, processorId });
  });

  app.get("/charges", (req, res) => {
    const flowFilter = typeof req.query.flowType === "string" ? req.query.flowType : null;
    const idemFilter =
      typeof req.query.idempotencyKey === "string" ? req.query.idempotencyKey : null;
    let filtered = flowFilter
      ? chargeHistory.filter((c) => c.flowType === flowFilter)
      : chargeHistory;
    if (idemFilter) {
      filtered = filtered.filter((c) => c.idempotencyKey === idemFilter);
    }
    const approvedCharges = filtered.filter((c) => c.approved);
    res.json({
      processorId,
      flowType: flowFilter,
      totalAttempts: filtered.length,
      approvedCount: approvedCharges.length,
      charges: filtered
    });
  });

  app.get("/charges/by-idempotency/:idempotencyKey", (req, res) => {
    const key = String(req.params.idempotencyKey);
    const existing = chargesByIdempotencyKey.get(key);
    if (!existing) {
      res.status(404).json({
        found: false,
        processorId,
        idempotencyKey: key
      });
      return;
    }
    res.status(200).json({
      found: true,
      ...existing,
      status: existing.approved ? "AUTHORIZED" : "DECLINED"
    });
  });

  app.post("/authorize", (req, res) => {
    const body = (req.body ?? {}) as {
      idempotencyKey?: string;
      flowType?: SimulatorChargeRecord["flowType"];
      merchantId?: string;
      referenceId?: string;
      amountMinor?: number;
      currency?: string;
      issuerCohort?: IssuerCohortId;
      sequenceNumber?: number;
      vaultToken?: string;
      requiresNetworkTxRef?: boolean;
      originalNetworkTransactionId?: string | null;
      legacyTokenValid?: boolean;
      cartRevision?: number;
      authProof?: string | null;
      authChallenge?: {
        challengeId: string;
        merchantId: string;
        checkoutId: string;
        cartRevision: number;
        amountMinor: number;
        currency: string;
        expiresAt: string;
      } | null;
    };

    const idempotencyKey = String(body.idempotencyKey || `idem_${Date.now()}_${++seq}`);
    const existing = chargesByIdempotencyKey.get(idempotencyKey);
    if (existing) {
      res.status(200).json({
        ...existing,
        status: existing.approved ? "AUTHORIZED" : "DECLINED",
        idempotentReplay: true
      });
      return;
    }

    const flowType = body.flowType ?? "WORKFLOW_PROBE";
    const merchantId = String(body.merchantId ?? "merch_nordic_audio");
    const referenceId = String(body.referenceId ?? "ref_unknown");
    const amountMinor = Number(body.amountMinor ?? 0);
    const currency = String(body.currency ?? "EUR");
    const vaultToken = String(body.vaultToken ?? "tok_sim_opaque");
    const originalNetworkTransactionId = body.originalNetworkTransactionId ?? null;

    // 1. Agentic Checkout requires valid local auth proof bound to exact cart revision & amount
    if (flowType === "AGENTIC_CHECKOUT") {
      const chal = body.authChallenge;
      const proof = body.authProof ?? "";
      const hasValidProof =
        Boolean(chal && proof) &&
        chal!.merchantId === merchantId &&
        chal!.checkoutId === referenceId &&
        chal!.cartRevision === Number(body.cartRevision ?? -1) &&
        chal!.amountMinor === amountMinor &&
        chal!.currency === currency &&
        verifyLocalAuthProof(chal!, proof);

      if (!hasValidProof) {
        res.status(202).json({
          processorId,
          status: "SHOPPER_ACTION_REQUIRED",
          approved: false,
          requiredAction: "LOCAL_3DS_CHALLENGE",
          reason: "Shopper confirmation and local 3DS authentication required for this cart revision."
        });
        return;
      }

      seq += 1;
      const record: SimulatorChargeRecord = {
        chargeId: `chg_${processorId}_${String(seq).padStart(4, "0")}`,
        processorId,
        idempotencyKey,
        flowType,
        merchantId,
        referenceId,
        amountMinor,
        currency,
        approved: true,
        declineCode: null,
        vaultToken,
        originalNetworkTransactionId,
        cartRevision: Number(body.cartRevision ?? 1),
        createdAt: new Date().toISOString()
      };
      chargesByIdempotencyKey.set(idempotencyKey, record);
      chargeHistory.push(record);
      res.status(200).json({ ...record, status: "AUTHORIZED", idempotentReplay: false });
      return;
    }

    // 2. MIT Recurring Renewal rules
    if (flowType === "MIT_RENEWAL") {
      if (processorId === "psp_b" && body.requiresNetworkTxRef && !originalNetworkTransactionId) {
        seq += 1;
        const failed: SimulatorChargeRecord = {
          chargeId: `chg_${processorId}_${String(seq).padStart(4, "0")}`,
          processorId,
          idempotencyKey,
          flowType,
          merchantId,
          referenceId,
          amountMinor,
          currency,
          approved: false,
          declineCode: "MISSING_NETWORK_TX_REF",
          vaultToken,
          originalNetworkTransactionId: null,
          cartRevision: null,
          createdAt: new Date().toISOString()
        };
        chargesByIdempotencyKey.set(idempotencyKey, failed);
        chargeHistory.push(failed);
        res.status(422).json({ ...failed, status: "DECLINED", idempotentReplay: false });
        return;
      }

      if (processorId === "psp_a" && body.legacyTokenValid === false) {
        seq += 1;
        const failed: SimulatorChargeRecord = {
          chargeId: `chg_${processorId}_${String(seq).padStart(4, "0")}`,
          processorId,
          idempotencyKey,
          flowType,
          merchantId,
          referenceId,
          amountMinor,
          currency,
          approved: false,
          declineCode: "LEGACY_TOKEN_EXPIRED",
          vaultToken,
          originalNetworkTransactionId,
          cartRevision: null,
          createdAt: new Date().toISOString()
        };
        chargesByIdempotencyKey.set(idempotencyKey, failed);
        chargeHistory.push(failed);
        res.status(422).json({ ...failed, status: "DECLINED", idempotentReplay: false });
        return;
      }

      seq += 1;
      const record: SimulatorChargeRecord = {
        chargeId: `chg_${processorId}_${String(seq).padStart(4, "0")}`,
        processorId,
        idempotencyKey,
        flowType,
        merchantId,
        referenceId,
        amountMinor,
        currency,
        approved: true,
        declineCode: null,
        vaultToken,
        originalNetworkTransactionId,
        cartRevision: null,
        createdAt: new Date().toISOString()
      };
      chargesByIdempotencyKey.set(idempotencyKey, record);
      chargeHistory.push(record);
      res.status(200).json({ ...record, status: "AUTHORIZED", idempotentReplay: false });
      return;
    }

    // 3. Workflow Pilot / Probe deterministic issuer outcomes
    const cohort = body.issuerCohort ?? "FR_BNP_VISA";
    const sampleIndex = Number(body.sequenceNumber ?? 1);
    let approved = true;
    let declineCode: string | null = null;

    if (processorId === "psp_b") {
      // Target processor lifts FR_BNP_VISA (100%) and UK_BARCLAYS_CREDIT (100%),
      // but degrades protected issuer cohort DE_SPARKASSE_DEBIT (4/6 = 66.7%, breaching 85% floor)
      if (cohort === "DE_SPARKASSE_DEBIT" && (sampleIndex === 2 || sampleIndex === 5)) {
        approved = false;
        declineCode = "ISSUER_ROUTING_SOFT_DECLINE";
      }
    } else {
      // Baseline processor psp_a: FR_BNP_VISA ~83% (5/6), UK_BARCLAYS_CREDIT ~60% (3/5), DE_SPARKASSE_DEBIT 100% (6/6) -> 14/17 = 82.4% control
      if (cohort === "FR_BNP_VISA" && sampleIndex === 3) {
        approved = false;
        declineCode = "DO_NOT_HONOR";
      } else if (cohort === "UK_BARCLAYS_CREDIT" && (sampleIndex === 2 || sampleIndex === 5)) {
        approved = false;
        declineCode = "DO_NOT_HONOR";
      } else if (cohort === "DE_SPARKASSE_DEBIT" && sampleIndex % 15 === 0) {
        approved = false;
        declineCode = "DO_NOT_HONOR";
      }
    }

    seq += 1;
    const record: SimulatorChargeRecord = {
      chargeId: `chg_${processorId}_${String(seq).padStart(4, "0")}`,
      processorId,
      idempotencyKey,
      flowType,
      merchantId,
      referenceId,
      amountMinor,
      currency,
      approved,
      declineCode,
      vaultToken,
      originalNetworkTransactionId,
      cartRevision: null,
      createdAt: new Date().toISOString()
    };
    chargesByIdempotencyKey.set(idempotencyKey, record);
    chargeHistory.push(record);
    res.status(200).json({
      ...record,
      status: approved ? "AUTHORIZED" : "DECLINED",
      idempotentReplay: false
    });
  });

  return { app, reset };
}

function createAuthSimApp() {
  const app = express();
  app.use(express.json());

  const challenges = new Map<string, AuthChallengeState>();
  let seq = 0;

  const reset = () => {
    challenges.clear();
    seq = 0;
  };

  app.get("/health", (_req, res) => {
    res.json({ ok: true, service: "local-auth-sim", challengeCount: challenges.size });
  });

  app.post("/reset", (_req, res) => {
    reset();
    res.json({ ok: true });
  });

  app.post("/challenges", (req, res) => {
    const body = (req.body ?? {}) as {
      merchantId: string;
      checkoutId: string;
      cartRevision: number;
      amountMinor: number;
      currency: string;
      ttlSeconds?: number;
      expiresAtOverride?: string;
    };
    seq += 1;
    const challengeId = `chal_${body.checkoutId}_r${body.cartRevision}_${String(seq).padStart(3, "0")}`;
    const ttlSeconds = Number(body.ttlSeconds ?? 300);
    const expiresAt =
      body.expiresAtOverride || new Date(Date.now() + ttlSeconds * 1000).toISOString();

    const state: AuthChallengeState = {
      challengeId,
      merchantId: body.merchantId,
      checkoutId: body.checkoutId,
      cartRevision: Number(body.cartRevision),
      amountMinor: Number(body.amountMinor),
      currency: body.currency,
      expiresAt,
      completed: false,
      authProof: null,
      createdAt: new Date().toISOString()
    };
    challenges.set(challengeId, state);
    res.status(201).json(state);
  });

  app.get("/challenges/:challengeId", (req, res) => {
    const state = challenges.get(String(req.params.challengeId));
    if (!state) {
      res.status(404).json({ error: "Challenge not found." });
      return;
    }
    res.json(state);
  });

  app.post("/challenges/:challengeId/complete", (req, res) => {
    const state = challenges.get(String(req.params.challengeId));
    if (!state) {
      res.status(404).json({ error: "Challenge not found." });
      return;
    }
    state.completed = true;
    state.authProof = signLocalAuthProof({
      challengeId: state.challengeId,
      merchantId: state.merchantId,
      checkoutId: state.checkoutId,
      cartRevision: state.cartRevision,
      amountMinor: state.amountMinor,
      currency: state.currency,
      expiresAt: state.expiresAt
    });
    res.json({
      challengeId: state.challengeId,
      merchantId: state.merchantId,
      checkoutId: state.checkoutId,
      cartRevision: state.cartRevision,
      amountMinor: state.amountMinor,
      currency: state.currency,
      expiresAt: state.expiresAt,
      authProof: state.authProof
    });
  });

  return { app, reset };
}

function listenLoopback(app: express.Express, port: number): Promise<{ server: Server; url: string }> {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr !== "object") {
        reject(new Error("Failed to bind loopback port."));
        return;
      }
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
    server.once("error", reject);
  });
}

export async function startLocalSimulatorCluster(options?: {
  pspAPort?: number;
  pspBPort?: number;
  authSimPort?: number;
}): Promise<LocalSimulatorCluster> {
  const pspA = createProcessorApp("psp_a");
  const pspB = createProcessorApp("psp_b");
  const authSim = createAuthSimApp();

  const [aBound, bBound, authBound] = await Promise.all([
    listenLoopback(pspA.app, options?.pspAPort ?? 0),
    listenLoopback(pspB.app, options?.pspBPort ?? 0),
    listenLoopback(authSim.app, options?.authSimPort ?? 0)
  ]);

  return {
    pspAUrl: aBound.url,
    pspBUrl: bBound.url,
    authSimUrl: authBound.url,
    resetAll: () => {
      pspA.reset();
      pspB.reset();
      authSim.reset();
    },
    closeAll: async () => {
      await Promise.all([
        new Promise<void>((resolve) => aBound.server.close(() => resolve())),
        new Promise<void>((resolve) => bBound.server.close(() => resolve())),
        new Promise<void>((resolve) => authBound.server.close(() => resolve()))
      ]);
    }
  };
}
