import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app.js";
import { PrimerWorkbenchStore } from "../src/server/db.js";
import { assignStableBucket } from "../src/server/seedData.js";
import {
  startLocalSimulatorCluster,
  type LocalSimulatorCluster
} from "../src/simulators/localSimulators.js";

async function startTestWorkbench(dbPath: string, simulators: LocalSimulatorCluster) {
  const store = new PrimerWorkbenchStore(dbPath);
  const app = createApp(store, simulators);
  let baseUrl = "";
  const server = await new Promise<Server>((resolve) => {
    const srv = app.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        baseUrl = `http://127.0.0.1:${addr.port}`;
      }
      resolve(srv);
    });
  });

  return {
    store,
    server,
    baseUrl,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    }
  };
}

async function approvedChargesForRef(
  processorUrl: string,
  flowType: string,
  referenceId: string
): Promise<Array<Record<string, unknown>>> {
  const res = await fetch(`${processorUrl}/charges?flowType=${encodeURIComponent(flowType)}`);
  const data = (await res.json()) as { charges: Array<Record<string, unknown>> };
  return data.charges.filter((c) => Boolean(c.approved) && c.referenceId === referenceId);
}

/**
 * Deterministically pauses a single matching outbound simulator fetch either BEFORE sending
 * (`stage: "before"`) or AFTER receiving the simulator's HTTP response (`stage: "after"`).
 */
function interceptNextFetch(
  match: (url: string, init?: RequestInit) => boolean,
  stage: "before" | "after" = "after"
) {
  const originalFetch = globalThis.fetch;
  let resolveArrived!: () => void;
  const arrivedPromise = new Promise<void>((resolve) => {
    resolveArrived = resolve;
  });
  let resolveResume!: () => void;
  const resumePromise = new Promise<void>((resolve) => {
    resolveResume = resolve;
  });
  let intercepted = false;

  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (!intercepted && match(url, init)) {
      intercepted = true;
      if (stage === "before") {
        resolveArrived();
        await resumePromise;
        return originalFetch(input, init);
      }
      const response = await originalFetch(input, init);
      resolveArrived();
      await resumePromise;
      return response;
    }
    return originalFetch(input, init);
  };

  return {
    arrived: () =>
      Promise.race([
        arrivedPromise,
        new Promise<never>((_, reject) => {
          const timer = setTimeout(
            () => reject(new Error("Expected intercepted simulator call never arrived")),
            8000
          );
          timer.unref();
        })
      ]),
    release: () => {
      resolveResume();
      globalThis.fetch = originalFetch;
    }
  };
}

