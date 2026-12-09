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
        setNotice({
          kind: "info",
          text: `Cart updated to rev ${res.data.agentic.activeCheckout?.cartRevision} (€${((res.data.agentic.activeCheckout?.amountMinor ?? 0) / 100).toFixed(2)}) while original challenge was open.`
        });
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
        // Error detail is displayed directly inside the checkout status banner (avoid duplicate red banners)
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

  return (
    <section aria-label="Agentic Checkout Handoff">
      <div className="toolbar" data-testid="agentic-toolbar">
        <div className="toolbar-group">
          <button
            type="button"
            className="btn btn-primary"
            data-testid="agent-start-alpha"
            disabled={busy}
            onClick={() => void handleStartAlpha("alpha_intent_studio_001")}
          >
            Start via Mock Adapter A (Alpha)
          </button>
          <button
            type="button"
            className="btn"
            data-testid="agent-start-beta"
            disabled={busy}
            onClick={() => void handleStartBeta()}
          >
            Start via Mock Adapter B (Beta)
          </button>
          {active && (
            <button
              type="button"
              className="btn"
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
          {/* Live Status Banner */}
          <div
            className={`banner ${
              active.status === "COMPLETED"
                ? "success"
                : active.status === "AWAITING_FRESH_CONFIRMATION" ||
                    active.status === "CART_UPDATED_RECONFIRM_REQUIRED" ||
                    active.status === "EXPIRED"
                  ? "danger"
                  : "info"
            }`}
            data-testid="agentic-status-banner"
          >
            <div style={{ flex: 1, minWidth: 240 }}>
              <div className="banner-title">
                Checkout <code className="mono">{active.checkoutId}</code> · {active.status}
              </div>
              <div className="banner-detail">
                {active.lastErrorReason ||
                  (active.order
                    ? `Completed cleanly at cart rev ${active.order.cartRevision}: order ${active.order.orderId} · charge ${active.order.chargeId} (€${(active.order.amountMinor / 100).toFixed(2)}).`
                    : `Origin: ${active.originAdapter} (mock adapter) · Cart rev ${active.cartRevision} (€${(active.amountMinor / 100).toFixed(2)}) · Bound challenge ${active.activeChallengeId}.`)}
              </div>
            </div>
            <span className="pill pill-accent mono" data-testid="agentic-status-pill">
              {active.status}
            </span>
          </div>

          <div className="split-2">
            {/* Left: Shopper Takeover, Cart Mutation, Callbacks & Edge Cases */}
            <div className="card" style={{ marginBottom: 0 }}>
              <div className="card-header">
                <div>
                  <h2 className="card-title">Shopper Handoff &amp; Challenge Controls</h2>
                  <p className="card-sub">
                    Every challenge binds merchant, checkout ID, exact cart revision, amount, and
                    currency.
                  </p>
                </div>
                <span className="pill pill-neutral mono">
                  rev {active.cartRevision} · €{(active.amountMinor / 100).toFixed(2)}
                </span>
              </div>

              <div className="diff-list" style={{ marginBottom: 12 }}>
                {active.items.map((it) => (
                  <div key={it.sku} className="diff-row">
                    <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                      <strong>
                        {it.name} × {it.quantity}
                      </strong>
                      <span className="mono">
                        €{((it.quantity * it.unitPriceMinor) / 100).toFixed(2)}
                      </span>
                    </div>
                  </div>
                ))}
              </div>

              <div className="toolbar-group" style={{ marginBottom: 14 }}>
                <button
                  type="button"
                  className="btn"
                  data-testid="agent-update-cart"
                  disabled={
                    busy ||
                    active.status === "COMPLETED" ||
                    active.status === "EXPIRED" ||
                    active.status === "PAYMENT_IN_FLIGHT"
                  }
                  onClick={() => void handleUpdateCart()}
                >
                  Change Cart Mid-Challenge (+2 Seats)
                </button>
                {origChallenge && (
                  <button
                    type="button"
                    className="btn btn-danger-outline"
                    data-testid="agent-deliver-orig-cb"
                    disabled={busy}
                    onClick={() =>
                      void handleDeliverCallback(origChallenge.challengeId, "Original rev 1 callback")
                    }
                  >
                    Deliver Original Callback (rev 1)
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-primary"
                  data-testid="agent-confirm-fresh"
                  disabled={
                    busy ||
                    active.status === "COMPLETED" ||
                    active.status === "EXPIRED" ||
                    active.status === "PAYMENT_IN_FLIGHT"
                  }
                  onClick={() => void handleConfirmFresh()}
                >
                  Confirm Updated Cart &amp; Issue Fresh Auth
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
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
                  className="btn btn-sm"
                  data-testid="agent-expire-btn"
                  disabled={
                    busy || active.status === "COMPLETED" || active.status === "PAYMENT_IN_FLIGHT"
                  }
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

            {/* Right: Both Mock Adapter Views Proving Normalized Read Parity */}
            <div className="card" style={{ marginBottom: 0 }}>
              <div className="card-header">
                <div>
                  <h2 className="card-title">Cross-Adapter Read Parity (Mock Adapters)</h2>
                  <p className="card-sub">
                    Both local agent adapters read the same normalized checkout and final order
                    state.
                  </p>
                </div>
              </div>

              <div style={{ marginBottom: 12 }}>
                <div className="kpi-label" style={{ marginBottom: 4 }}>
                  Mock Adapter A · Protocol Alpha (GET /api/adapters/alpha/sessions/
                  {active.checkoutId})
                </div>
                <pre className="json-box" data-testid="adapter-alpha-json">
                  {JSON.stringify(data?.adapterViews.alpha, null, 2)}
                </pre>
              </div>

              <div>
                <div className="kpi-label" style={{ marginBottom: 4 }}>
                  Mock Adapter B · Protocol Beta (GET /api/adapters/beta/checkouts/
                  {active.checkoutId})
                </div>
                <pre className="json-box" data-testid="adapter-beta-json">
                  {JSON.stringify(data?.adapterViews.beta, null, 2)}
                </pre>
              </div>
            </div>
          </div>
        </>
      )}
    </section>
  );
};
