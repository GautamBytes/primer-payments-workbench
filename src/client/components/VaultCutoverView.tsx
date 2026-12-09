import React, { useEffect, useMemo, useState } from "react";
import type { VaultCutoverPayload } from "../../shared/types";
import {
  cutOverEligibleVault,
  fetchVaultCutover,
  importVaultManifestPreset,
  runVaultRenewals
} from "../api";

type FilterKind = "FOCUS" | "BLOCKED" | "REVIEW" | "ELIGIBLE" | "ALL";

export const VaultCutoverView: React.FC<{ resetEpoch: number }> = ({ resetEpoch }) => {
  const [data, setData] = useState<VaultCutoverPayload | null>(null);
  const [filter, setFilter] = useState<FilterKind>("FOCUS");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const load = async () => {
    const res = await fetchVaultCutover();
    if (res.ok) setData(res.data);
  };

  useEffect(() => {
    setNotice(null);
    void load();
  }, [resetEpoch]);

  const handleCutOver = async () => {
    setBusy(true);
    try {
      const res = await cutOverEligibleVault();
      if (res.ok) {
        setData(res.data.vault);
        setNotice(
          `Cut over ${res.data.movedCount} eligible subscription(s) to Checkout EU (psp_b). Blocked and review-held renewals stayed protected.`
        );
      }
    } finally {
      setBusy(false);
    }
  };

  const handleImport = async (preset: "corrected_v2" | "stale_v1") => {
    setBusy(true);
    try {
      const res = await importVaultManifestPreset(preset);
      if (res.ok) {
        setData(res.data.vault);
        const l = res.data.importLog;
        setNotice(
          `Imported ${l.manifestName} (v${l.manifestVersion}): ${l.appliedCount} updated, ${l.unchangedCount} unchanged, ${l.skippedOlderCount} older rows ignored.`
        );
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRunRenewals = async (wave: "TOMORROW_WAVE_1" | "ALL_TOMORROW") => {
    setBusy(true);
    try {
      const res = await runVaultRenewals(wave);
      if (res.ok) {
        setData(res.data.vault);
        const s = res.data.runSummary;
        setNotice(
          `Renewals (${s.wave}): ${s.chargedNew} charged on new processor (psp_b), ${s.chargedOld} charged on old processor (psp_a), ${s.idempotentSkipped} already charged (idempotent skip), ${s.heldForReview} held in review.`
        );
      }
    } finally {
      setBusy(false);
    }
  };

  const visibleSubs = useMemo(() => {
    if (!data) return [];
    const list = data.subscriptions;
    if (filter === "ALL") return list;
    if (filter === "BLOCKED") {
      return list.filter((s) => s.status === "BLOCKED_MISSING_REF_KEEP_OLD");
    }
    if (filter === "REVIEW") {
      return list.filter((s) => s.status.startsWith("NEEDS_REVIEW_"));
    }
    if (filter === "ELIGIBLE") {
      return list.filter((s) => s.status === "READY_FOR_CUTOVER" || s.status === "CUT_OVER_TO_NEW");
    }
    // FOCUS: put blocked missing-ref & review rows FIRST so the key risk cohorts are immediately visible at 1440px
    const priority = (status: string) => {
      if (status === "BLOCKED_MISSING_REF_KEEP_OLD") return 0;
      if (status.startsWith("NEEDS_REVIEW_")) return 1;
      if (status === "NOT_IMPORTED_KEEP_OLD") return 2;
      return 3;
    };
    return list
      .filter(
        (s) =>
          s.renewalWave === "TOMORROW_WAVE_1" ||
          s.renewalWave === "TOMORROW_WAVE_2" ||
          s.status.startsWith("NEEDS_REVIEW_") ||
          !s.importedIntoVault
      )
      .sort((a, b) => priority(a.status) - priority(b.status));
  }, [data, filter]);

  const sum = data?.summary;

  return (
    <section aria-label="Vault Cutover Readiness">
      <div className="toolbar" data-testid="vault-toolbar">
        <div className="toolbar-group">
          <button
            type="button"
            className="btn btn-primary"
            data-testid="vault-cutover-btn"
            disabled={busy || !data}
            onClick={() => void handleCutOver()}
          >
            Cut Over Eligible
          </button>
          <button
            type="button"
            className="btn"
            data-testid="vault-run-w1-btn"
            disabled={busy || !data}
            onClick={() => void handleRunRenewals("TOMORROW_WAVE_1")}
          >
            Run Wave 1 Renewals
          </button>
          <button
            type="button"
            className="btn btn-primary"
            data-testid="vault-import-v2-btn"
            disabled={busy || !data}
            onClick={() => void handleImport("corrected_v2")}
          >
            Import Corrected Manifest (v2)
          </button>
          <button
            type="button"
            className="btn"
            data-testid="vault-run-all-btn"
            disabled={busy || !data}
            onClick={() => void handleRunRenewals("ALL_TOMORROW")}
          >
            Run / Rerun All Tomorrow Renewals
          </button>
        </div>

        <div className="toolbar-group">
          <button
            type="button"
            className="btn btn-sm"
            data-testid="vault-import-v1-btn"
            disabled={busy || !data}
            onClick={() => void handleImport("stale_v1")}
          >
            Replay Older Manifest (v1)
          </button>
        </div>
      </div>

      {/* Prominent Imported vs. Ready-to-Renew Split KPIs */}
      {sum && (
        <div className="kpi-grid" data-testid="vault-kpi-grid">
          <div className="kpi-card">
            <div className="kpi-label">Imported into Primer Vault</div>
            <div className="kpi-value tabular" data-testid="vault-imported-kpi">
              {sum.importedPct}% ({sum.importedCount}/{sum.totalSubscriptions})
            </div>
            <div className="kpi-sub">Manifest export count alone hides renewal gaps</div>
          </div>

          <div className="kpi-card emphasis-ok">
            <div className="kpi-label">Ready to Renew on New Route</div>
            <div className="kpi-value tabular" data-testid="vault-ready-kpi">
              {sum.readyToRenewNewCount}/{sum.totalSubscriptions}
            </div>
            <div className="kpi-sub mono">Cut over to psp_b: {sum.cutOverCount}</div>
          </div>

          <div
            className={`kpi-card ${sum.blockedDueTomorrowCount > 0 ? "emphasis-warn" : "emphasis-ok"}`}
          >
            <div className="kpi-label">Blocked Tomorrow (Missing Ref)</div>
            <div className="kpi-value tabular" data-testid="vault-blocked-kpi">
              {sum.blockedDueTomorrowCount}
            </div>
            <div className="kpi-sub">
              {sum.blockedDueTomorrowCount > 0
                ? "Missing originalNetworkTransactionId · kept on valid psp_a"
                : "All corrected references verified"}
            </div>
          </div>

          <div className="kpi-card emphasis-danger">
            <div className="kpi-label">Quarantined for Review</div>
            <div className="kpi-value tabular" data-testid="vault-review-kpi">
              {sum.needsReviewCount}
            </div>
            <div className="kpi-sub">Ambiguous, conflicting, or no usable route</div>
          </div>

          <div className={`kpi-card ${sum.duplicateChargeCount > 0 ? "emphasis-danger" : ""}`}>
            <div className="kpi-label">Simulated Renewal Charges</div>
            <div className="kpi-value tabular" data-testid="vault-charges-kpi">
              {sum.totalSuccessfulCharges}
            </div>
            <div className="kpi-sub mono">
              psp_a: {sum.chargesOnOldProcessor} · psp_b: {sum.chargesOnNewProcessor} · dups:{" "}
              {sum.duplicateChargeCount}
              {sum.pendingRenewalCount > 0 ? ` · pending: ${sum.pendingRenewalCount}` : ""}
            </div>
          </div>
        </div>
      )}

      {sum && sum.duplicateChargeCount > 0 && (
        <div className="banner danger" data-testid="vault-duplicate-banner" role="alert">
          <div>
            <div className="banner-title">
              Cross-PSP duplicate renewal charge detected ({sum.duplicateChargeCount} extra charge
              {sum.duplicateChargeCount === 1 ? "" : "s"})
            </div>
            <div className="banner-detail">
              Independent processor ledgers (<code className="mono">psp_a</code> and{" "}
              <code className="mono">psp_b</code>) recorded multiple approved charges for:{" "}
              <strong className="mono">
                {data?.processorLedgers.duplicateSubscriptions.join(", ") || "flagged subscription"}
              </strong>
              .
            </div>
          </div>
          <span className="pill pill-danger">DUPLICATE ALERT</span>
        </div>
      )}

      {sum && sum.blockedDueTomorrowCount > 0 && (
        <div className="banner warning" data-testid="vault-blocked-banner" role="status">
          <div>
            <div className="banner-title">
              Import reports {sum.importedPct}% complete, but {sum.blockedDueTomorrowCount} renewals
              due tomorrow lack a required network transaction reference
            </div>
            <div className="banner-detail">
              Checkout EU (<code className="mono">psp_b</code>) requires{" "}
              <code className="mono">originalNetworkTransactionId</code> for MIT recurring charges.
              Those {sum.blockedDueTomorrowCount} subscriptions stay safely on valid Adyen EU (
              <code className="mono">psp_a</code>) until a corrected manifest arrives;{" "}
              {sum.needsReviewCount} ambiguous/conflicting/unroutable credentials stay in{" "}
              <strong>Review Hold</strong>.
            </div>
          </div>
          <span className="pill pill-warning">STAGED CUTOVER GUARD</span>
        </div>
      )}

      {notice && (
        <div className="banner info" data-testid="vault-notice-banner" role="status">
          <div className="banner-detail">{notice}</div>
        </div>
      )}

      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Subscription Credentials &amp; Renewal Route Assignments</h2>
            <p className="card-sub">
              Opaque test tokens joined to renewal waves, processor capabilities, and network
              transaction references.
            </p>
          </div>
        </div>

        <div className="chip-row" role="group" aria-label="Filter subscriptions">
          {(
            [
              ["FOCUS", "Tomorrow & Review Focus"],
              ["BLOCKED", `Blocked Missing Ref (${sum?.blockedMissingRefCount ?? 0})`],
              ["REVIEW", `Needs Review (${sum?.needsReviewCount ?? 0})`],
              ["ELIGIBLE", `Eligible / Cut Over (${sum?.readyToRenewNewCount ?? 0})`],
              ["ALL", `All (${sum?.totalSubscriptions ?? 0})`]
            ] as Array<[FilterKind, string]>
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`chip ${filter === key ? "active" : ""}`}
              onClick={() => setFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="table-scroll">
          <table className="data-table" data-testid="vault-subs-table">
            <thead>
              <tr>
                <th>Subscription</th>
                <th>Wave / Due</th>
                <th>Vault Token</th>
                <th>Network Tx Ref</th>
                <th>Status</th>
                <th>Active Route</th>
                <th>Charges</th>
              </tr>
            </thead>
            <tbody>
              {visibleSubs.map((s) => (
                <tr
                  key={s.subscriptionId}
                  data-testid={`vault-row-${s.subscriptionId}`}
                  className={
                    s.status.startsWith("NEEDS_REVIEW_")
                      ? "row-breach"
                      : s.status === "BLOCKED_MISSING_REF_KEEP_OLD"
                        ? "row-warn"
                        : ""
                  }
                >
                  <td>
                    <strong className="mono">{s.subscriptionId}</strong>
                    <div className="card-sub">
                      {s.scheme} · {(s.amountMinor / 100).toFixed(2)} {s.currency} (v{s.manifestVersion})
                    </div>
                  </td>
                  <td className="mono">
                    {s.renewalWave}
                    <div className="card-sub">{s.renewalDueDate}</div>
                  </td>
                  <td className="mono">{s.vaultToken ?? "(not imported)"}</td>
                  <td className="mono">
                    {s.originalNetworkTransactionId ?? (
                      <span style={{ color: "var(--danger)", fontWeight: 700 }}>MISSING</span>
                    )}
                  </td>
                  <td>
                    <span
                      className={`pill ${
                        s.status === "CUT_OVER_TO_NEW" || s.status === "READY_FOR_CUTOVER"
                          ? "pill-success"
                          : s.status === "BLOCKED_MISSING_REF_KEEP_OLD" ||
                              s.status === "NOT_IMPORTED_KEEP_OLD"
                            ? "pill-warning"
                            : "pill-danger"
                      }`}
                    >
                      {s.status}
                    </span>
                  </td>
                  <td className="mono">{s.activeRoute}</td>
                  <td className="mono">
                    {s.pendingChargeProcessor
                      ? `PENDING (${s.pendingChargeProcessor})`
                      : `${s.chargeCount} ${s.lastChargeProcessor ? `(${s.lastChargeProcessor})` : ""}`}
                    {s.duplicateChargeDetected ? " · DUP" : ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <details className="tech-drawer" data-testid="vault-import-drawer">
        <summary>
          <span>Manifest import history &amp; local processor charge ledgers</span>
          <span className="pill pill-neutral mono">
            {data?.importLogs.length ?? 0} imports · psp_a={data?.processorLedgers.psp_a_count ?? 0} ·
            psp_b={data?.processorLedgers.psp_b_count ?? 0}
          </span>
        </summary>
        <div className="tech-drawer-body">
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Manifest</th>
                  <th>Version</th>
                  <th>Applied</th>
                  <th>Unchanged (Replay)</th>
                  <th>Skipped Older</th>
                  <th>Flagged Review</th>
                </tr>
              </thead>
              <tbody>
                {data?.importLogs.map((l) => (
                  <tr key={l.importId}>
                    <td className="mono">{l.manifestName}</td>
                    <td className="mono">v{l.manifestVersion}</td>
                    <td className="mono">{l.appliedCount}</td>
                    <td className="mono">{l.unchangedCount}</td>
                    <td className="mono">{l.skippedOlderCount}</td>
                    <td className="mono">{l.flaggedReviewCount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </details>
    </section>
  );
};