describe("Primer Payments Workbench — Backend, Simulators & State Machine Suite", () => {
  let tmpDir: string;
  let dbPath: string;
  let simulators: LocalSimulatorCluster;
  let wb: Awaited<ReturnType<typeof startTestWorkbench>>;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "primer-wb-test-"));
    dbPath = path.join(tmpDir, "workbench.sqlite");
    simulators = await startLocalSimulatorCluster();
    wb = await startTestWorkbench(dbPath, simulators);
  });

  afterEach(async () => {
    await wb.close();
    await simulators.closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("1. Workflow Release Review", () => {
    it("keeps diagnostic probes and earlier releases out of each fixed sample", async () => {
      const post = async (path: string) => {
        const res = await fetch(wb.baseUrl + "/api/workflow/" + path, { method: "POST" });
        expect(res.ok).toBe(true);
        return res.json();
      };
      await post("approve");
      for (let n = 0; n < 2; n++) {
        await post("rollout/launch");
        if (n === 1) await post("payment/probe");
        const { workflow } = await post("rollout/run-pilot");
        expect(workflow.rollout).toMatchObject({
          pilotTotal: 24, pilotApproved: 22, controlTotal: 17, controlApproved: 14,
          breach: { cohort: "DE_SPARKASSE_DEBIT", denominator: 6, numerator: 4 }
        });
      }
    });

    it("pauses on the overall floor even when the protected group passes", async () => {
      const post = (path: string, body: object = {}) =>
        fetch(wb.baseUrl + "/api/workflow/" + path, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
        });
      await post("draft/edit", { protectedCohortMinAuthRate: 0.50, overallMinAuthRate: 0.95 });
      const { approval } = await (await post("approve")).json();
      await post("rollout/launch", { approvalId: approval.approvalId });
      const { workflow } = await (await post("rollout/run-pilot")).json();
      expect(workflow.rollout.status).toBe("PAUSED_GUARDRAIL_BREACH");
      expect(workflow.rollout.breach).toMatchObject({
        cohort: "OVERALL", numerator: 22, denominator: 24, threshold: 0.95
      });
      expect(workflow.rollout.nextTrafficRouteVersion).toBe("wf_v1");
    });

    it("labels untried issuer cohort Insufficient evidence and blocks stale approval after draft edit", async () => {
      const initial = await (await fetch(`${wb.baseUrl}/api/workflow`)).json();
      expect(initial.replay.totalTransactions).toBe(60);
      expect(initial.replay.routingChangesCount).toBe(50);

      const deCohort = initial.replay.cohorts.find(
        (c: { cohort: string }) => c.cohort === "DE_SPARKASSE_DEBIT"
      );
      expect(deCohort.evidenceStatus).toBe("INSUFFICIENT_EVIDENCE");
      expect(deCohort.proposedObservedTotal).toBe(0);

      // Stable deterministic bucket assignment
      expect(assignStableBucket("pay_alpha_1", "salt_1", 25)).toBe(
        assignStableBucket("pay_alpha_1", "salt_1", 25)
      );

      // Approve draft rev 1
      const approveRes = await fetch(`${wb.baseUrl}/api/workflow/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}"
      });
      expect(approveRes.status).toBe(201);
      const { approval } = await approveRes.json();
      expect(approval.approvedDraftRevision).toBe(1);

      // Edit draft after approval -> bumps to rev 2
      const editRes = await fetch(`${wb.baseUrl}/api/workflow/draft/edit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pilotPercent: 35 })
      });
      expect(editRes.status).toBe(200);
      const edited = await editRes.json();
      expect(edited.draft.draftRevision).toBe(2);

      // Old approval CANNOT launch the edited draft
      const staleLaunch = await fetch(`${wb.baseUrl}/api/workflow/rollout/launch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approvalId: approval.approvalId })
      });
      expect(staleLaunch.status).toBe(409);
      const staleErr = await staleLaunch.json();
      expect(staleErr.errorCode).toBe("APPROVAL_STALE_FOR_DRAFT");
    });

    it("pauses rollout on protected cohort breach despite positive headline, retains the earlier authorization, and survives server restart", async () => {
      // Approve rev 1 and launch
      const appr = await (
        await fetch(`${wb.baseUrl}/api/workflow/approve`, { method: "POST", body: "{}" })
      ).json();
      const launchRes = await fetch(`${wb.baseUrl}/api/workflow/rollout/launch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approvalId: appr.approval.approvalId })
      });
      expect(launchRes.status).toBe(201);

      // Run simulated pilot against real loopback PSP A & PSP B
      const pilotRes = await fetch(`${wb.baseUrl}/api/workflow/rollout/run-pilot`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}"
      });
      expect(pilotRes.status).toBe(200);
      const { workflow } = await pilotRes.json();
      const rollout = workflow.rollout;

      expect(rollout.status).toBe("PAUSED_GUARDRAIL_BREACH");
      // Headline overall pilot auth improved (22/24 = 91.7%)
      expect(rollout.pilotApproved / rollout.pilotTotal).toBeGreaterThan(0.9);
      // Protected cohort breached (4/6 = 66.7% < 85%)
      expect(rollout.breach.cohort).toBe("DE_SPARKASSE_DEBIT");
      expect(rollout.breach.numerator).toBe(4);
      expect(rollout.breach.denominator).toBe(6);
      expect(rollout.breach.threshold).toBe(0.85);
      expect(rollout.breach.routingVersion).toBe("wf_v2");
      // Previously authorized payment remains attached to wf_v2
      expect(rollout.inFlightPayment.routingVersion).toBe("wf_v2");
      expect(rollout.inFlightPayment.processorId).toBe("psp_b");

      // RESTART-AND-REPLAY CHECK: close workbench & SQLite, reopen against same DB file
      await wb.close();
      wb = await startTestWorkbench(dbPath, simulators);

      const afterRestart = await (await fetch(`${wb.baseUrl}/api/workflow`)).json();
      expect(afterRestart.rollout.status).toBe("PAUSED_GUARDRAIL_BREACH");
      expect(afterRestart.rollout.breach.numerator).toBe(4);
      expect(afterRestart.rollout.breach.denominator).toBe(6);
      expect(afterRestart.rollout.nextTrafficRouteVersion).toBe("wf_v1");

      // Next eligible synthetic payment after restart MUST route back to approved baseline wf_v1 -> psp_a
      const probeRes = await fetch(`${wb.baseUrl}/api/workflow/payment/probe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cohort: "DE_SPARKASSE_DEBIT" })
      });
      expect(probeRes.status).toBe(200);
      const { probe } = await probeRes.json();
      expect(probe.routingVersion).toBe("wf_v1");
      expect(probe.processorId).toBe("psp_a");
    });

    it("pins running rollout to its immutable approved snapshot even if draft is edited to 50% floor before pilot runs", async () => {
      // 1. Approve rev 1 (85% floor, 25% pilot) and launch rollout
      const appr1 = await (
        await fetch(`${wb.baseUrl}/api/workflow/approve`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}"
        })
      ).json();
      const launch1 = await fetch(`${wb.baseUrl}/api/workflow/rollout/launch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approvalId: appr1.approval.approvalId })
      });
      expect(launch1.status).toBe(201);
      const launch1Data = await launch1.json();
      expect(launch1Data.workflow.rollout.snapshot.rolloutPolicy.protectedCohortMinAuthRate).toBe(0.85);
      expect(launch1Data.workflow.rollout.draftRevision).toBe(1);

      // 2. Edit draft AFTER launch to lower protected floor to 50% and change pilot to 35%
      const editRes = await fetch(`${wb.baseUrl}/api/workflow/draft/edit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ protectedCohortMinAuthRate: 0.5, pilotPercent: 35 })
      });
      expect(editRes.status).toBe(200);
      const edited = await editRes.json();
      expect(edited.draft.draftRevision).toBe(2);
      expect(edited.draft.rolloutPolicy.protectedCohortMinAuthRate).toBe(0.5);

      // 3. Run pilot on the running rev 1 rollout -> MUST enforce frozen 85% floor & pause at 4/6 (66.7%)!
      const pilotRes = await fetch(`${wb.baseUrl}/api/workflow/rollout/run-pilot`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}"
      });
      expect(pilotRes.status).toBe(200);
      const pilotData = await pilotRes.json();
      const rollout = pilotData.workflow.rollout;

      expect(rollout.status).toBe("PAUSED_GUARDRAIL_BREACH");
      expect(rollout.draftRevision).toBe(1);
      expect(rollout.snapshot.rolloutPolicy.protectedCohortMinAuthRate).toBe(0.85);
      expect(rollout.snapshot.rolloutPolicy.pilotPercent).toBe(25);
      expect(rollout.breach.cohort).toBe("DE_SPARKASSE_DEBIT");
      expect(rollout.breach.numerator).toBe(4);
      expect(rollout.breach.denominator).toBe(6);
      expect(rollout.breach.threshold).toBe(0.85);
      const protectedRow = rollout.cohorts.find(
        (c: { cohort: string }) => c.cohort === "DE_SPARKASSE_DEBIT"
      );
      expect(protectedRow.breached).toBe(true);

      // 4. Subsequent eligible traffic returns strictly to approved baseline wf_v1 -> psp_a
      const probeRes = await fetch(`${wb.baseUrl}/api/workflow/payment/probe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cohort: "DE_SPARKASSE_DEBIT" })
      });
      const { probe } = await probeRes.json();
      expect(probe.routingVersion).toBe("wf_v1");
      expect(probe.processorId).toBe("psp_a");

      // 5. Later edit only takes effect if explicitly approved and launched as a NEW rollout
      const appr2 = await (
        await fetch(`${wb.baseUrl}/api/workflow/approve`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}"
        })
      ).json();
      expect(appr2.approval.approvedDraftRevision).toBe(2);

      const launch2 = await fetch(`${wb.baseUrl}/api/workflow/rollout/launch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approvalId: appr2.approval.approvalId })
      });
      expect(launch2.status).toBe(201);
      const pilot2 = await (
        await fetch(`${wb.baseUrl}/api/workflow/rollout/run-pilot`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}"
        })
      ).json();
      expect(pilot2.workflow.rollout.draftRevision).toBe(2);
      expect(pilot2.workflow.rollout.snapshot.rolloutPolicy.protectedCohortMinAuthRate).toBe(0.5);
      expect(pilot2.workflow.rollout.status).toBe("RUNNING");
    });
  });

  describe("2. Vault Cutover Readiness", () => {
    it("separates 98% imported from ready-to-renew, runs staged renewals across both PSPs, resists replay/older manifests, and prevents duplicate charges", async () => {
      const initial = await (await fetch(`${wb.baseUrl}/api/vault`)).json();
      expect(initial.summary.importedPct).toBe(98);
      expect(initial.summary.importedCount).toBe(49);
      expect(initial.summary.readyToRenewNewCount).toBe(36);
      expect(initial.summary.blockedDueTomorrowCount).toBe(8);
      expect(initial.summary.needsReviewCount).toBe(5);

      // Cut over ONLY the 36 eligible subscriptions
      const cut1 = await (
        await fetch(`${wb.baseUrl}/api/vault/cutover`, { method: "POST" })
      ).json();
      expect(cut1.movedCount).toBe(36);
      expect(cut1.vault.summary.cutOverCount).toBe(36);

      // Run Wave 1 renewals: 6 cut-over on psp_b + 4 blocked kept safely on psp_a + 5 held in review
      const wave1 = await (
        await fetch(`${wb.baseUrl}/api/vault/renewals/run`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ wave: "TOMORROW_WAVE_1" })
        })
      ).json();
      expect(wave1.runSummary.chargedNew).toBe(6);
      expect(wave1.runSummary.chargedOld).toBe(4);
      expect(wave1.runSummary.heldForReview).toBe(5);

      // Ingest corrected manifest v2 -> advances ONLY the 8 missing-ref subscriptions
      const impV2 = await (
        await fetch(`${wb.baseUrl}/api/vault/manifests/import`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ preset: "corrected_v2" })
        })
      ).json();
      expect(impV2.importLog.appliedCount).toBe(8);
      expect(impV2.vault.summary.blockedDueTomorrowCount).toBe(0);
      expect(impV2.vault.summary.readyToRenewNewCount).toBe(44);

      // Replaying corrected manifest v2 is idempotent (0 applied, 8 unchanged)
      const replayV2 = await (
        await fetch(`${wb.baseUrl}/api/vault/manifests/import`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ preset: "corrected_v2" })
        })
      ).json();
      expect(replayV2.importLog.appliedCount).toBe(0);
      expect(replayV2.importLog.unchangedCount).toBe(8);

      // Older manifest v1 NEVER overwrites newer verified v2 mappings
      const staleV1 = await (
        await fetch(`${wb.baseUrl}/api/vault/manifests/import`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ preset: "stale_v1" })
        })
      ).json();
      expect(staleV1.importLog.appliedCount).toBe(0);
      expect(staleV1.importLog.skippedOlderCount).toBe(8);
      expect(staleV1.vault.summary.blockedDueTomorrowCount).toBe(0);

      // Cut over newly eligible 8 subscriptions
      const cut2 = await (
        await fetch(`${wb.baseUrl}/api/vault/cutover`, { method: "POST" })
      ).json();
      expect(cut2.movedCount).toBe(8);
      expect(cut2.vault.summary.cutOverCount).toBe(44);

      // Run ALL tomorrow renewals twice -> Wave 2 (4) charges on psp_b, Wave 1 (10) skipped idempotently, zero duplicates!
      const allRun1 = await (
        await fetch(`${wb.baseUrl}/api/vault/renewals/run`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ wave: "ALL_TOMORROW" })
        })
      ).json();
      expect(allRun1.runSummary.chargedNew).toBe(4);
      expect(allRun1.runSummary.chargedOld).toBe(0);
      expect(allRun1.runSummary.idempotentSkipped).toBe(10);

      const allRun2 = await (
        await fetch(`${wb.baseUrl}/api/vault/renewals/run`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ wave: "ALL_TOMORROW" })
        })
      ).json();
      expect(allRun2.runSummary.chargedNew).toBe(0);
      expect(allRun2.runSummary.chargedOld).toBe(0);
      expect(allRun2.runSummary.idempotentSkipped).toBe(14);
      expect(allRun2.vault.summary.duplicateChargeCount).toBe(0);
      expect(allRun2.vault.summary.totalSuccessfulCharges).toBe(14);

      // Verify independent loopback PSP ledgers match exactly (4 on psp_a, 10 on psp_b)
      expect(allRun2.vault.processorLedgers.psp_a_count).toBe(4);
      expect(allRun2.vault.processorLedgers.psp_b_count).toBe(10);

      // Unrelated subscription sub_050 stays unimported on psp_a; review cases stay in REVIEW_HOLD
      const sub50 = allRun2.vault.subscriptions.find(
        (s: { subscriptionId: string }) => s.subscriptionId === "sub_050"
      );
      expect(sub50.status).toBe("NOT_IMPORTED_KEEP_OLD");
      expect(sub50.activeRoute).toBe("psp_a");
    });

    it("prevents cross-PSP double charging when old PSP response is delayed across manifest v2, cutover, and overlapping renewal rerun", async () => {
      await fetch(`${wb.baseUrl}/api/vault/cutover`, { method: "POST" });

      // Hold the psp_a HTTP response for sub_037 AFTER psp_a has already approved the €24 charge
      const heldOldPsp = interceptNextFetch(
        (url, init) =>
          url === `${simulators.pspAUrl}/authorize` &&
          typeof init?.body === "string" &&
          JSON.parse(init.body).referenceId === "sub_037",
        "after"
      );

      let firstRenewalPromise: Promise<Response>;
      let secondRenewalData: Record<string, unknown>;
      try {
        firstRenewalPromise = fetch(`${wb.baseUrl}/api/vault/renewals/run`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ wave: "TOMORROW_WAVE_1" })
        });
        await heldOldPsp.arrived();

        // While firstRenewal is pending on psp_a response: import v2, cut over, and rerun Wave 1!
        await fetch(`${wb.baseUrl}/api/vault/manifests/import`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ preset: "corrected_v2" })
        });
        const cutRes = await (
          await fetch(`${wb.baseUrl}/api/vault/cutover`, { method: "POST" })
        ).json();
        expect(cutRes.reconciledCount).toBeGreaterThanOrEqual(1);

        secondRenewalData = await (
          await fetch(`${wb.baseUrl}/api/vault/renewals/run`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ wave: "TOMORROW_WAVE_1" })
          })
        ).json();
      } finally {
        heldOldPsp.release();
      }

      const firstRenewalRes = await firstRenewalPromise;
      expect(firstRenewalRes.status).toBe(200);
      expect(secondRenewalData).toBeTruthy();

      // Assert strictly ONE approved €24 charge for sub_037 across BOTH independent simulator ledgers
      const oldCharges = await approvedChargesForRef(simulators.pspAUrl, "MIT_RENEWAL", "sub_037");
      const newCharges = await approvedChargesForRef(simulators.pspBUrl, "MIT_RENEWAL", "sub_037");
      expect(oldCharges.length).toBe(1);
      expect(newCharges.length).toBe(0);
      expect(oldCharges.length + newCharges.length).toBe(1);

      // Verify matching SQLite state & zero duplicates/discrepancies
      const vault = await (await fetch(`${wb.baseUrl}/api/vault`)).json();
      const sub37 = vault.subscriptions.find(
        (s: { subscriptionId: string }) => s.subscriptionId === "sub_037"
      );
      expect(sub37.lastChargeProcessor).toBe("psp_a");
      expect(sub37.lastChargeId).toBe(oldCharges[0].chargeId);
      expect(sub37.lastChargeStatus).toBe("CHARGED");
      expect(sub37.chargeCount).toBe(1);
      expect(sub37.duplicateChargeDetected).toBe(false);
      expect(vault.summary.duplicateChargeCount).toBe(0);
      expect(vault.summary.crossPspDuplicateCount).toBe(0);
      expect(vault.summary.ledgerDiscrepancyCount).toBe(0);
      expect(vault.processorLedgers.psp_a_count + vault.processorLedgers.psp_b_count).toBe(10);
    });

    it("pins route while old PSP call has not yet reached processor, reconciles after app restart, and never hides a cross-PSP duplicate", async () => {
      // Part A: Hold BEFORE request hits psp_a -> cutover must defer sub_037 and rerun must NOT hit psp_b
      await fetch(`${wb.baseUrl}/api/vault/cutover`, { method: "POST" });
      const heldBeforeSend = interceptNextFetch(
        (url, init) =>
          url === `${simulators.pspAUrl}/authorize` &&
          typeof init?.body === "string" &&
          JSON.parse(init.body).referenceId === "sub_037",
        "before"
      );

      let firstRun: Promise<Response>;
      try {
        firstRun = fetch(`${wb.baseUrl}/api/vault/renewals/run`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ wave: "TOMORROW_WAVE_1" })
        });
        await heldBeforeSend.arrived();

        await fetch(`${wb.baseUrl}/api/vault/manifests/import`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ preset: "corrected_v2" })
        });
        const cutDeferred = await (
          await fetch(`${wb.baseUrl}/api/vault/cutover`, { method: "POST" })
        ).json();
        expect(cutDeferred.deferredPendingCount).toBe(1);

        const overlapRun = await (
          await fetch(`${wb.baseUrl}/api/vault/renewals/run`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ wave: "TOMORROW_WAVE_1" })
          })
        ).json();
        expect(overlapRun.runSummary.pendingSkipped).toBe(1);
      } finally {
        heldBeforeSend.release();
      }
      await firstRun;

      expect((await approvedChargesForRef(simulators.pspAUrl, "MIT_RENEWAL", "sub_037")).length).toBe(1);
      expect((await approvedChargesForRef(simulators.pspBUrl, "MIT_RENEWAL", "sub_037")).length).toBe(0);

      // Part B: Restart recovery — simulate crash after psp_a approved sub_041 before SQLite finalized
      await fetch(`${wb.baseUrl}/api/reset`, { method: "POST" });
      await fetch(`${wb.baseUrl}/api/vault/cutover`, { method: "POST" });

      const reserved = wb.store.reserveRenewalAttempt("sub_041");
      expect(reserved.action).toBe("RESERVED");
      if (reserved.action !== "RESERVED") throw new Error("Expected reservation");
      expect(reserved.reservation.pinnedProcessorId).toBe("psp_a");

      // Old PSP approves before app crashes (SQLite still has PENDING)
      const directOldAuth = await fetch(`${simulators.pspAUrl}/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          idempotencyKey: reserved.reservation.idempotencyKey,
          flowType: "MIT_RENEWAL",
          merchantId: "merch_nordic_audio",
          referenceId: "sub_041",
          amountMinor: reserved.reservation.amountMinor,
          currency: reserved.reservation.currency,
          vaultToken: reserved.reservation.vaultToken,
          requiresNetworkTxRef: true,
          originalNetworkTransactionId: null,
          legacyTokenValid: true
        })
      });
      const directOldData = (await directOldAuth.json()) as { chargeId: string; approved: boolean };
      expect(directOldData.approved).toBe(true);

      // Restart server on same SQLite DB + same simulators
      await wb.close();
      wb = await startTestWorkbench(dbPath, simulators);

      await fetch(`${wb.baseUrl}/api/vault/manifests/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ preset: "corrected_v2" })
      });
      const afterRestartCut = await (
        await fetch(`${wb.baseUrl}/api/vault/cutover`, { method: "POST" })
      ).json();
      expect(afterRestartCut.reconciledCount).toBe(1);

      await fetch(`${wb.baseUrl}/api/vault/renewals/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ wave: "TOMORROW_WAVE_2" })
      });

      const sub41Old = await approvedChargesForRef(simulators.pspAUrl, "MIT_RENEWAL", "sub_041");
      const sub41New = await approvedChargesForRef(simulators.pspBUrl, "MIT_RENEWAL", "sub_041");
      expect(sub41Old.length).toBe(1);
      expect(sub41New.length).toBe(0);

      const vaultAfterRestart = await (await fetch(`${wb.baseUrl}/api/vault`)).json();
      const sub41Row = vaultAfterRestart.subscriptions.find(
        (s: { subscriptionId: string }) => s.subscriptionId === "sub_041"
      );
      expect(sub41Row.lastChargeProcessor).toBe("psp_a");
      expect(sub41Row.lastChargeId).toBe(directOldData.chargeId);
      expect(vaultAfterRestart.summary.duplicateChargeCount).toBe(0);

      // Part C: Cross-PSP duplicate visibility — inject an unauthorized direct charge on psp_b
      // for sub_041 and verify dashboard reports it loudly instead of hiding it behind SQLite PK
      await fetch(`${simulators.pspBUrl}/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          idempotencyKey: reserved.reservation.idempotencyKey,
          flowType: "MIT_RENEWAL",
          merchantId: "merch_nordic_audio",
          referenceId: "sub_041",
          amountMinor: reserved.reservation.amountMinor,
          currency: reserved.reservation.currency,
          vaultToken: reserved.reservation.vaultToken,
          requiresNetworkTxRef: true,
          originalNetworkTransactionId: "ntid_visa_2026_corr_0041",
          legacyTokenValid: true
        })
      });
      const vaultWithInjectedDup = await (await fetch(`${wb.baseUrl}/api/vault`)).json();
      expect(vaultWithInjectedDup.summary.duplicateChargeCount).toBe(1);
      expect(vaultWithInjectedDup.summary.crossPspDuplicateCount).toBe(1);
      expect(vaultWithInjectedDup.processorLedgers.duplicateSubscriptions).toContain("sub_041");
      const dupRow = vaultWithInjectedDup.subscriptions.find(
        (s: { subscriptionId: string }) => s.subscriptionId === "sub_041"
      );
      expect(dupRow.duplicateChargeDetected).toBe(true);
      expect(dupRow.chargeCount).toBe(2);
    });
  });

  describe("3. Agentic Checkout Handoff", () => {
    it("normalizes both adapters, blocks stale cart callback, completes once under duplicate/OOO/retry, handles expiry, and matches across adapters", async () => {
      // Start checkout via Mock Adapter A (Alpha — snake_case)
      const startRes = await fetch(`${wb.baseUrl}/api/adapters/alpha/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          protocol: "mock_alpha_v1",
          agent_ref: "agent_alpha_test",
          intent_id: "intent_e2e_001",
          currency_code: "EUR",
          line_items: [
            { sku: "nca_studio_annual", title: "Studio Annual", qty: 1, unit_price_minor: 14900 }
          ]
        })
      });
      expect(startRes.status).toBe(201);
      const started = await startRes.json();
      const checkoutId = started.adapterPayload.session_id;
      const origChallengeId = started.adapterPayload.active_challenge_id;
      expect(started.adapterPayload.handoff_state).toBe("AWAITING_SHOPPER_ACTION");

      // Change cart while original challenge is open (rev 1 €149 -> rev 2 €229)
      const updateRes = await fetch(
        `${wb.baseUrl}/api/agentic/checkouts/${checkoutId}/cart-update`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }
      );
      expect(updateRes.status).toBe(200);

      // Original rev 1 callback arrives -> rejected with 409, order stays uncharged (0 charges, 0 orders)
      const staleCbRes = await fetch(
        `${wb.baseUrl}/api/agentic/checkouts/${checkoutId}/deliver-callback`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ challengeId: origChallengeId })
        }
      );
      expect(staleCbRes.status).toBe(409);
      const staleCb = await staleCbRes.json();
      expect(staleCb.outcome).toBe("CALLBACK_REJECTED_CART_MISMATCH");
      expect(staleCb.agentic.activeCheckout.status).toBe("AWAITING_FRESH_CONFIRMATION");
      expect(staleCb.agentic.totalOrdersCount).toBe(0);
      expect(staleCb.agentic.pspBChargeCount).toBe(0);

      // Confirm updated cart & complete fresh rev 2 auth callback
      const freshRes = await fetch(
        `${wb.baseUrl}/api/agentic/checkouts/${checkoutId}/confirm-fresh`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }
      );
      const { challengeId: freshChallengeId } = await freshRes.json();

      const completeRes = await fetch(
        `${wb.baseUrl}/api/agentic/checkouts/${checkoutId}/deliver-callback`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ challengeId: freshChallengeId })
        }
      );
      expect(completeRes.status).toBe(200);
      const completed = await completeRes.json();
      expect(completed.outcome).toBe("COMPLETED");
      expect(completed.agentic.totalOrdersCount).toBe(1);
      expect(completed.agentic.pspBChargeCount).toBe(1);
      const orderId = completed.agentic.activeCheckout.order.orderId;
      const chargeId = completed.agentic.activeCheckout.order.chargeId;

      // Deliver DUPLICATE rev 2 callback -> idempotent, still 1 order & 1 charge
      const dupCb = await (
        await fetch(`${wb.baseUrl}/api/agentic/checkouts/${checkoutId}/deliver-callback`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ challengeId: freshChallengeId })
        })
      ).json();
      expect(dupCb.outcome).toBe("DUPLICATE_CALLBACK_IGNORED");
      expect(dupCb.agentic.totalOrdersCount).toBe(1);
      expect(dupCb.agentic.pspBChargeCount).toBe(1);

      // Deliver OUT-OF-ORDER old rev 1 callback after completion -> ignored, still COMPLETED
      const oooCb = await (
        await fetch(`${wb.baseUrl}/api/agentic/checkouts/${checkoutId}/deliver-callback`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ challengeId: origChallengeId })
        })
      ).json();
      expect(oooCb.outcome).toBe("IGNORED_OUT_OF_ORDER_CALLBACK");
      expect(oooCb.agentic.activeCheckout.status).toBe("COMPLETED");

      // Agent RETRY with same intent_id returns existing completed order (zero extra charges/orders)
      const retryRes = await fetch(`${wb.baseUrl}/api/adapters/alpha/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          protocol: "mock_alpha_v1",
          agent_ref: "agent_alpha_test",
          intent_id: "intent_e2e_001"
        })
      });
      const retried = await retryRes.json();
      expect(retried.replayed).toBe(true);
      expect(retried.adapterPayload.order_ref).toBe(orderId);
      expect(retried.adapterPayload.payment_ref).toBe(chargeId);

      // Retrieve same final checkout through BOTH Mock Adapter A and Mock Adapter B
      const alphaGet = await (
        await fetch(`${wb.baseUrl}/api/adapters/alpha/sessions/${checkoutId}`)
      ).json();
      const betaGet = await (
        await fetch(`${wb.baseUrl}/api/adapters/beta/checkouts/${checkoutId}`)
      ).json();
      expect(alphaGet.handoff_state).toBe("COMPLETED");
      expect(alphaGet.order_ref).toBe(orderId);
      expect(alphaGet.payment_ref).toBe(chargeId);
      expect(betaGet.lifecycleStatus).toBe("COMPLETED");
      expect(betaGet.fulfillment.orderId).toBe(orderId);
      expect(betaGet.fulfillment.chargeId).toBe(chargeId);

      // Expired handoff via Mock Adapter B (camelCase) -> 410, zero charges & zero new orders
      const betaStart = await (
        await fetch(`${wb.baseUrl}/api/adapters/beta/checkouts`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            spec: "mock_beta_v2",
            idempotencyToken: "beta_expired_001",
            actor: { agentId: "agent_beta_test" }
          })
        })
      ).json();
      const expiredChkId = betaStart.adapterPayload.checkoutId;
      await fetch(`${wb.baseUrl}/api/agentic/checkouts/${expiredChkId}/expire`, {
        method: "POST"
      });
      const expiredCbRes = await fetch(
        `${wb.baseUrl}/api/agentic/checkouts/${expiredChkId}/deliver-callback`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }
      );
      expect(expiredCbRes.status).toBe(410);
      const expiredData = await expiredCbRes.json();
      expect(expiredData.outcome).toBe("CALLBACK_REJECTED_EXPIRED");
      expect(expiredData.agentic.totalOrdersCount).toBe(1);
      expect(expiredData.agentic.pspBChargeCount).toBe(1);
      expect(expiredData.agentic.activeCheckoutChargeCount).toBe(0);
    });

    it("blocks stale callback with zero charges when cart edit wins during pending auth response (Ordering 1)", async () => {
      const started = await (
        await fetch(`${wb.baseUrl}/api/adapters/alpha/sessions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            protocol: "mock_alpha_v1",
            agent_ref: "agent_overlap_ord1",
            intent_id: "intent_overlap_ord1",
            currency_code: "EUR",
            line_items: [{ sku: "studio_annual", title: "Studio Annual", qty: 1, unit_price_minor: 14900 }]
          })
        })
      ).json();
      const checkoutId = started.adapterPayload.session_id;
      const origChallengeId = started.adapterPayload.active_challenge_id;

      // Hold auth_sim response while shopper edits cart from €149 (rev 1) to €229 (rev 2)
      const heldAuth = interceptNextFetch(
        (url) => url === `${simulators.authSimUrl}/challenges/${origChallengeId}/complete`,
        "after"
      );

      let callbackPromise: Promise<Response>;
      let cartEditRes: Response;
      try {
        callbackPromise = fetch(`${wb.baseUrl}/api/agentic/checkouts/${checkoutId}/deliver-callback`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ challengeId: origChallengeId })
        });
        await heldAuth.arrived();

        cartEditRes = await fetch(`${wb.baseUrl}/api/agentic/checkouts/${checkoutId}/cart-update`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}"
        });
      } finally {
        heldAuth.release();
      }

      expect(cartEditRes.status).toBe(200);
      const cbRes = await callbackPromise;
      expect(cbRes.status).toBe(409);
      const cbData = await cbRes.json();
      const checkout = cbData.agentic.activeCheckout;

      // Edit won: old callback rejected, ZERO processor charges, ZERO orders, fresh confirmation required!
      expect(cbData.outcome).toBe("CALLBACK_REJECTED_CART_MISMATCH");
      expect(checkout.status).toBe("AWAITING_FRESH_CONFIRMATION");
      expect(checkout.cartRevision).toBe(2);
      expect(checkout.amountMinor).toBe(22900);
      expect(checkout.order).toBeNull();
      expect(cbData.agentic.totalOrdersCount).toBe(0);
      expect(cbData.agentic.pspBChargeCount).toBe(0);
      expect(await approvedChargesForRef(simulators.pspBUrl, "AGENTIC_CHECKOUT", checkoutId)).toEqual([]);

      // Complete cleanly after fresh confirmation at rev 2 (€229) -> cart, payment, and order ALL match rev 2!
      const fresh = await (
        await fetch(`${wb.baseUrl}/api/agentic/checkouts/${checkoutId}/confirm-fresh`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}"
        })
      ).json();
      const finalRes = await (
        await fetch(`${wb.baseUrl}/api/agentic/checkouts/${checkoutId}/deliver-callback`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ challengeId: fresh.challengeId })
        })
      ).json();
      expect(finalRes.outcome).toBe("COMPLETED");
      const finalChk = finalRes.agentic.activeCheckout;
      const pspCharges = await approvedChargesForRef(simulators.pspBUrl, "AGENTIC_CHECKOUT", checkoutId);
      expect(pspCharges.length).toBe(1);
      expect(finalChk.cartRevision).toBe(2);
      expect(finalChk.amountMinor).toBe(22900);
      expect(finalChk.order.cartRevision).toBe(2);
      expect(finalChk.order.amountMinor).toBe(22900);
      expect(pspCharges[0].cartRevision).toBe(2);
      expect(pspCharges[0].amountMinor).toBe(22900);
    });

    it("locks cart edits when payment claim wins during pending processor auth and deduplicates concurrent callback delivery (Ordering 2)", async () => {
      const started = await (
        await fetch(`${wb.baseUrl}/api/adapters/alpha/sessions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            protocol: "mock_alpha_v1",
            agent_ref: "agent_overlap_ord2",
            intent_id: "intent_overlap_ord2",
            currency_code: "EUR",
            line_items: [{ sku: "studio_annual", title: "Studio Annual", qty: 1, unit_price_minor: 14900 }]
          })
        })
      ).json();
      const checkoutId = started.adapterPayload.session_id;
      const origChallengeId = started.adapterPayload.active_challenge_id;

      // Hold the PSP B authorize response AFTER payment claim was atomically persisted in SQLite!
      const heldPspAuth = interceptNextFetch(
        (url, init) =>
          url === `${simulators.pspBUrl}/authorize` &&
          typeof init?.body === "string" &&
          JSON.parse(init.body).referenceId === checkoutId &&
          Boolean(JSON.parse(init.body).authProof),
        "after"
      );

      let firstCallbackPromise: Promise<Response>;
      let duplicateCallbackPromise: Promise<Response>;
      let cartEditRes: Response;
      try {
        firstCallbackPromise = fetch(
          `${wb.baseUrl}/api/agentic/checkouts/${checkoutId}/deliver-callback`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ challengeId: origChallengeId })
          }
        );
        await heldPspAuth.arrived();
        const pending = await (await fetch(wb.baseUrl + "/api/agentic")).json();
        expect(pending.activeCheckout.order).toBeFalsy();
        expect(pending.activeCheckoutChargeCount).toBe(1);

        // Confirm SQLite persisted PAYMENT_IN_FLIGHT for rev 1 before processor responds
        const midState = wb.store.getAgenticCheckout(checkoutId)!;
        expect(midState.status).toBe("PAYMENT_IN_FLIGHT");
        expect(midState.inFlightCartRevision).toBe(1);
        expect(midState.inFlightAmountMinor).toBe(14900);

        // Payment won: concurrent cart edit MUST be rejected until attempt resolves!
        cartEditRes = await fetch(`${wb.baseUrl}/api/agentic/checkouts/${checkoutId}/cart-update`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}"
        });

        // Concurrent duplicate callback delivery while first payment is in flight
        duplicateCallbackPromise = fetch(
          `${wb.baseUrl}/api/agentic/checkouts/${checkoutId}/deliver-callback`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ challengeId: origChallengeId })
          }
        );
        // Yield briefly so duplicate callback enters claim check before releasing PSP response
        await new Promise((r) => setTimeout(r, 40));
      } finally {
        heldPspAuth.release();
      }

      expect(cartEditRes.status).toBe(409);
      const cartEditErr = await cartEditRes.json();
      expect(cartEditErr.errorCode).toBe("PAYMENT_ATTEMPT_IN_FLIGHT");

      const firstRes = await firstCallbackPromise;
      const dupRes = await duplicateCallbackPromise;
      expect(firstRes.status).toBe(200);
      expect(dupRes.status).toBe(200);
      const firstData = await firstRes.json();
      const dupData = await dupRes.json();
      expect(firstData.outcome).toBe("COMPLETED");
      expect(dupData.outcome).toBe("DUPLICATE_CALLBACK_IGNORED");

      // Final cart, processor charge, and persisted order ALL match rev 1 (€149.00) with strictly 1 order & 1 charge!
      const finalChk = wb.store.getAgenticCheckout(checkoutId)!;
      const pspCharges = await approvedChargesForRef(simulators.pspBUrl, "AGENTIC_CHECKOUT", checkoutId);
      expect(pspCharges.length).toBe(1);
      expect(wb.store.countAgenticOrders()).toBe(1);
      expect(finalChk.status).toBe("COMPLETED");
      expect(finalChk.cartRevision).toBe(1);
      expect(finalChk.amountMinor).toBe(14900);
      expect(finalChk.order!.cartRevision).toBe(1);
      expect(finalChk.order!.amountMinor).toBe(14900);
      expect(pspCharges[0].cartRevision).toBe(1);
      expect(pspCharges[0].amountMinor).toBe(14900);
      expect(finalChk.order!.chargeId).toBe(pspCharges[0].chargeId);
    });
  });
});
