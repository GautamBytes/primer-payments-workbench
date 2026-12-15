import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

const REPO_ROOT = process.cwd();
const SCREENSHOTS_DIR = path.join(REPO_ROOT, "test-results", "screenshots");

async function startBuiltServer(ports: {
  web: number;
  pspA: number;
  pspB: number;
  auth: number;
  dbPath: string;
}): Promise<ChildProcess> {
  const entry = path.join(REPO_ROOT, "dist", "server", "server", "index.js");
  if (!fs.existsSync(entry)) {
    throw new Error(`Production server missing at ${entry}. Run "npm run build" first.`);
  }

  const proc = spawn(process.execPath, [entry], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(ports.web),
      PSP_A_PORT: String(ports.pspA),
      PSP_B_PORT: String(ports.pspB),
      AUTH_SIM_PORT: String(ports.auth),
      PRIMER_WORKBENCH_DB: ports.dbPath
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  await new Promise<void>((resolve, reject) => {
    let logs = "";
    const timer = setTimeout(() => reject(new Error(`Server start timeout:\n${logs}`)), 12000);
    proc.stdout?.on("data", (chunk) => {
      logs += chunk.toString("utf8");
      if (logs.includes(`http://127.0.0.1:${ports.web}`)) {
        clearTimeout(timer);
        resolve();
      }
    });
    proc.stderr?.on("data", (chunk) => {
      logs += chunk.toString("utf8");
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early (${code}):\n${logs}`));
    });
  });

  return proc;
}

function attachNetworkAndConsoleGuards(page: Page, expectedHttpErrors: number[]) {
  const outboundRequests: string[] = [];
  const unexpectedConsoleErrors: string[] = [];
  const pageErrors: string[] = [];

  page.on("request", (req) => {
    const url = req.url();
    const allowed =
      url.startsWith("http://127.0.0.1") ||
      url.startsWith("http://localhost") ||
      url.startsWith("data:") ||
      url.startsWith("blob:");
    if (!allowed) outboundRequests.push(url);
  });

  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    const isExpectedStatus = expectedHttpErrors.some((code) =>
      text.includes(`status of ${code}`)
    );
    if (!isExpectedStatus) {
      unexpectedConsoleErrors.push(text);
    }
  });

  page.on("pageerror", (err) => {
    pageErrors.push(err.message);
  });

  return {
    assertClean: () => {
      expect(
        outboundRequests,
        `Unexpected outbound requests: ${outboundRequests.join(", ")}`
      ).toEqual([]);
      expect(
        unexpectedConsoleErrors,
        `Unexpected console errors: ${unexpectedConsoleErrors.join(" | ")}`
      ).toEqual([]);
      expect(pageErrors, `Uncaught page errors: ${pageErrors.join(" | ")}`).toEqual([]);
    }
  };
}

test.describe("Primer Payments Workbench — Production Build Playwright E2E", () => {
  let tmpDir: string;
  let dbPath: string;
  let serverProc: ChildProcess;
  const ports = { web: 4540, pspA: 4541, pspB: 4542, auth: 4543 };
  const baseUrl = `http://127.0.0.1:${ports.web}`;

  test.beforeAll(async () => {
    fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "primer-e2e-"));
    dbPath = path.join(tmpDir, "e2e.sqlite");
    serverProc = await startBuiltServer({ ...ports, dbPath });
  });

  test.afterAll(async () => {
    serverProc?.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 300));
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test.beforeEach(async () => {
    await fetch(`${baseUrl}/api/reset`, { method: "POST" });
  });

  test("Demo 1: Workflow Release Review — evidence gap, stale approval block, cohort breach pause, baseline restore, and restart persistence", async ({
    page
  }) => {
    const guards = attachNetworkAndConsoleGuards(page, [409]);
    await page.setViewportSize({ width: 1440, height: 810 });
    await page.goto(baseUrl);

    await expect(page.getByTestId("prototype-disclosure")).toContainText(
      "Independent prototype · simulated payments"
    );
    await expect(page.getByTestId("evidence-DE_SPARKASSE_DEBIT")).toContainText(
      "Insufficient evidence"
    );

    // Approve draft rev 1 -> edit draft -> verify old approval cannot launch (409)
    await page.getByTestId("wf-approve-btn").click();
    await expect(page.getByTestId("wf-approval-badge")).toContainText("Approved rev 1");

    await page.getByTestId("wf-edit-draft-btn").click();
    await expect(page.getByTestId("wf-approval-badge")).toContainText("Stale approval");

    await page.getByTestId("wf-launch-btn").click();
    await expect(page.getByTestId("wf-notice-banner")).toContainText("APPROVAL_STALE_FOR_DRAFT");

    // Re-approve rev 2 -> launch limited rollout -> run pilot traffic -> automatic pause
    await page.getByTestId("wf-approve-btn").click();
    await expect(page.getByTestId("wf-approval-badge")).toContainText("Approved rev 2");

    await page.getByTestId("wf-launch-btn").click();
    await expect(page.getByTestId("wf-rollout-status")).toContainText("RUNNING");

    await page.getByTestId("wf-run-pilot-btn").click();
    await expect(page.getByTestId("wf-rollout-paused-banner")).toBeVisible();
    await expect(page.getByTestId("wf-rollout-paused-banner")).toContainText("Rollout paused");
    await expect(page.getByTestId("wf-rollout-paused-banner")).toContainText("66.7%");
    await expect(page.getByTestId("wf-rollout-paused-banner")).toContainText("85.0%");
    await expect(page.getByTestId("wf-rollout-paused-banner")).toContainText("91.7% (22/24)");
    await expect(page.getByTestId("wf-rollout-paused-banner")).toContainText("82.4% (14/17)");
    await expect(page.getByTestId("wf-rollout-paused-banner")).toContainText("4/6");
    await expect(page.getByTestId("wf-rollout-paused-banner")).toContainText("wf_v2");
    await expect(page.getByTestId("wf-rollout-paused-banner")).toContainText("wf_v1");
    await expect(page.getByTestId("wf-inflight-card")).toContainText("wf_v2");

    // Verify the paused hero appears cleanly near the top of the 1440x810 viewport
    const pausedBox = await page.getByTestId("wf-rollout-paused-banner").boundingBox();
    expect(pausedBox).not.toBeNull();
    expect(pausedBox!.y).toBeLessThan(180);

    // Verify next eligible synthetic payment returns to approved baseline wf_v1 -> psp_a
    await page.getByTestId("wf-probe-btn").click();
    await expect(page.getByTestId("wf-probe-result")).toContainText("wf_v1 → psp_a");

    // Capture Screenshot 1 at 1440 x 900
    await page.screenshot({
      animations: "disabled",
      path: path.join(SCREENSHOTS_DIR, "01-workflow-rollout-pause.png")
    });

    // Verify persisted state in SQLite survives full page reload
    await page.reload();
    await expect(page.getByTestId("wf-rollout-status")).toContainText("PAUSED_GUARDRAIL_BREACH");
    await expect(page.getByTestId("wf-next-route")).toContainText("wf_v1");

    guards.assertClean();
  });

  test("Demo 2: Vault Cutover Readiness — 98% imported vs ready split, staged renewals, corrected manifest v2, idempotent & older replay guards", async ({
    page
  }) => {
    const guards = attachNetworkAndConsoleGuards(page, []);
    await page.setViewportSize({ width: 1440, height: 810 });
    await page.goto(baseUrl);
    await page.getByTestId("tab-vault").click();

    await expect(page.getByTestId("vault-imported-kpi")).toContainText("98% (49/50)");
    await expect(page.getByTestId("vault-ready-kpi")).toContainText("36/50");
    await expect(page.getByTestId("vault-blocked-kpi")).toContainText("8");
    await expect(page.getByTestId("vault-review-kpi")).toContainText("5");
    await expect(page.getByTestId("vault-blocked-banner")).toBeVisible();
    const value = page.getByTestId("vault-outstanding-value");
    await expect(value).toHaveText("€418 + £24");
    await page.getByTestId("vault-dot-sub_045").click();
    await expect(page.getByTestId("vault-inspector")).toContainText("Ambiguous match");
    await page.getByTestId("vault-dot-sub_037").click();
    await expect(page.getByTestId("vault-inspector")).toContainText("Keep on Adyen");
    await expect(page.getByTestId("vault-row-sub_037")).toContainText("MISSING");

    // Capture Screenshot 2: Blocked renewal cohort visibly highlighted at 1440 x 900
    await page.screenshot({
      animations: "disabled",
      path: path.join(SCREENSHOTS_DIR, "02-vault-readiness.png")
    });

    // Cut over eligible 36 -> run Wave 1 renewals across psp_a & psp_b
    await page.getByTestId("vault-cutover-btn").click();
    await expect(page.getByTestId("vault-notice-banner")).toContainText("Cut over 36 eligible");

    await page.getByTestId("vault-run-w1-btn").click();
    await expect(page.getByTestId("vault-notice-banner")).toContainText("6 charged on new processor");
    await expect(page.getByTestId("vault-notice-banner")).toContainText("4 charged on old processor");

    await expect(value).toHaveText("€221");
    // Import corrected manifest v2 -> replay v2 (unchanged) -> replay older v1 (skipped)
    await page.getByTestId("vault-import-v2-btn").click();
    await expect(page.getByTestId("vault-blocked-kpi")).toContainText("0");
    await expect(page.getByTestId("vault-ready-kpi")).toContainText("44/50");
    await expect(value).toBeEmpty();
    await expect(page.getByTestId("vault-inspector")).toContainText("Ready to move");

    await page.getByTestId("vault-import-v2-btn").click();
    await expect(page.getByTestId("vault-notice-banner")).toContainText("0 updated, 8 unchanged");

    await page.getByTestId("vault-import-v1-btn").click();
    await expect(page.getByTestId("vault-notice-banner")).toContainText("8 older rows ignored");

    // Cut over newly eligible 8 -> run & rerun all tomorrow renewals -> strictly 14 charges, 0 duplicates
    await page.getByTestId("vault-cutover-btn").click();
    await expect(page.getByTestId("vault-notice-banner")).toContainText("Cut over 8 eligible");

    await page.getByTestId("vault-run-all-btn").click();
    await page.getByTestId("vault-run-all-btn").click();
    await expect(page.getByTestId("vault-charges-kpi")).toContainText("14");
    await expect(page.getByTestId("vault-kpi-grid")).toContainText("psp_a: 4 · psp_b: 10 · dups: 0");

    guards.assertClean();
  });

  test("Demo 3: Agentic Checkout Handoff — cart mutation blocks stale callback, fresh auth completes once, duplicate/OOO/retry/expiry & adapter parity", async ({
    page
  }) => {
    const guards = attachNetworkAndConsoleGuards(page, [409, 410]);
    await page.setViewportSize({ width: 1440, height: 810 });
    await page.goto(baseUrl);
    await page.getByTestId("tab-agentic").click();

    await page.getByTestId("agent-start-alpha").click();
    await expect(page.getByTestId("agentic-status-pill")).toContainText("AWAITING_SHOPPER_ACTION");
    await expect(page.getByTestId("agentic-order-count")).toContainText("Orders: 0");
    await expect(page.getByTestId("agentic-charge-count")).toContainText("PSP B Charges: 0");

    // Mutate cart mid-challenge -> deliver original rev 1 callback -> blocked, 0 orders, 0 charges
    await page.getByTestId("agent-update-cart").click();
    await page.getByTestId("agent-deliver-orig-cb").click();
    await expect(page.getByTestId("agentic-status-pill")).toContainText(
      "AWAITING_FRESH_CONFIRMATION"
    );
    await expect(page.getByTestId("agentic-status-banner")).toContainText("€149 → €229");
    await expect(page.getByTestId("agentic-status-banner")).toContainText(
      "Fresh confirmation required"
    );
    await expect(page.getByTestId("agentic-status-banner")).toContainText("0 charges · 0 orders");
    await expect(page.getByTestId("agentic-order-count")).toContainText("Orders: 0");
    await expect(page.getByTestId("agentic-charge-count")).toContainText("PSP B Charges: 0");

    // Compact parity summary is visible while raw JSON payloads remain collapsed in Technical details
    await expect(page.getByTestId("agentic-parity-summary")).toBeVisible();
    await expect(page.getByTestId("agentic-parity-badge")).toContainText("Parity verified");
    await expect(page.getByTestId("adapter-alpha-json")).not.toBeVisible();

    // Capture Screenshot 3: Checkout awaiting fresh confirmation at 1440 x 900
    await page.screenshot({
      animations: "disabled",
      path: path.join(SCREENSHOTS_DIR, "03-agentic-fresh-confirmation.png")
    });

    // Fresh confirmation + rev 2 callback -> COMPLETED, 1 order, 1 PSP B charge
    await page.getByTestId("agent-confirm-fresh").click();
    await page.getByTestId("agent-deliver-active-cb").click();
    await expect(page.getByTestId("agentic-status-pill")).toContainText("COMPLETED");
    await expect(page.getByTestId("agentic-order-count")).toContainText("Orders: 1");
    await expect(page.getByTestId("agentic-charge-count")).toContainText("PSP B Charges: 1");

    // Duplicate callback + out-of-order rev 1 callback + agent retry -> still strictly 1 order & 1 charge
    await page.getByTestId("agent-deliver-active-cb").click();
    await page.getByTestId("agent-deliver-orig-cb").click();
    await page.getByTestId("agent-retry-alpha").click();
    await expect(page.getByTestId("agentic-order-count")).toContainText("Orders: 1");
    await expect(page.getByTestId("agentic-charge-count")).toContainText("PSP B Charges: 1");

    await expect(page.getByTestId("agentic-active-ledger")).toHaveText("1 charge · 1 order");
    // Open Technical details via keyboard Enter and verify raw JSON parity payloads become visible
    await page.getByTestId("agentic-tech-summary").focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("adapter-alpha-json")).toBeVisible();
    await expect(page.getByTestId("adapter-beta-json")).toBeVisible();

    const alphaObj = JSON.parse(
      (await page.getByTestId("adapter-alpha-json").textContent()) || "{}"
    );
    const betaObj = JSON.parse(
      (await page.getByTestId("adapter-beta-json").textContent()) || "{}"
    );
    expect(alphaObj.handoff_state).toBe("COMPLETED");
    expect(betaObj.lifecycleStatus).toBe("COMPLETED");
    expect(alphaObj.order_ref).toBe(betaObj.fulfillment.orderId);
    expect(alphaObj.payment_ref).toBe(betaObj.fulfillment.chargeId);
    await expect(page.getByTestId("agentic-parity-summary")).toContainText(alphaObj.order_ref);

    // Expired handoff via Mock Adapter B -> EXPIRED, still 1 order & 1 charge
    await page.getByTestId("agent-start-beta").click();
    await page.getByTestId("agent-expire-btn").click();
    await page.getByTestId("agent-deliver-active-cb").click();
    await expect(page.getByTestId("agentic-status-pill")).toContainText("EXPIRED");
    await expect(page.getByTestId("agentic-active-ledger")).toHaveText("0 charges · 0 orders");
    await expect(page.getByTestId("agentic-order-count")).toContainText("Orders: 1");
    await expect(page.getByTestId("agentic-charge-count")).toContainText("PSP B Charges: 1");

    guards.assertClean();
  });

  test("Checkout deep link, navigation, and full reset at 720p", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto(baseUrl + "/#checkout");
    const byId = (name: string) => page.getByTestId(name);
    for (const id of ["agent-start-alpha", "agent-update-cart", "agent-deliver-orig-cb",
      "agent-confirm-fresh", "agent-deliver-active-cb", "agent-retry-alpha"]) {
      await expect(byId(id)).toBeInViewport({ ratio: 1 });
      await byId(id).click();
    }
    await expect(byId("agentic-active-ledger")).toHaveText("1 charge · 1 order");
    await byId("tab-workflow").click();
    for (const id of ["wf-approve-btn", "wf-launch-btn", "wf-run-pilot-btn", "wf-probe-btn"]) {
      await byId(id).click();
    }
    await expect(byId("wf-probe-result")).toBeInViewport({ ratio: 1 });
    await byId("tab-vault").click();
    await expect(byId("vault-outstanding-value")).toBeInViewport({ ratio: 1 });
    await byId("vault-cutover-btn").click();
    await byId("vault-run-w1-btn").click();
    await expect(byId("vault-outstanding-value")).toHaveText("€221");
    await byId("reset-demo-btn").click();
    await expect(byId("vault-outstanding-value")).toHaveText("€418 + £24");
    await page.goBack();
    await expect(byId("wf-approval-badge")).toHaveText("Awaiting approval");
    await page.goBack();
    await expect(byId("agentic-active-ledger")).toHaveText("0 charges · 0 orders");
    await expect(byId("agent-start-alpha")).toHaveText("Start checkout");
  });

  test("Responsive & layout check: 1440x810 and 390x844 have zero horizontal overflow, unclipped controls, and keyboard focus across all three screens", async ({
    page
  }) => {
    const guards = attachNetworkAndConsoleGuards(page, []);

    for (const vp of [
      { width: 1440, height: 810 },
      { width: 1280, height: 720 },
      { width: 390, height: 844 }
    ]) {
      await page.setViewportSize(vp);
      await page.goto(baseUrl);

      for (const tabId of ["tab-workflow", "tab-vault", "tab-agentic"]) {
        await page.getByTestId(tabId).focus();
        await page.keyboard.press("Enter");
        await page.waitForTimeout(150);

        const metrics = await page.evaluate((vw) => {
          const overflow = document.documentElement.scrollWidth - window.innerWidth;
          const protoRect = document
            .querySelector('[data-testid="prototype-disclosure"]')
            ?.getBoundingClientRect();
          const clippedButtons: string[] = [];
          for (const btn of Array.from(document.querySelectorAll("button"))) {
            const r = btn.getBoundingClientRect();
            if (r.width > 0 && r.height > 0 && r.right > vw + 1) {
              clippedButtons.push(`${btn.textContent?.trim()}:${Math.round(r.right)}`);
            }
          }
          return {
            overflow,
            protoRight: Math.round(protoRect?.right ?? 0),
            clippedButtons
          };
        }, vp.width);

        expect(
          metrics.overflow,
          `Horizontal overflow on ${tabId} at ${vp.width}x${vp.height}`
        ).toBeLessThanOrEqual(0);
        expect(
          metrics.protoRight,
          `Prototype badge clipped on ${tabId} at ${vp.width}x${vp.height}`
        ).toBeLessThanOrEqual(vp.width);
        expect(
          metrics.clippedButtons,
          `Clipped buttons on ${tabId} at ${vp.width}x${vp.height}`
        ).toEqual([]);
      }
    }

    guards.assertClean();
  });
});
