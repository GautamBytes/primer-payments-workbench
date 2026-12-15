import React, { useEffect, useMemo, useState } from "react";
import { VAULT_AS_OF_DATE, type VaultCutoverPayload, type VaultInstrumentStatus } from "../../shared/types";
import {
  cutOverEligibleVault,
  fetchVaultCutover,
  importVaultManifestPreset,
  runVaultRenewals
} from "../api";

import "./vault.css";

const statusView = {
  READY_FOR_CUTOVER: { group: "ready", label: "Ready to move", advice: "The vault token and network reference are verified. Move this subscription to Checkout EU." },
  CUT_OVER_TO_NEW: { group: "ready", label: "Moved", advice: "Checkout EU can process future renewals. Keep any completed renewal on its original receipt." },
  BLOCKED_MISSING_REF_KEEP_OLD: { group: "legacy", label: "Keep on Adyen", advice: "The original network transaction reference is missing. Keep Adyen EU until the corrected import arrives." },
  NEEDS_REVIEW_AMBIGUOUS: { group: "review", label: "Ambiguous match", advice: "Two tokens match this subscription. Confirm the correct token before charging." },
  NEEDS_REVIEW_CONFLICT: { group: "review", label: "Version conflict", advice: "Two imports disagree. Verify the expiry and network reference before charging." },
  NEEDS_REVIEW_NO_ROUTE: { group: "review", label: "No valid route", advice: "The old token expired and the new route lacks a network reference. Verify the credential before charging." },
  NOT_IMPORTED_KEEP_OLD: { group: "unimported", label: "Awaiting import", advice: "The vault import is incomplete. Keep Adyen EU until the token is available." }
} as const satisfies Record<VaultInstrumentStatus, { group: string; label: string; advice: string }>;

const processors = { psp_a: "Adyen EU", psp_b: "Checkout EU", REVIEW_HOLD: "On hold" };
const date = (value: string) =>
  new Date(value).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const money = (minor: number, currency: string) =>
  (minor / 100).toLocaleString("en-GB", { style: "currency", currency, minimumFractionDigits: 0 });

type FilterKind = "FOCUS" | "BLOCKED" | "REVIEW" | "ELIGIBLE" | "ALL";

