import React, { useEffect, useState } from "react";
import type { WorkflowReviewPayload } from "../../shared/types";
import {
  approveWorkflowDraft,
  editWorkflowDraft,
  fetchWorkflowReview,
  launchWorkflowRollout,
  runWorkflowPilotBatch,
  sendWorkflowProbePayment
} from "../api";

function pct(rate: number | null): string {
  if (rate === null || Number.isNaN(rate)) return "—";
  return `${(rate * 100).toFixed(1)}%`;
}

export const WorkflowReviewView: React.FC<{ resetEpoch: number }> = ({ resetEpoch }) => {
  const [data, setData] = useState<WorkflowReviewPayload | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: "info" | "danger" | "success"; text: string } | null>(null);
  const [lastProbe, setLastProbe] = useState<{
    paymentId: string;
    cohort: string;
    routingVersion: string;
    processorId: string;
    approved: boolean;
    chargeId: string | null;
  } | null>(null);

  const load = async () => {
    const res = await fetchWorkflowReview();
    if (res.ok) setData(res.data);
  };

  useEffect(() => {
    setNotice(null);
    setLastProbe(null);
    void load();
  }, [resetEpoch]);

  const handleApprove = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await approveWorkflowDraft();
      if (res.ok) {
        setData(res.data.workflow);
        setNotice({
          kind: "success",
          text: `Approved ${res.data.workflow.draft.versionId} rev ${res.data.workflow.draft.draftRevision} (hash ${res.data.workflow.draft.patchHash}).`
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleEditDraft = async () => {
    if (!data) return;
    setBusy(true);
    setNotice(null);
    try {
      const nextPilot = data.draft.rolloutPolicy.pilotPercent === 25 ? 35 : 25;
      const res = await editWorkflowDraft({ pilotPercent: nextPilot });
      if (res.ok) {
        setData(res.data.workflow);
        setNotice({
          kind: "info",
          text: `Draft updated to rev ${res.data.workflow.draft.draftRevision} (pilot ${nextPilot}%, hash ${res.data.workflow.draft.patchHash}). Any prior approval is now stale.`
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleLaunch = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const approvalId = data?.latestApproval?.approvalId;
      const res = await launchWorkflowRollout(approvalId);
      if (!res.ok) {
        setNotice({
          kind: "danger",
          text: `${res.errorCode || "BLOCKED"}: ${res.error || "Launch blocked."}`
        });
        return;
      }
      if (res.data.workflow) {
        setData(res.data.workflow);
        const launchedRollout = res.data.workflow.rollout;
        setNotice({
          kind: "success",
          text: `Limited rollout ${res.data.rolloutId} launched on immutable snapshot ${launchedRollout?.workflowVersionId ?? res.data.workflow.draft.versionId} rev ${launchedRollout?.draftRevision ?? res.data.workflow.draft.draftRevision} (floor ${pct(launchedRollout?.snapshot.rolloutPolicy.protectedCohortMinAuthRate ?? res.data.workflow.draft.rolloutPolicy.protectedCohortMinAuthRate)}).`
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRunPilot = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await runWorkflowPilotBatch();
      if (!res.ok) {
        setNotice({ kind: "danger", text: res.error || "Pilot run blocked." });
        return;
      }
      setData(res.data.workflow);
    } finally {
      setBusy(false);
    }
  };

  const handleProbeNext = async () => {
    setBusy(true);
    try {
      const res = await sendWorkflowProbePayment("DE_SPARKASSE_DEBIT");
      if (res.ok) {
        setLastProbe(res.data.probe);
        setData(res.data.workflow);
      }
    } finally {
      setBusy(false);
    }
  };

  const rollout = data?.rollout ?? null;
  const approval = data?.latestApproval ?? null;
  const isPaused = rollout?.status === "PAUSED_GUARDRAIL_BREACH";
  const isRunning = rollout?.status === "RUNNING";
  const isApprovedValid = Boolean(approval?.isValidForCurrentDraft);

  const pilotOverallRate =
    rollout && rollout.pilotTotal > 0 ? rollout.pilotApproved / rollout.pilotTotal : null;
  const controlOverallRate =
    rollout && rollout.controlTotal > 0 ? rollout.controlApproved / rollout.controlTotal : null;

  // Determine the single primary next action so secondary controls stay visually quiet
  const primaryAction: "approve" | "launch" | "pilot" | "probe" = isRunning
    ? "pilot"
    : isPaused
      ? "probe"
      : isApprovedValid
        ? "launch"
        : "approve";

  return (
    <section aria-label="Workflow Release Review">
      {/* Compact Top Control Bar — single clear next action, quiet secondary buttons */}
      <div className="toolbar" data-testid="wf-toolbar">
        <div className="toolbar-group">
          <span className="pill pill-lavender">
            <span className="status-dot lavender" aria-hidden="true" />
            Scripted Companion Proposal · wf_v2
          </span>
          {data && (
            <span className="pill pill-neutral mono" data-testid="wf-draft-meta">
              rev {data.draft.draftRevision} · {data.draft.patchHash}
            </span>
          )}
          {approval ? (
            <span
              className={`pill ${approval.isValidForCurrentDraft ? "pill-success" : "pill-danger"}`}
              data-testid="wf-approval-badge"
            >
              {approval.isValidForCurrentDraft
                ? `Approved rev ${approval.approvedDraftRevision}`
                : `Stale approval (rev ${approval.approvedDraftRevision} ≠ rev ${data?.draft.draftRevision})`}
            </span>
          ) : (
            <span className="pill pill-warning" data-testid="wf-approval-badge">
              Awaiting approval
            </span>
          )}
        </div>

        <div className="toolbar-group">
          <button
            type="button"
            className={`btn ${primaryAction === "approve" ? "btn-primary" : "btn-subtle"}`}
            data-testid="wf-approve-btn"
            disabled={busy || !data}
            onClick={() => void handleApprove()}
          >
            Approve Draft
          </button>
          <button
            type="button"
            className="btn btn-subtle"
            data-testid="wf-edit-draft-btn"
            disabled={busy || !data}
            onClick={() => void handleEditDraft()}
          >
            Edit Draft
          </button>
          <button
            type="button"
            className={`btn ${primaryAction === "launch" ? "btn-primary" : "btn-subtle"}`}
            data-testid="wf-launch-btn"
            disabled={busy || !data || isRunning}
            onClick={() => void handleLaunch()}
          >
            Launch Rollout
          </button>
          <button
            type="button"
            className={`btn ${primaryAction === "pilot" ? "btn-primary" : "btn-subtle"}`}
            data-testid="wf-run-pilot-btn"
            disabled={busy || !rollout || !isRunning}
            onClick={() => void handleRunPilot()}
          >
            Run Pilot Traffic
          </button>
          <button
            type="button"
            className={`btn ${primaryAction === "probe" ? "btn-primary" : "btn-subtle"}`}
            data-testid="wf-probe-btn"
            disabled={busy || !data}
            onClick={() => void handleProbeNext()}
          >
            Send Next Payment
          </button>
        </div>
      </div>

      {/* Action / Stale-Approval Feedback (hidden once paused hero takes focus unless explicit error) */}
      {notice && (!isPaused || notice.kind === "danger") && (
        <div className={`banner ${notice.kind}`} data-testid="wf-notice-banner" role="status">
          <div className="banner-detail">{notice.text}</div>
        </div>
      )}

      {/* Signature Paused Hero Verdict — FIRST visual focus in the paused state */}
      {isPaused && rollout?.breach && (
        <div className="hero-verdict danger" data-testid="wf-rollout-paused-banner" role="alert">
          <div className="hero-top">
            <div>
              <div className="hero-eyebrow mono">
                GUARDRAIL BREACH · PINNED SNAPSHOT {rollout.snapshot.workflowVersionId} REV{" "}
                {rollout.snapshot.draftRevision} ({rollout.snapshot.patchHash})
              </div>
              <h2 className="hero-heading">
                Rollout paused — protected cohort hit{" "}
                <span className="tabular">{pct(rollout.breach.observedRate)}</span> vs. approved{" "}
                <span className="tabular">{pct(rollout.breach.threshold)}</span> guardrail
              </h2>
            </div>
            <span className="pill pill-danger">
              <span className="status-dot danger" aria-hidden="true" />
              PAUSED · BASELINE RESTORED
            </span>
          </div>

          <div className="hero-metrics">
            <div className="hero-stat emphasis-danger">
              <div className="hero-stat-label">{rollout.breach.cohortLabel}</div>
              <div className="hero-stat-value tabular">
                {pct(rollout.breach.observedRate)}{" "}
                <span style={{ fontSize: 14, fontWeight: 600 }} className="mono">
                  ({rollout.breach.numerator}/{rollout.breach.denominator})
                </span>
              </div>
              <div className="hero-stat-sub">
                Below approved <strong className="mono">{pct(rollout.breach.threshold)}</strong>{" "}
                guardrail (n ≥ {rollout.breach.minSample}) on{" "}
                <code className="mono">{rollout.breach.routingVersion}</code>
              </div>
            </div>

            <div className="hero-stat">
              <div className="hero-stat-label">Overall Pilot vs. Fixed Control</div>
              <div className="hero-stat-value tabular">
                {pct(pilotOverallRate)}{" "}
                <span style={{ fontSize: 13.5, fontWeight: 500, color: "var(--ink-muted)" }}>
                  vs. {pct(controlOverallRate)}
                </span>
              </div>
              <div className="hero-stat-sub mono">
                Pilot {pct(pilotOverallRate)} ({rollout.pilotApproved}/{rollout.pilotTotal}) ·
                Control {pct(controlOverallRate)} ({rollout.controlApproved}/{rollout.controlTotal})
              </div>
            </div>

            <div className="hero-stat emphasis-ok">
              <div className="hero-stat-label">Next Eligible Traffic</div>
              <div className="hero-stat-value mono">
                {rollout.nextTrafficRouteVersion} → {rollout.nextTrafficProcessor}
              </div>
              <div className="hero-stat-sub">
                Baseline restored automatically · in-flight stays pinned to{" "}
                <code className="mono">{rollout.snapshot.workflowVersionId}</code>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Supporting Evidence: Left = Historical Replay & Diff | Right = Pilot Rollout & Fallback Proof */}
      <div className="split-2">
        <div className="card-quiet" style={{ marginBottom: 0 }}>
          <div className="card-header">
            <div>
              <h2 className="card-title">Historical Replay (Observed Only · 60 Baseline Inputs)</h2>
              <p className="card-sub">
                Same historical inputs replayed through <code className="mono">wf_v1</code> and{" "}
                <code className="mono">wf_v2</code>. Untried routes stay marked{" "}
                <strong>Insufficient evidence</strong>.
              </p>
            </div>
            {data && (
              <span className="pill pill-neutral mono" data-testid="wf-replay-changes">
                {data.replay.routingChangesCount} / {data.replay.totalTransactions} routes change
              </span>
            )}
          </div>

          <div className="table-scroll" style={{ marginBottom: 12 }}>
            <table className="data-table" data-testid="wf-replay-table">
              <thead>
                <tr>
                  <th>Issuer cohort</th>
                  <th>Route change</th>
                  <th>Baseline (psp_a)</th>
                  <th>Historical on psp_b</th>
                  <th>Evidence</th>
                </tr>
              </thead>
              <tbody>
                {data?.replay.cohorts.map((c) => (
                  <tr
                    key={c.cohort}
                    className={c.evidenceStatus === "INSUFFICIENT_EVIDENCE" ? "row-warn" : ""}
                  >
                    <td>
                      <strong>{c.cohortLabel}</strong>
                    </td>
                    <td className="mono">
                      {c.currentRoute} → {c.proposedRoute}
                    </td>
                    <td className="mono">
                      {c.currentObservedApproved}/{c.currentObservedTotal} ({pct(c.currentAuthRate)})
                    </td>
                    <td className="mono">
                      {c.proposedAuthRate === null
                        ? "0 / 0 (untried)"
                        : `${c.proposedObservedApproved}/${c.proposedObservedTotal} (${pct(c.proposedAuthRate)})`}
                    </td>
                    <td>
                      {c.evidenceStatus === "INSUFFICIENT_EVIDENCE" ? (
                        <span className="pill pill-warning" data-testid={`evidence-${c.cohort}`}>
                          Insufficient evidence
                        </span>
                      ) : (
                        <span className="pill pill-success">Observed</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="diff-list" data-testid="wf-diff-list">
            {data?.diff.map((d) => (
              <div
                key={d.ruleId}
                className={`diff-row ${d.kind === "ADDED" ? "added" : d.kind === "MODIFIED" ? "modified" : ""}`}
              >
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                  <span style={{ fontWeight: 600, fontSize: 13 }}>{d.summary}</span>
                  <span className="pill pill-neutral mono">{d.kind}</span>
                </div>
                <div className="card-sub mono">
                  {d.before} → {d.after}
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="card-quiet" style={{ marginBottom: 0 }}>
          <div className="card-header">
            <div>
              <h2 className="card-title">Simulated Pilot Rollout (Separate from Historical Data)</h2>
              <p className="card-sub">
                {rollout ? (
                  <>
                    Pinned snapshot:{" "}
                    <code className="mono">
                      {rollout.snapshot.workflowVersionId} rev {rollout.snapshot.draftRevision}
                    </code>{" "}
                    · {rollout.snapshot.rolloutPolicy.pilotPercent}% pilot · floor{" "}
                    <strong className="mono">
                      {pct(rollout.snapshot.rolloutPolicy.protectedCohortMinAuthRate)}
                    </strong>{" "}
                    (n ≥ {rollout.snapshot.rolloutPolicy.minSamplePerProtectedCohort}).
                    {data && data.draft.draftRevision !== rollout.snapshot.draftRevision
                      ? ` Draft rev ${data.draft.draftRevision} edits apply only to a new rollout.`
                      : ""}
                  </>
                ) : (
                  <>
                    Executes live synthetic payments over loopback HTTP against{" "}
                    <code className="mono">psp_a</code> (control) and{" "}
                    <code className="mono">psp_b</code> (pilot).
                  </>
                )}
              </p>
            </div>
            <span
              className={`pill ${
                isPaused ? "pill-danger" : isRunning ? "pill-orange" : "pill-neutral"
              }`}
              data-testid="wf-rollout-status"
            >
              {rollout ? rollout.status : "NOT_STARTED"}
            </span>
          </div>

          <div className="kpi-grid">
            <div className="kpi-card">
              <div className="kpi-label">Pilot Headline Auth</div>
              <div className="kpi-value tabular" data-testid="wf-pilot-overall">
                {rollout && rollout.pilotTotal > 0 ? pct(pilotOverallRate) : "—"}
              </div>
              <div className="kpi-sub mono">
                {rollout ? `${rollout.pilotApproved}/${rollout.pilotTotal} on wf_v2` : "0 pilot tx"}
              </div>
            </div>
            <div className="kpi-card">
              <div className="kpi-label">Fixed Control Group</div>
              <div className="kpi-value tabular">
                {rollout && rollout.controlTotal > 0 ? pct(controlOverallRate) : "—"}
              </div>
              <div className="kpi-sub mono">
                {rollout ? `${rollout.controlApproved}/${rollout.controlTotal} on wf_v1` : "0 control tx"}
              </div>
            </div>
            <div className="kpi-card">
              <div className="kpi-label">Next Eligible Traffic</div>
              <div className="kpi-value mono" data-testid="wf-next-route">
                {rollout ? rollout.nextTrafficRouteVersion : "wf_v1"}
              </div>
              <div className="kpi-sub mono">
                processor: {rollout ? rollout.nextTrafficProcessor : "psp_a"}
              </div>
            </div>
          </div>

          <div className="table-scroll" style={{ marginBottom: 12 }}>
            <table className="data-table" data-testid="wf-pilot-cohort-table">
              <thead>
                <tr>
                  <th>Cohort</th>
                  <th>Pilot (wf_v2)</th>
                  <th>Control (wf_v1)</th>
                  <th>Guardrail</th>
                </tr>
              </thead>
              <tbody>
                {!rollout || rollout.pilotTotal === 0 ? (
                  <tr>
                    <td colSpan={4} style={{ color: "var(--ink-muted)" }}>
                      Approve draft → Launch Rollout → Run Pilot Traffic to observe live loopback
                      processor outcomes.
                    </td>
                  </tr>
                ) : (
                  rollout.cohorts.map((c) => (
                    <tr key={c.cohort} className={c.breached ? "row-breach" : ""}>
                      <td>
                        <strong>{c.cohortLabel}</strong>
                      </td>
                      <td className="mono">
                        {c.pilotApproved}/{c.pilotTotal} ({pct(c.pilotAuthRate)})
                      </td>
                      <td className="mono">
                        {c.controlApproved}/{c.controlTotal} ({pct(c.controlAuthRate)})
                      </td>
                      <td>
                        {c.breached ? (
                          <span className="pill pill-danger">
                            BREACH (&lt;{" "}
                            {pct(
                              rollout.breach?.threshold ??
                                rollout.snapshot.rolloutPolicy.protectedCohortMinAuthRate
                            )}
                            )
                          </span>
                        ) : (
                          <span className="pill pill-success">Within threshold</span>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {/* In-flight continuity & Next Payment Fallback Proof */}
          <div className="diff-list">
            {rollout?.inFlightPayment && (
              <div className="diff-row" data-testid="wf-inflight-card">
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                  <strong style={{ fontSize: 13 }}>Already-started in-flight payment</strong>
                  <span className="pill pill-lavender mono">
                    Pinned to {rollout.inFlightPayment.routingVersion} (
                    {rollout.inFlightPayment.processorId})
                  </span>
                </div>
                <div className="card-sub mono">
                  {rollout.inFlightPayment.paymentId} · charge{" "}
                  {rollout.inFlightPayment.processorChargeId} · stays on original version after pause
                </div>
              </div>
            )}
            {lastProbe && (
              <div className="diff-row highlight-ok" data-testid="wf-probe-result">
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                  <strong style={{ fontSize: 13 }}>
                    Next synthetic eligible payment ({lastProbe.cohort})
                  </strong>
                  <span className="pill pill-success mono">
                    Routed via {lastProbe.routingVersion} → {lastProbe.processorId}
                  </span>
                </div>
                <div className="card-sub mono">
                  {lastProbe.paymentId} · charge {lastProbe.chargeId} ·{" "}
                  {lastProbe.approved ? "APPROVED" : "DECLINED"}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
};
