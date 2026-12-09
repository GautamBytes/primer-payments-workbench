import React, { useEffect, useState } from "react";
import type { AgenticWorkbenchPayload } from "../../shared/types";
import {
  confirmFreshAgenticChallenge,
  deliverAgenticCallback,
  expireAgenticChallenge,
  fetchAgenticState,
  startCheckoutViaAlpha,
  startCheckoutViaBeta,
  updateAgenticCart
} from "../api";

function formatEur(minor: number): string {
  const value = minor / 100;
  return minor % 100 === 0 ? `€${value.toFixed(0)}` : `€${value.toFixed(2)}`;
}

export const AgenticCheckoutView: React.FC<{ resetEpoch: number }> = ({ resetEpoch }) => {
  const [data, setData] = useState<AgenticWorkbenchPayload | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: "info" | "danger" | "success"; text: string } | null>(
    null
  );

  const load = async (checkoutId?: string | null) => {
    const res = await fetchAgenticState(checkoutId ?? selectedId);
    if (res.ok) {
      setData(res.data);
      if (res.data.activeCheckout) {
        setSelectedId(res.data.activeCheckout.checkoutId);
      }
    }
  };

  useEffect(() => {
    setNotice(null);
    setSelectedId(null);
    void load(null);
  }, [resetEpoch]);

  const active = data?.activeCheckout ?? null;
  const origChallenge = active?.challenges[0] ?? null;

  const handleStartAlpha = async (intentId = "alpha_intent_studio_001") => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await startCheckoutViaAlpha(intentId);
      if (res.ok) {
        setData(res.data.agentic);
        setSelectedId(res.data.agentic.activeCheckout?.checkoutId ?? null);
        setNotice({
          kind: "info",
          text: res.data.replayed
            ? `Agent retry via Mock Adapter A returned existing checkout ${res.data.agentic.activeCheckout?.checkoutId} (order: ${res.data.agentic.activeCheckout?.order?.orderId ?? "pending"}).`
            : `Mock Adapter A normalized checkout ${res.data.agentic.activeCheckout?.checkoutId}; processor returned SHOPPER_ACTION_REQUIRED.`
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleStartBeta = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const token = `beta_intent_${Date.now()}`;
      const res = await startCheckoutViaBeta(token);
      if (res.ok) {
        setData(res.data.agentic);
        setSelectedId(res.data.agentic.activeCheckout?.checkoutId ?? null);
        setNotice({
          kind: "info",
          text: `Mock Adapter B normalized checkout ${res.data.agentic.activeCheckout?.checkoutId}; processor returned SHOPPER_ACTION_REQUIRED.`
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleUpdateCart = async () => {
    if (!active) return;
    setBusy(true);
    try {
      const res = await updateAgenticCart(active.checkoutId);
      if (res.data?.agentic) {
        setData(res.data.agentic);
      }
      if (res.ok) {
        setNotice(null);
      } else {
        setNotice({
          kind: "danger",
          text: `${res.errorCode || "BLOCKED"}: ${res.error || "Cart update rejected."}`
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleDeliverCallback = async (challengeId?: string, label?: string) => {
    if (!active) return;
    setBusy(true);
    try {
      const res = await deliverAgenticCallback(active.checkoutId, challengeId);
      if (res.data?.agentic) {
        setData(res.data.agentic);
      }
      if (!res.ok) {
        setNotice(null);
      } else {
        setNotice({
          kind: "success",
          text: `${label || "Callback"} outcome: ${res.data.outcome}.`
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmFresh = async () => {
    if (!active) return;
    setBusy(true);
    try {
      const res = await confirmFreshAgenticChallenge(active.checkoutId);
      if (res.ok) {
        setData(res.data.agentic);
        setNotice({
          kind: "info",
          text: `Shopper confirmed updated cart; fresh challenge ${res.data.challengeId} issued.`
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleExpire = async () => {
    if (!active) return;
    setBusy(true);
    try {
      const res = await expireAgenticChallenge(active.checkoutId);
      if (res.ok) {
        setData(res.data.agentic);
        setNotice({
          kind: "info",
          text: `Moved active challenge deadline past expiry. Delivering callback will now reject without charging.`
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const isReconfirmState =
    active?.status === "AWAITING_FRESH_CONFIRMATION" ||
    active?.status === "CART_UPDATED_RECONFIRM_REQUIRED";
  const isCompleted = active?.status === "COMPLETED";
  const isExpired = active?.status === "EXPIRED";
  const isInFlight = active?.status === "PAYMENT_IN_FLIGHT";

  // Single visually clear next valid action at every step of the handoff
  const nextStepAction: "confirmFresh" | "deliverActive" | "none" = !active
    ? "none"
    : isReconfirmState
      ? "confirmFresh"
      : active.status === "AWAITING_SHOPPER_ACTION"
        ? "deliverActive"
        : "none";

  const alphaView = data?.adapterViews.alpha as
    | {
        handoff_state?: string;
        cart_rev?: number;
        total_minor?: number;
        order_ref?: string | null;
        payment_ref?: string | null;
      }
    | null
    | undefined;
  const betaView = data?.adapterViews.beta as
    | {
        lifecycleStatus?: string;
        basketSnapshot?: { revision?: number; amountMinor?: number };
        fulfillment?: { orderId?: string; chargeId?: string } | null;
      }
    | null
    | undefined;

  const parityVerified = Boolean(
    alphaView &&
      betaView &&
      alphaView.handoff_state === betaView.lifecycleStatus &&
      alphaView.cart_rev === betaView.basketSnapshot?.revision &&
      alphaView.total_minor === betaView.basketSnapshot?.amountMinor &&
      (alphaView.order_ref ?? null) === (betaView.fulfillment?.orderId ?? null) &&
      (alphaView.payment_ref ?? null) === (betaView.fulfillment?.chargeId ?? null)
  );

  const checkoutChargesCount = active?.order ? 1 : 0;
  const checkoutOrdersCount = active?.order ? 1 : 0;

  return (
    <section aria-label="Agentic Checkout Handoff">
      <div className="toolbar" data-testid="agentic-toolbar">
        <div className="toolbar-group">
          <button
            type="button"
            className={`btn ${!active ? "btn-primary" : "btn-subtle"}`}
            data-testid="agent-start-alpha"
            disabled={busy}
            onClick={() => void handleStartAlpha("alpha_intent_studio_001")}
          >
            Start via Mock Adapter A (Alpha)
          </button>
          <button
            type="button"
            className="btn btn-subtle"
            data-testid="agent-start-beta"
            disabled={busy}
            onClick={() => void handleStartBeta()}
          >
            Start via Mock Adapter B (Beta)
          </button>
          {active && (
            <button
              type="button"
              className="btn btn-subtle"
              data-testid="agent-retry-alpha"
              disabled={busy}
              onClick={() => void handleStartAlpha(active.intentId)}
            >
              Retry Same Agent Intent
            </button>
          )}
        </div>

        <div className="toolbar-group">
          <span className="pill pill-neutral mono" data-testid="agentic-order-count">
            Orders: {data?.totalOrdersCount ?? 0}
          </span>
          <span className="pill pill-neutral mono" data-testid="agentic-charge-count">
            PSP B Charges: {data?.pspBChargeCount ?? 0}
          </span>
        </div>
      </div>

      {notice && (
        <div className={`banner ${notice.kind}`} data-testid="agentic-notice-banner" role="status">
          <div className="banner-detail">{notice.text}</div>
        </div>
      )}

      {!active ? (
        <div className="card">
          <h2 className="card-title">Normalized Agentic Checkout Handoff (Mock Adapters)</h2>
          <p className="card-sub">
            Start a checkout through <strong>Mock Adapter A (Protocol Alpha — snake_case)</strong>{" "}
            or <strong>Mock Adapter B (Protocol Beta — camelCase)</strong>. Both normalize into one
            merchant checkout state machine backed by the local Auth Simulator and Checkout EU (
            <code className="mono">psp_b</code>).
          </p>
        </div>
      ) : (
        <>
          {/* Hero Verdict Panel — Leads with €149 → €229, Fresh confirmation required, and 0 charges */}
          <div
            className={`hero-verdict ${
              isCompleted
                ? "success"
                : isReconfirmState || isExpired
                  ? "danger"
                  : "info"
            }`}
            data-testid="agentic-status-banner"
          >
            <div className="hero-top">
              <div>
                <div className="hero-eyebrow mono">
                  CHECKOUT {active.checkoutId} · {active.originAdapter} (MOCK ADAPTER)
                </div>
                <h2 className="hero-heading">
                  {isReconfirmState ? (
                    <>
                      <span className="tabular">
                        {formatEur(origChallenge?.amountMinor ?? active.amountMinor)} →{" "}
                        {formatEur(active.amountMinor)}
                      </span>{" "}
                      · Fresh confirmation required
                    </>
                  ) : isCompleted && active.order ? (
                    <>
                      Order completed ·{" "}
                      <span className="tabular">{formatEur(active.order.amountMinor)}</span> (rev{" "}
                      {active.order.cartRevision})
                    </>
                  ) : isExpired ? (
                    <>Handoff expired · zero charges recorded</>
                  ) : isInFlight ? (
                    <>
                      Payment attempt in flight ·{" "}
                      <span className="tabular">{formatEur(active.amountMinor)}</span> (rev{" "}
                      {active.cartRevision})
                    </>
                  ) : (
                    <>
                      Shopper authentication required ·{" "}
                      <span className="tabular">{formatEur(active.amountMinor)}</span> (rev{" "}
                      {active.cartRevision})
                    </>
                  )}
                </h2>
              </div>
              <span
                className={`pill mono ${
                  isCompleted
                    ? "pill-success"
                    : isReconfirmState || isExpired
                      ? "pill-danger"
                      : "pill-lavender"
                }`}
                data-testid="agentic-status-pill"
              >
                {active.status}
              </span>
            </div>

            {isReconfirmState ? (
              <div className="hero-metrics">
                <div className="hero-stat emphasis-orange">
                  <div className="hero-stat-label">Cart Total Changed</div>
                  <div className="hero-stat-value tabular">
                    {formatEur(origChallenge?.amountMinor ?? active.amountMinor)} →{" "}
                    {formatEur(active.amountMinor)}
                  </div>
                  <div className="hero-stat-sub mono">
                    rev {origChallenge?.cartRevision ?? 1} → rev {active.cartRevision}
                  </div>
                </div>

                <div className="hero-stat emphasis-danger">
                  <div className="hero-stat-label">Handoff Gate</div>
                  <div className="hero-stat-value" style={{ fontSize: 18 }}>
                    Fresh confirmation required
                  </div>
                  <div className="hero-stat-sub">
                    Stale rev {origChallenge?.cartRevision ?? 1} challenge cannot authorize rev{" "}
                    {active.cartRevision}
                  </div>
                </div>

                <div className="hero-stat">
                  <div className="hero-stat-label">Processor &amp; Order Ledger</div>
                  <div className="hero-stat-value tabular">
                    {checkoutChargesCount} charges · {checkoutOrdersCount} orders
                  </div>
                  <div className="hero-stat-sub">Order kept uncharged until fresh auth completes</div>
                </div>
              </div>
            ) : isCompleted && active.order ? (
              <div className="hero-metrics">
                <div className="hero-stat emphasis-ok">
                  <div className="hero-stat-label">Persisted Order</div>
                  <div className="hero-stat-value mono" style={{ fontSize: 18 }}>
                    {active.order.orderId}
                  </div>
                  <div className="hero-stat-sub mono">
                    rev {active.order.cartRevision} · {formatEur(active.order.amountMinor)}
                  </div>
                </div>
                <div className="hero-stat">
                  <div className="hero-stat-label">Authorized Charge ({active.order.processorId})</div>
                  <div className="hero-stat-value mono" style={{ fontSize: 18 }}>
                    {active.order.chargeId}
                  </div>
                  <div className="hero-stat-sub">Bound proof verified · idempotent on retries</div>
                </div>
                <div className="hero-stat">
                  <div className="hero-stat-label">Ledger Consistency</div>
                  <div className="hero-stat-value tabular">1 charge · 1 order</div>
                  <div className="hero-stat-sub">Cart, charge, and order revisions match</div>
                </div>
              </div>
            ) : null}

            <p className="hero-detail">
              {active.lastErrorReason ||
                (active.order
                  ? `Completed cleanly at cart rev ${active.order.cartRevision}: order ${active.order.orderId} · charge ${active.order.chargeId} (${formatEur(active.order.amountMinor)}).`
                  : `Bound challenge ${active.activeChallengeId} · rev ${active.cartRevision} (${formatEur(active.amountMinor)}) · zero charges recorded.`)}
            </p>
          </div>

          <div className="split-2">
            {/* Left: Shopper Handoff Controls, Cart Items & Persisted Audit Log */}
            <div className="card-quiet" style={{ marginBottom: 0 }}>
              <div className="card-header">
                <div>
                  <h2 className="card-title">Shopper Handoff &amp; Challenge Controls</h2>
                  <p className="card-sub">
                    Every challenge binds merchant, checkout ID, exact cart revision, amount, and
                    currency.
                  </p>
                </div>
                <span className="pill pill-neutral mono">
                  rev {active.cartRevision} · {formatEur(active.amountMinor)}
                </span>
              </div>

              <div className="diff-list" style={{ marginBottom: 12 }}>
                {active.items.map((it, idx) => (
                  <div
                    key={it.sku}
                    className={`diff-row ${idx > 0 ? "modified" : ""}`}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                      <strong>
                        {it.name} × {it.quantity}
                      </strong>
                      <span className="mono">
                        {formatEur(it.quantity * it.unitPriceMinor)}
                      </span>
                    </div>
                  </div>
                ))}
              </div>

              {/* Next valid action clearly emphasized; secondary controls quiet */}
              <div className="toolbar-group" style={{ marginBottom: 14 }}>
                <button
                  type="button"
                  className={`btn ${nextStepAction === "confirmFresh" ? "btn-primary" : "btn-subtle"}`}
                  data-testid="agent-confirm-fresh"
                  disabled={busy || isCompleted || isExpired || isInFlight}
                  onClick={() => void handleConfirmFresh()}
                >
                  Confirm Updated Cart &amp; Issue Fresh Auth
                </button>
                <button
                  type="button"
                  className={`btn ${nextStepAction === "deliverActive" ? "btn-primary" : "btn-subtle"}`}
                  data-testid="agent-deliver-active-cb"
                  disabled={busy || !active.activeChallengeId}
                  onClick={() =>
                    void handleDeliverCallback(active.activeChallengeId!, "Active challenge callback")
                  }
                >
                  Complete Active Auth Callback
                </button>
                <button
                  type="button"
                  className="btn btn-subtle"
                  data-testid="agent-update-cart"
                  disabled={busy || isCompleted || isExpired || isInFlight}
                  onClick={() => void handleUpdateCart()}
                >
                  Change Cart Mid-Challenge (+2 Seats)
                </button>
                {origChallenge && (
                  <button
                    type="button"
                    className="btn btn-danger-outline btn-sm"
                    data-testid="agent-deliver-orig-cb"
                    disabled={busy}
                    onClick={() =>
                      void handleDeliverCallback(
                        origChallenge.challengeId,
                        "Original rev 1 callback"
                      )
                    }
                  >
                    Deliver Original Callback (rev 1)
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-subtle btn-sm"
                  data-testid="agent-expire-btn"
                  disabled={busy || isCompleted || isInFlight}
                  onClick={() => void handleExpire()}
                >
                  Expire Active Handoff
                </button>
              </div>

              <h3 className="card-title" style={{ marginBottom: 8 }}>
                Persisted Checkout Event Log
              </h3>
              <div className="table-scroll">
                <table className="data-table" data-testid="agentic-events-table">
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>Actor</th>
                      <th>Event</th>
                      <th>Detail</th>
                    </tr>
                  </thead>
                  <tbody>
                    {active.events.map((ev) => (
                      <tr key={ev.seq}>
                        <td className="mono">{ev.seq}</td>
                        <td className="mono">{ev.actor}</td>
                        <td className="mono">{ev.eventType}</td>
                        <td>{ev.detail}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Right: Compact Visible Parity Summary + Accessible Technical Details Disclosure */}
            <div className="card-quiet" style={{ marginBottom: 0 }}>
              <div className="card-header">
                <div>
                  <h2 className="card-title">Cross-Adapter Order &amp; Payment Parity</h2>
                  <p className="card-sub">
                    Both local mock adapters read the same normalized merchant checkout state.
                  </p>
                </div>
                <span
                  className={`pill ${parityVerified ? "pill-success" : "pill-warning"}`}
                  data-testid="agentic-parity-badge"
                >
                  {parityVerified ? "Parity verified" : "Checking parity"}
                </span>
              </div>

              <div className="table-scroll" data-testid="agentic-parity-summary">
                <table className="data-table compact-table">
                  <thead>
                    <tr>
                      <th>Mock Adapter</th>
                      <th>State</th>
                      <th>Cart</th>
                      <th>Order / Payment</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>
                        <strong>Protocol Alpha</strong>
                        <div className="card-sub mono">mock_alpha_v1 · snake_case</div>
                      </td>
                      <td className="mono" style={{ fontSize: 12 }}>
                        {alphaView?.handoff_state ?? "—"}
                      </td>
                      <td className="mono" style={{ whiteSpace: "nowrap" }}>
                        rev {alphaView?.cart_rev ?? "—"} ·{" "}
                        {typeof alphaView?.total_minor === "number"
                          ? formatEur(alphaView.total_minor)
                          : "—"}
                      </td>
                      <td className="mono" style={{ whiteSpace: "nowrap" }}>
                        {alphaView?.order_ref ? (
                          <>
                            {alphaView.order_ref}
                            <div className="card-sub mono">{alphaView.payment_ref}</div>
                          </>
                        ) : (
                          <>
                            None
                            <div className="card-sub mono">0 charges</div>
                          </>
                        )}
                      </td>
                    </tr>
                    <tr>
                      <td>
                        <strong>Protocol Beta</strong>
                        <div className="card-sub mono">mock_beta_v2 · camelCase</div>
                      </td>
                      <td className="mono" style={{ fontSize: 12 }}>
                        {betaView?.lifecycleStatus ?? "—"}
                      </td>
                      <td className="mono" style={{ whiteSpace: "nowrap" }}>
                        rev {betaView?.basketSnapshot?.revision ?? "—"} ·{" "}
                        {typeof betaView?.basketSnapshot?.amountMinor === "number"
                          ? formatEur(betaView.basketSnapshot.amountMinor)
                          : "—"}
                      </td>
                      <td className="mono" style={{ whiteSpace: "nowrap" }}>
                        {betaView?.fulfillment?.orderId ? (
                          <>
                            {betaView.fulfillment.orderId}
                            <div className="card-sub mono">{betaView.fulfillment.chargeId}</div>
                          </>
                        ) : (
                          <>
                            None
                            <div className="card-sub mono">0 charges</div>
                          </>
                        )}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>

              {/* Accessible Technical Details Disclosure for Full Raw Adapter JSON Payloads */}
              <details className="tech-drawer" data-testid="agentic-tech-drawer">
                <summary data-testid="agentic-tech-summary">
                  <span>Technical details · raw mock adapter payloads</span>
                  <span className="drawer-chevron drawer-chevron-closed">Show raw JSON ▾</span>
                  <span className="drawer-chevron drawer-chevron-open">Hide raw JSON ▴</span>
                </summary>
                <div className="tech-drawer-body">
                  <div>
                    <div className="kpi-label mono" style={{ marginBottom: 4 }}>
                      Mock Adapter A · GET /api/adapters/alpha/sessions/{active.checkoutId}
                    </div>
                    <pre className="json-box" data-testid="adapter-alpha-json">
                      {JSON.stringify(data?.adapterViews.alpha, null, 2)}
                    </pre>
                  </div>

                  <div>
                    <div className="kpi-label mono" style={{ marginBottom: 4 }}>
                      Mock Adapter B · GET /api/adapters/beta/checkouts/{active.checkoutId}
                    </div>
                    <pre className="json-box" data-testid="adapter-beta-json">
                      {JSON.stringify(data?.adapterViews.beta, null, 2)}
                    </pre>
                  </div>
                </div>
              </details>
            </div>
          </div>
        </>
      )}
    </section>
  );
};