export const VaultCutoverView: React.FC<{ resetEpoch: number }> = ({ resetEpoch }) => {
  const [data, setData] = useState<VaultCutoverPayload | null>(null);
  const [filter, setFilter] = useState<FilterKind>("FOCUS");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setSelectedId(null);
    setFilter("FOCUS");
    setNotice(null);
    setError(null);
    setData(null);
    void fetchVaultCutover().then((res) => {
      if (!active) return;
      if (res.ok) {
        setData(res.data);
        const first = res.data.subscriptions.find(s => s.status === "BLOCKED_MISSING_REF_KEEP_OLD")
          ?? res.data.subscriptions.find(s => s.status === "NEEDS_REVIEW_NO_ROUTE");
        setSelectedId(first?.subscriptionId ?? null);
      } else setError(res.error ?? "Unable to load subscriptions.");
    }).catch(() => { if (active) setError("Unable to load subscriptions. Refresh to retry."); });
    return () => { active = false; };
  }, [resetEpoch]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not complete the request.");
    } finally {
      setBusy(false);
    }
  };

  const moveEligible = async () => {
    const res = await cutOverEligibleVault();
    if (!res.ok) throw new Error(res.error ?? "Could not switch processors.");
    setData(res.data.vault);
    setNotice(`Cut over ${res.data.movedCount} eligible subscriptions to Checkout EU.`);
  };

  const importFile = async (preset: "corrected_v2" | "stale_v1") => {
    const res = await importVaultManifestPreset(preset);
    if (!res.ok) throw new Error(res.error ?? "Could not import the manifest.");
    setData(res.data.vault);
    const log = res.data.importLog;
    setNotice(`Manifest v${log.manifestVersion} · ${log.appliedCount} updated, ${log.unchangedCount} unchanged, ${log.skippedOlderCount} older rows ignored.`);
  };

  const renew = async (wave: "TOMORROW_WAVE_1" | "ALL_TOMORROW") => {
    const res = await runVaultRenewals(wave);
    if (!res.ok) throw new Error(res.error ?? "Could not process renewals.");
    setData(res.data.vault);
    const s = res.data.runSummary;
    setNotice(`${s.chargedNew} charged on new processor, ${s.chargedOld} charged on old processor, ${s.idempotentSkipped} already paid, ${s.heldForReview} held for review.`);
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
    // FOCUS: put blocked missing-ref & review rows FIRST so risk cohorts are immediately visible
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

  if (!data) return <div role="status">{error ?? "Loading subscriptions…"}</div>;

  const { summary: sum, subscriptions } = data;
  const selected = subscriptions.find(s => s.subscriptionId === selectedId)
    ?? subscriptions[0];
  const readiness = sum.totalSubscriptions ? Math.round(100 * sum.readyToRenewNewCount / sum.totalSubscriptions) : 0;
  const due = subscriptions.filter(s => s.renewalWave !== "NEXT_WEEK");
  const outstanding = due.filter(s => s.status === "BLOCKED_MISSING_REF_KEEP_OLD" && !s.chargeCount && !s.pendingChargeProcessor);
  const totals = new Map<string, number>();
  for (const s of outstanding) totals.set(s.currency, (totals.get(s.currency) ?? 0) + s.amountMinor);

  const actions = [
    { id: "cutover", label: "Move eligible", invoke: moveEligible },
    { id: "run-w1", label: "Run wave 1", invoke: () => renew("TOMORROW_WAVE_1") },
    { id: "import-v2", label: "Import corrections", invoke: () => importFile("corrected_v2") },
    { id: "run-all", label: "Run all renewals", invoke: () => renew("ALL_TOMORROW") },
    { id: "import-v1", label: "Replay v1", invoke: () => importFile("stale_v1") }
  ] as const;
  const next = sum.cutOverCount < sum.readyToRenewNewCount ? "cutover"
    : !sum.blockedDueTomorrowCount ? "run-all"
    : sum.totalSuccessfulCharges ? "import-v2" : "run-w1";

  return (
    <section className="vault-view" aria-label="Vault Cutover Readiness">
      <div className="scene-head">
        <div>
          <h2>Vault migration</h2>
          <p>Check who can renew on Checkout EU before switching processors.</p>
        </div>
        <span className="vault-date">Simulation · {date(VAULT_AS_OF_DATE)}</span>
      </div>
      <div className="vault-tools" data-testid="vault-toolbar">
        {actions.map(({ id, label, invoke }) => (
          <button key={id} type="button" className={`btn ${id === next ? "btn-primary" : ""}`}
            data-testid={`vault-${id}-btn`} disabled={busy} onClick={() => void run(invoke)}>
            {label}
          </button>
        ))}
      </div>
      {error && <div className="banner danger" role="alert">{error}</div>}
      <div className="vault-board" data-testid="vault-kpi-grid">
        <div className="vault-overview">
          <div className="vault-figures">
            <div>
              Imported into vault
              <div data-testid="vault-imported-kpi"><strong>{sum.importedPct}%</strong>{" "}({sum.importedCount}/{sum.totalSubscriptions})</div>
            </div>
            <div>
              Ready for Checkout EU
              <div data-testid="vault-ready-kpi"><strong>{readiness}%</strong>{" "}({sum.readyToRenewNewCount}/{sum.totalSubscriptions})</div>
            </div>
          </div>
          <div className="vault-map" role="group" aria-label="Select a subscription to inspect">
            {subscriptions.map(s => {
              const info = statusView[s.status];
              const title = `${s.subscriptionId} · ${info.label} · ${money(s.amountMinor, s.currency)}`;
              return <button type="button" key={s.subscriptionId} title={title} aria-label={title}
                data-group={info.group} data-testid={`vault-dot-${s.subscriptionId}`}
                aria-pressed={selected?.subscriptionId === s.subscriptionId}
                onClick={() => setSelectedId(s.subscriptionId)} />;
            })}
          </div>
          <div className="vault-key">
            <span data-group="ready">{sum.readyToRenewNewCount} ready</span>
            <span data-group="legacy" data-testid="vault-blocked-kpi">{sum.blockedDueTomorrowCount} need Adyen</span>
            <span data-group="review" data-testid="vault-review-kpi">{sum.needsReviewCount} in review</span>
            <span data-group="unimported">{sum.notImportedCount} awaiting import</span>
          </div>
          <div className="vault-impact" data-testid="vault-blocked-banner" role="status">
            <span>{outstanding.length
              ? `${outstanding.length} upcoming renewals need Adyen EU until references arrive.`
              : sum.blockedDueTomorrowCount
                ? "No unprocessed renewals left in the missing reference group."
                : "All missing references for the Adyen fallback group are resolved."}</span>
            <strong data-testid="vault-outstanding-value">{Array.from(totals, ([cur, amount]) => money(amount, cur)).join(" + ")}</strong>
          </div>
        </div>
        {selected && (
          <aside className="vault-detail" aria-live="polite" data-testid="vault-inspector" id="vault-inspector" tabIndex={-1}>
            <div className="vault-caption">Subscription inspector <span>{selected.subscriptionId}</span></div>
            <h3>{selected.planName} <span>{money(selected.amountMinor, selected.currency)}</span></h3>
            <dl>
              <div><dt>Renewal date</dt><dd>{date(selected.renewalDueDate)}</dd></div>
              <div><dt>Current route</dt><dd>{processors[selected.activeRoute]}</dd></div>
              <div><dt>Network reference</dt><dd>{selected.originalNetworkTransactionId ? "Verified" : "Missing"}</dd></div>
              <div><dt>Renewal charges</dt><dd>{selected.pendingChargeProcessor
                ? "Pending on " + processors[selected.pendingChargeProcessor]
                : selected.chargeCount + (selected.lastChargeProcessor ? " on " + processors[selected.lastChargeProcessor] : "")}</dd></div>
            </dl>
            <div key={selected.subscriptionId + selected.status} className="vault-advice" data-group={statusView[selected.status].group}>
              <strong>{statusView[selected.status].label}</strong> · {statusView[selected.status].advice}
            </div>
          </aside>
        )}
        <div className="vault-ledger">
          <span><strong>{sum.cutOverCount}</strong> moved to Checkout EU</span>
          <span><strong data-testid="vault-charges-kpi">{sum.totalSuccessfulCharges}</strong> charged out of {due.length} due tomorrow</span>
          <span><strong>{sum.duplicateChargeCount}</strong> duplicates</span>
          <small>psp_a: {sum.chargesOnOldProcessor} · psp_b: {sum.chargesOnNewProcessor} · dups: {sum.duplicateChargeCount}</small>
        </div>
      </div>
      <div role="status" className="vault-note" data-testid="vault-notice-banner">
        {busy ? "Updating…" : notice ?? "Each dot is a subscription. Select one to inspect its route and renewal details."}
        {sum.pendingRenewalCount > 0 && ` ${sum.pendingRenewalCount} pending.`}
      </div>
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

      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Subscription records</h2>
            <p className="card-sub">
              Opaque test tokens joined to renewal waves, processor requirements, and network
              transaction references.
            </p>
          </div>
        </div>

        <div className="chip-row" role="group" aria-label="Filter subscriptions">
          {(
            [
              ["FOCUS", "Upcoming & exceptions"],
              ["BLOCKED", `Missing reference (${sum?.blockedMissingRefCount ?? 0})`],
              ["REVIEW", `Needs Review (${sum?.needsReviewCount ?? 0})`],
              ["ELIGIBLE", `Ready or moved (${sum?.readyToRenewNewCount ?? 0})`],
              ["ALL", `All (${sum?.totalSubscriptions ?? 0})`]
            ] as Array<[FilterKind, string]>
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              aria-pressed={filter === key}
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
                    <button type="button" className="vault-record mono"
                      onClick={() => {
                        setSelectedId(s.subscriptionId);
                        document.getElementById("vault-inspector")?.focus();
                      }}>{s.subscriptionId}</button>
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
                      <span
                        className={`status-dot ${
                          s.status === "CUT_OVER_TO_NEW" || s.status === "READY_FOR_CUTOVER"
                            ? "success"
                            : s.status === "BLOCKED_MISSING_REF_KEEP_OLD" ||
                                s.status === "NOT_IMPORTED_KEEP_OLD"
                              ? "warning"
                              : "danger"
                        }`}
                        aria-hidden="true"
                      />
                      {statusView[s.status].label}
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
          <span className="toolbar-group">
            <span className="pill pill-neutral mono">
              {data?.importLogs.length ?? 0} imports · psp_a={data?.processorLedgers.psp_a_count ?? 0} ·
              psp_b={data?.processorLedgers.psp_b_count ?? 0}
            </span>
            <span className="drawer-chevron drawer-chevron-closed">Show details ▾</span>
            <span className="drawer-chevron drawer-chevron-open">Hide details ▴</span>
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
