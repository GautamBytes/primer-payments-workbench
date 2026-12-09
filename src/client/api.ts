import type {
  AgenticWorkbenchPayload,
  IssuerCohortId,
  VaultCutoverPayload,
  WorkflowReviewPayload
} from "../shared/types";

export interface ApiResult<T> {
  ok: boolean;
  status: number;
  data: T;
  error?: string;
  errorCode?: string;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<ApiResult<T>> {
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
    ...init
  });
  const body = (await res.json()) as T & { error?: string; errorCode?: string };
  return {
    ok: res.ok,
    status: res.status,
    data: body,
    error: body?.error,
    errorCode: body?.errorCode
  };
}

export async function resetAllDemo(): Promise<void> {
  const res = await requestJson("/api/reset", { method: "POST" });
  if (!res.ok) throw new Error(res.error || "Failed to reset demo.");
}

// Demo 1: Workflow Release Review
export const fetchWorkflowReview = () => requestJson<WorkflowReviewPayload>("/api/workflow");

export const approveWorkflowDraft = () =>
  requestJson<{ workflow: WorkflowReviewPayload }>("/api/workflow/approve", {
    method: "POST",
    body: JSON.stringify({})
  });

export const editWorkflowDraft = (patch: { pilotPercent?: number }) =>
  requestJson<{ workflow: WorkflowReviewPayload }>("/api/workflow/draft/edit", {
    method: "POST",
    body: JSON.stringify(patch)
  });

export const launchWorkflowRollout = (approvalId?: string) =>
  requestJson<{ rolloutId?: string; workflow?: WorkflowReviewPayload }>("/api/workflow/rollout/launch", {
    method: "POST",
    body: JSON.stringify({ approvalId })
  });

export const runWorkflowPilotBatch = () =>
  requestJson<{ workflow: WorkflowReviewPayload }>("/api/workflow/rollout/run-pilot", {
    method: "POST",
    body: JSON.stringify({})
  });

export const sendWorkflowProbePayment = (cohort: IssuerCohortId) =>
  requestJson<{
    probe: {
      paymentId: string;
      cohort: IssuerCohortId;
      routingVersion: string;
      processorId: string;
      approved: boolean;
      chargeId: string | null;
    };
    workflow: WorkflowReviewPayload;
  }>("/api/workflow/payment/probe", {
    method: "POST",
    body: JSON.stringify({ cohort })
  });

// Demo 2: Vault Cutover Readiness
export const fetchVaultCutover = () => requestJson<VaultCutoverPayload>("/api/vault");

export const cutOverEligibleVault = () =>
  requestJson<{
    movedCount: number;
    deferredPendingCount?: number;
    reconciledCount?: number;
    vault: VaultCutoverPayload;
  }>("/api/vault/cutover", {
    method: "POST",
    body: JSON.stringify({})
  });

export const importVaultManifestPreset = (preset: "corrected_v2" | "stale_v1") =>
  requestJson<{
    importLog: {
      manifestName: string;
      manifestVersion: number;
      appliedCount: number;
      unchangedCount: number;
      skippedOlderCount: number;
    };
    vault: VaultCutoverPayload;
  }>("/api/vault/manifests/import", {
    method: "POST",
    body: JSON.stringify({ preset })
  });

export const runVaultRenewals = (wave: "TOMORROW_WAVE_1" | "TOMORROW_WAVE_2" | "ALL_TOMORROW") =>
  requestJson<{
    runSummary: {
      wave: string;
      chargedNew: number;
      chargedOld: number;
      idempotentSkipped: number;
      reconciledCount?: number;
      pendingSkipped?: number;
      heldForReview: number;
    };
    vault: VaultCutoverPayload;
  }>("/api/vault/renewals/run", {
    method: "POST",
    body: JSON.stringify({ wave })
  });

// Demo 3: Agentic Checkout Handoff
export const fetchAgenticState = (checkoutId?: string | null) =>
  requestJson<AgenticWorkbenchPayload>(
    checkoutId ? `/api/agentic?checkoutId=${encodeURIComponent(checkoutId)}` : "/api/agentic"
  );

export const startCheckoutViaAlpha = (intentId: string) =>
  requestJson<{
    replayed: boolean;
    adapterPayload: Record<string, unknown>;
    agentic: AgenticWorkbenchPayload;
  }>("/api/adapters/alpha/sessions", {
    method: "POST",
    body: JSON.stringify({
      protocol: "mock_alpha_v1",
      agent_ref: "agent_alpha_concierge",
      intent_id: intentId,
      shopper_handle: "soren.lind@nordic-audio.example",
      currency_code: "EUR",
      line_items: [
        {
          sku: "nca_studio_annual",
          title: "Nordic Cloud Audio · Studio Annual",
          qty: 1,
          unit_price_minor: 14900
        }
      ]
    })
  });

export const startCheckoutViaBeta = (idempotencyToken: string) =>
  requestJson<{
    replayed: boolean;
    adapterPayload: Record<string, unknown>;
    agentic: AgenticWorkbenchPayload;
  }>("/api/adapters/beta/checkouts", {
    method: "POST",
    body: JSON.stringify({
      spec: "mock_beta_v2",
      idempotencyToken,
      actor: { agentId: "agent_beta_procurement" },
      customer: { emailAlias: "astrid.holm@nordic-audio.example" },
      basket: {
        currency: "EUR",
        items: [
          {
            itemCode: "nca_studio_annual",
            label: "Nordic Cloud Audio · Studio Annual",
            count: 1,
            priceMinor: 14900
          }
        ]
      }
    })
  });

export const updateAgenticCart = (checkoutId: string) =>
  requestJson<{ agentic: AgenticWorkbenchPayload }>(
    `/api/agentic/checkouts/${encodeURIComponent(checkoutId)}/cart-update`,
    { method: "POST", body: JSON.stringify({}) }
  );

export const confirmFreshAgenticChallenge = (checkoutId: string) =>
  requestJson<{ challengeId: string; agentic: AgenticWorkbenchPayload }>(
    `/api/agentic/checkouts/${encodeURIComponent(checkoutId)}/confirm-fresh`,
    { method: "POST", body: JSON.stringify({}) }
  );

export const deliverAgenticCallback = (checkoutId: string, challengeId?: string) =>
  requestJson<{ outcome: string; agentic: AgenticWorkbenchPayload }>(
    `/api/agentic/checkouts/${encodeURIComponent(checkoutId)}/deliver-callback`,
    { method: "POST", body: JSON.stringify({ challengeId }) }
  );

export const expireAgenticChallenge = (checkoutId: string) =>
  requestJson<{ agentic: AgenticWorkbenchPayload }>(
    `/api/agentic/checkouts/${encodeURIComponent(checkoutId)}/expire`,
    { method: "POST", body: JSON.stringify({}) }
  );
