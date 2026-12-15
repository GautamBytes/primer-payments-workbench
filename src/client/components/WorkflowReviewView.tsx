import React, { useEffect, useState } from "react";
import "./workflow.css";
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
  const [notice, setNotice] = useState<string | null>(null);
  const [lastProbe, setLastProbe] = useState<
    Awaited<ReturnType<typeof sendWorkflowProbePayment>>["data"]["probe"] | null
  >(null);

  useEffect(() => {
    let disposed = false;
    setData(null);
    setNotice(null);
    setLastProbe(null);
    fetchWorkflowReview().then((res) => {
      if (disposed) return;
      if (res.ok) setData(res.data);
      else setNotice(res.error ?? "Could not load the workflow.");
    }).catch(() => {
      if (!disposed) setNotice("Could not load the workflow. Refresh to retry.");
    });
    return () => { disposed = true; };
  }, [resetEpoch]);

  if (!data) return <p role="status">{notice ?? "Loading workflow…"}</p>;

  const { draft, latestApproval: approval, rollout, replay } = data;
  const policy = rollout?.snapshot.rolloutPolicy ?? draft.rolloutPolicy;
  const paused = rollout?.status === "PAUSED_GUARDRAIL_BREACH";
  const running = rollout?.status === "RUNNING";
  const breach = rollout?.breach;
  const previous = rollout?.inFlightPayment;
  const protectedGroup = rollout?.cohorts.find((row) => row.isProtected);
  const stage = running ? "run-pilot" : paused ? "probe" : approval?.isValidForCurrentDraft ? "launch" : "approve";
  const history = replay.cohorts.find((row) => row.cohort === policy.protectedCohort);
  const results = rollout && rollout.pilotTotal > 0;

  const actions = [
    { id: "approve", label: "Approve draft", disabled: !!approval?.isValidForCurrentDraft, request: approveWorkflowDraft },
    { id: "edit-draft", label: "Edit draft", disabled: false, request: () =>
        editWorkflowDraft({ pilotPercent: draft.rolloutPolicy.pilotPercent === 25 ? 35 : 25 }) },
    { id: "launch", label: "Launch rollout", disabled: !approval || running, request: () => launchWorkflowRollout(approval?.approvalId) },
    { id: "run-pilot", label: "Run pilot", disabled: !running, request: runWorkflowPilotBatch },
    { id: "probe", label: "Send next payment", disabled: false, request: async () => {
      const response = await sendWorkflowProbePayment(policy.protectedCohort);
      if (response.ok) setLastProbe(response.data.probe);
      return response;
    } }
  ];

  async function run(action: typeof actions[number]) {
    setBusy(true);
    setNotice(null);
    try {
      const response = await action.request();
      if (!response.ok) {
        const message = response.errorCode === "APPROVAL_STALE_FOR_DRAFT"
          ? "Launch blocked. Approve the edited draft first."
          : response.error ?? "The request failed.";
        setNotice([message, response.errorCode].filter(Boolean).join(" · "));
        return;
      }
      if (response.data.workflow) setData(response.data.workflow);
      if (action.id !== "probe") setLastProbe(null);
    } catch {
      setNotice("Could not confirm the change. Refresh to check the saved workflow.");
    } finally {
      setBusy(false);
    }
  }

  const pilotRate = results ? rollout.pilotApproved / rollout.pilotTotal : null;
  const controlRate = rollout?.controlTotal ? rollout.controlApproved / rollout.controlTotal : null;
  const routes = [
    { name: "Adyen EU", code: "psp_a", version: data.baseline.versionId, share: paused ? 100 : policy.controlPercent },
    { name: "Checkout EU", code: "psp_b", version: rollout?.workflowVersionId ?? draft.versionId, share: paused ? 0 : policy.pilotPercent }
  ];
  const route = rollout?.nextTrafficProcessor === "psp_b" ? routes[1] : routes[0];
  const rows = rollout && results ? [
    { name: "Pilot", rate: pilotRate, n: rollout.pilotTotal, ok: rollout.pilotApproved, floor: policy.overallMinAuthRate },
    { name: "Control", rate: controlRate, n: rollout.controlTotal, ok: rollout.controlApproved, floor: null },
    ...(protectedGroup ? [{
      name: protectedGroup.cohortLabel.replace(" (Protected)", ""),
      rate: protectedGroup.pilotTotal ? protectedGroup.pilotAuthRate : null,
      n: protectedGroup.pilotTotal,
      ok: protectedGroup.pilotApproved,
      floor: policy.protectedCohortMinAuthRate
    }] : [])
  ] : [];

  return (
    <section className="wf" aria-label="Workflow release review">
      <div data-testid={paused ? "wf-rollout-paused-banner" : undefined}>
        <div className="scene-head">
          <div>
            <h2>{paused ? "Rollout paused" : "Workflow release"}</h2>
            <p role="status">
              {paused && breach ? (
                <>{breach.cohortLabel.replace(" (Protected)", "")} fell below the {pct(breach.threshold)} minimum. New payments return to {route.name}.</>
              ) : running ? (
                <>Revision {rollout.draftRevision} is active. Test the approved routes with simulated payments.</>
              ) : (
                <>Check the proposed switch from Adyen EU to Checkout EU before moving traffic.</>
              )}
            </p>
          </div>
          <div className="wf-approval">
            <span className="wf-key">Draft {draft.draftRevision} · {draft.rolloutPolicy.pilotPercent}% pilot</span>
            <span data-testid="wf-approval-badge" className={approval?.isValidForCurrentDraft ? "wf-pass" : "wf-warn"}>
              {!approval ? "Awaiting approval" : approval.isValidForCurrentDraft
                ? `Approved rev ${approval.approvedDraftRevision}`
                : `Stale approval (rev ${approval.approvedDraftRevision})`}
            </span>
          </div>
        </div>
        <div className="wf-actions" data-testid="wf-toolbar">
          {actions.map((action) => (
            <button type="button" key={action.id} data-testid={`wf-${action.id}-btn`}
              className={`btn ${action.id === stage ? "btn-primary" : ""}`}
              onClick={() => void run(action)} disabled={busy || action.disabled}>
              {action.label}
            </button>
          ))}
        </div>
        {notice && <div role="alert" className="wf-alert" data-testid="wf-notice-banner">{notice}</div>}
        <div className="wf-board">
          <div className="wf-map">
            <h3>{paused ? "Baseline restored" : running ? "Approved allocation" : "Proposed allocation"}</h3>
            <div className="wf-routes">
              <div className="wf-origin">
                <svg aria-hidden="true" viewBox="0 0 24 24" width="26" height="26" stroke="currentColor" strokeWidth="1.7" fill="none">
                  <rect x="2" y="4.5" width="20" height="15" rx="3"/><path d="M3 10h18M6 15h5"/>
                </svg>
                Card payments
              </div>
              <svg className="wf-lines" viewBox="0 0 120 180" preserveAspectRatio="none" aria-hidden="true"
                key={lastProbe?.paymentId ?? rollout?.status ?? draft.draftRevision}>
                {routes.map((r, i) => (
                  <path key={r.code} className={r.share ? i ? "wf-pilot" : "wf-base" : ""}
                    d={`M0 90 H31 Q57 90 57 ${i ? 116 : 64} V${i ? 119 : 61} Q57 ${i ? 145 : 35} 83 ${i ? 145 : 35} H120`}/>
                ))}
              </svg>
              {routes.map((r) => (
                <div key={r.code} className={`wf-route ${r.share ? "wf-enabled" : ""}`}>
                  <div><strong>{r.name}</strong><small>{r.version} · {r.share ? r.code === "psp_a" ? "Baseline" : "Pilot" : "Paused"}</small></div>
                  <b key={r.share}>{r.share}%</b>
                </div>
              ))}
            </div>
            <div className="wf-foot" data-testid="wf-next-route">
              {lastProbe ? (
                <span data-testid="wf-probe-result">
                  <b>{lastProbe.approved ? "Payment approved" : "Payment declined"}</b> · {lastProbe.routingVersion} → {lastProbe.processorId}
                </span>
              ) : (
                <span>Next test payment · <b>{route.name}</b> ({route.version})</span>
              )}
            </div>
          </div>
          <div className="wf-analysis">
            {results ? (
              <>
                <h3>Authorization rates</h3>
                <div className="wf-bars">
                  {rows.map(({ name, rate, n, ok, floor }) => (
                    <div key={name} className="wf-row" data-below={floor !== null && rate !== null && rate < floor}>
                      <div>
                        <span>{name}</span>
                        <b data-testid={name === "Pilot" ? "wf-pilot-overall" : undefined}>
                          {pct(rate)} <small>({ok}/{n})</small>
                        </b>
                      </div>
                      <div className="wf-track">
                        <div style={{ width: (rate ?? 0) * 100 + "%" }} />
                        {floor !== null && <i style={{ left: floor * 100 + "%" }} title={"Minimum " + pct(floor)} />}
                      </div>
                    </div>
                  ))}
                </div>
                <div className="wf-foot">Minimums · Pilot {pct(policy.overallMinAuthRate)} · Protected group {pct(policy.protectedCohortMinAuthRate)}</div>
              </>
            ) : (
              <>
                <h3>Release checks</h3>
                <div className="wf-checks">
                  <div><span>Historical routes changing</span><b data-testid="wf-replay-changes">{replay.routingChangesCount} / {replay.totalTransactions}</b></div>
                  <div><span>Pilot minimum</span><b>{pct(policy.overallMinAuthRate)}</b></div>
                  <div><span>Protected group minimum</span><b>{pct(policy.protectedCohortMinAuthRate)} <small>after {policy.minSamplePerProtectedCohort} attempts</small></b></div>
                </div>
                {history && <div className="wf-foot">
                  {history.cohortLabel.replace(" (Protected)", "")} · <b className="wf-warn">{history.evidenceStatus === "INSUFFICIENT_EVIDENCE" ? "No history on Checkout EU" : "History available"}</b>
                </div>}
              </>
            )}
          </div>
        </div>
      </div>
      <div className="wf-context">
        <span>{rollout ? `Revision ${rollout.draftRevision} · ${policy.pilotPercent}% pilot target. ` : ""}
          Fixed test samples deliberately include extra pilot payments to exercise the limits.
        </span>
        {previous && <span data-testid="wf-inflight-card">
          {previous.approved ? "Already authorized" : "Previously declined"} · <b>{previous.routingVersion}</b> ({previous.processorId})
        </span>}
      </div>
      <details className="wf-proof">
        <summary>Routing evidence and approval details</summary>
        <p data-testid="wf-draft-meta">Scripted Companion proposal · {draft.versionId} rev {draft.draftRevision} · hash {draft.patchHash}</p>
        <p data-testid="wf-rollout-status">{rollout?.status ?? "NOT_STARTED"} {rollout && `· Snapshot ${rollout.snapshot.patchHash}`}</p>
        {approval && <p>Approved by {approval.approvedBy} · rev {approval.approvedDraftRevision} · hash {approval.approvedPatchHash}</p>}
        {previous && <p>Earlier payment · {previous.paymentId} · {previous.processorChargeId ?? previous.declineCode}</p>}
        {lastProbe && <p>Test payment · {lastProbe.paymentId} · {lastProbe.chargeId ?? "Declined"}</p>}
        {results && <div className="table-scroll">
          <table className="data-table" data-testid="wf-pilot-cohort-table">
            <thead><tr><th>Issuer</th><th>Pilot</th><th>Control</th><th>Protected group</th></tr></thead>
            <tbody>{rollout.cohorts.map((row) => (
              <tr key={row.cohort}>
                <td>{row.cohortLabel}</td>
                <td>{row.pilotApproved}/{row.pilotTotal} ({pct(row.pilotTotal ? row.pilotAuthRate : null)})</td>
                <td>{row.controlApproved}/{row.controlTotal} ({pct(row.controlTotal ? row.controlAuthRate : null)})</td>
                <td>{row.isProtected ? row.breached ? "Below minimum" : "Protected" : "No"}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>}
        <h3>Historical routing replay</h3>
        <p>Routes are replayed on {replay.totalTransactions} baseline inputs. Approval rates come from separate observations on each processor.</p>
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
                {replay.cohorts.map((c) => (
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
            {data.diff.map((d) => (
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
      </details>
    </section>
  );
};
