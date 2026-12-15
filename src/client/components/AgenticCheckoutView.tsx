import React, { useEffect, useState } from "react";
import type { AgenticCheckoutStatus, AgenticWorkbenchPayload } from "../../shared/types";
import {
  type ApiResult,
  confirmFreshAgenticChallenge,
  deliverAgenticCallback,
  expireAgenticChallenge,
  fetchAgenticState,
  startCheckoutViaAlpha,
  startCheckoutViaBeta,
  updateAgenticCart
} from "../api";
import "./checkout.css";

function formatEur(minor: number): string {
  return "€" + (minor / 100).toFixed(minor % 100 === 0 ? 0 : 2);
}

const checkoutLabels: Record<AgenticCheckoutStatus, string> = {
  AWAITING_SHOPPER_ACTION: "Waiting for authentication",
  PAYMENT_IN_FLIGHT: "Processing payment",
  CART_UPDATED_RECONFIRM_REQUIRED: "Cart changed",
  AWAITING_FRESH_CONFIRMATION: "Fresh confirmation required",
  COMPLETED: "Order complete",
  EXPIRED: "Approval expired"
};

const eventLabels: Record<string, string> = {
  CHECKOUT_STARTED: "Agent opened checkout",
  SHOPPER_ACTION_REQUIRED: "Processor requested authentication",
  CART_MODIFIED_MID_CHALLENGE: "Shopper updated the cart",
  CALLBACK_REJECTED_CART_MISMATCH: "Previous approval rejected",
  FRESH_CHALLENGE_ISSUED: "Shopper confirmed the new total",
  PAYMENT_ATTEMPT_CLAIMED: "Cart locked for payment",
  PAYMENT_AUTHORIZED_AND_ORDER_CREATED: "Payment authorized and order saved",
  DUPLICATE_CALLBACK_IGNORED: "Duplicate approval ignored",
  IGNORED_OUT_OF_ORDER_CALLBACK: "Late approval ignored",
  AGENT_RETRY_RETURNED_EXISTING: "Agent retry returned the same checkout",
  SIMULATED_CLOCK_PAST_EXPIRY: "Clock moved past the deadline",
  HANDOFF_EXPIRED: "Expired approval rejected",
  PROCESSOR_AUTH_FAILED: "Processor declined the payment",
  CART_UPDATE_BLOCKED_PAYMENT_IN_FLIGHT: "Cart locked during payment"
};

const soundwave = (
  <svg className="ac-wave" viewBox="0 0 360 104" preserveAspectRatio="none" aria-hidden="true">
    {Array.from({ length: 90 }, (_, i) => {
      const envelope = Math.sin(Math.PI * i / 90);
      const amplitude = 2 + envelope * (6 + 40 * Math.abs(Math.sin(i * 0.117) * Math.sin(i * 0.84)));
      return <path key={i} d={`M${4*i+1} ${52-amplitude}v${2*amplitude}`} stroke="currentColor" strokeWidth="2" />;
    })}
  </svg>
);

type CheckoutMutation = ApiResult<{agentic: AgenticWorkbenchPayload}>;

export const AgenticCheckoutView: React.FC<{ resetEpoch: number }> = ({ resetEpoch }) => {
  const [data, setData] = useState<AgenticWorkbenchPayload | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    setError(null);
    setData(null);
    void fetchAgenticState().then((res) => {
      if (!current) return;
      if (res.ok) setData(res.data);
      else setError(res.error || "Could not load checkout.");
    }).catch(() => { if (current) setError("Could not reach the local checkout service."); });
    return () => { current = false; };
  }, [resetEpoch]);

  async function run(action: () => Promise<CheckoutMutation>) {
    setBusy(true);
    setError(null);
    try {
      const res = await action();
      if (res.data?.agentic) setData(res.data.agentic);
      if (!res.ok && !res.data?.agentic) setError(res.error || "Could not update checkout.");
    } catch {
      setError("Could not verify the result. Reload to check the order before retrying.");
    } finally {
      setBusy(false);
    }
  }

  const active = data?.activeCheckout;
  const original = active?.challenges[0];
  const previous = original ? formatEur(original.amountMinor) : null;
  const total = formatEur(active?.amountMinor ?? 14900);
  const changed = active?.status === "CART_UPDATED_RECONFIRM_REQUIRED";
  const freshNeeded = active?.status === "AWAITING_FRESH_CONFIRMATION";
  const completed = active?.status === "COMPLETED";
  const expired = active?.status === "EXPIRED";
  const editable = active?.status === "AWAITING_SHOPPER_ACTION";
  const activeId = active?.activeChallengeId;
  const charges = data?.activeCheckoutChargeCount ?? 0;
  const orders = active?.order ? 1 : 0;
  const mismatch = charges !== orders;
  const isBeta = active?.originAdapter === "mock_beta_v2";
  const lastEvents = active?.events.slice(-4) ?? [];
  const startAlpha = () => run(() => startCheckoutViaAlpha("alpha_intent_studio_001"));
  const startBeta = () => run(() => startCheckoutViaBeta(`beta_intent_${Date.now()}`));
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

  return (
    <section className="ac" aria-label="Agentic checkout">
      <div className="scene-head">
        <div>
          <h2>Agentic checkout</h2>
          <p>What happens if the cart changes while the shopper is authenticating?</p>
        </div>
        <div className="ac-actions" data-testid="agentic-toolbar">
          {active && (
            <button className="btn" data-testid="agent-start-alpha" disabled={busy} onClick={startAlpha}>
              Open Alpha checkout
            </button>
          )}
          <button className="btn" data-testid="agent-start-beta" disabled={busy || !data} onClick={startBeta}>
            Start via Beta
          </button>
        </div>
      </div>

      {error && <div data-testid="agentic-notice-banner" role="alert" className="ac-alert">{error}</div>}

      <div className="ac-stage" data-testid="agentic-status-banner" aria-busy={busy}>
        <section className="ac-shop">
          <div className="ac-cover">
            <div>
              <span>Nordic Cloud Audio</span>
              <h3>Studio Annual</h3>
            </div>
            {soundwave}
          </div>
          <div className="ac-basket">
            <div className="ac-label">Shopper checkout</div>
            {active ? active.items.map((item, i) => (
              <div className="ac-item" key={item.sku + i}>
                <span>{item.sku === "nca_extra_seats_2" ? `Producer seats × ${item.quantity}` : item.name.replace("Nordic Cloud Audio · ", "")}</span>
                <strong>{formatEur(item.quantity * item.unitPriceMinor)}</strong>
              </div>
            )) : <div className="ac-item"><span>Studio Annual</span><strong>{total}</strong></div>}
            <div className="ac-amount">
              <span>{completed ? "Order total" : "Total due"}</span>
              <strong key={total}>{previous && previous !== total ? `${previous} → ${total}` : total}</strong>
            </div>
            <div className="ac-shop-controls">
              {!active ? (
                <button className="btn btn-primary" data-testid="agent-start-alpha" disabled={busy || !data} onClick={startAlpha}>
                  Start checkout
                </button>
              ) : (
                <>
                  {editable && active.cartRevision === 1 && (
                    <button className="btn btn-primary" data-testid="agent-update-cart" disabled={busy}
                      onClick={() => run(() => updateAgenticCart(active.checkoutId))}>Add 2 seats</button>
                  )}
                  {(changed || freshNeeded) && (
                    <button className={freshNeeded ? "btn btn-primary" : "btn"} data-testid="agent-confirm-fresh"
                      disabled={busy} onClick={() => run(() => confirmFreshAgenticChallenge(active.checkoutId))}>
                      Confirm {total}
                    </button>
                  )}
                  {original && active.cartRevision > 1 && (
                    <button className={changed ? "btn btn-primary" : "btn"} data-testid="agent-deliver-orig-cb"
                      disabled={busy} onClick={() => run(() => deliverAgenticCallback(active.checkoutId, original.challengeId))}>
                      Send {previous} approval
                    </button>
                  )}
                  {activeId && !changed && !freshNeeded && (
                    <button className={editable && active.cartRevision > 1 ? "btn btn-primary" : "btn"}
                      data-testid="agent-deliver-active-cb" disabled={busy || expired}
                      onClick={() => run(() => deliverAgenticCallback(active.checkoutId, activeId))}>
                      {completed ? "Replay approval" : "Complete payment"}
                    </button>
                  )}
                  {expired && <span>Start a new checkout to try again.</span>}
                </>
              )}
            </div>
          </div>
        </section>

        <section className="ac-trace">
          <div className="ac-label">
            Payment activity
            <span>{isBeta ? "Beta" : "Alpha"} · Mock agent</span>
          </div>
          <div aria-live="polite" className="ac-outcome">
            <h3 className={mismatch || expired || freshNeeded ? "ac-risk" : completed ? "ac-success" : ""}>
              {mismatch ? "Charge and order counts differ" : active ? checkoutLabels[active.status] : "Ready for checkout"}
            </h3>
            <strong data-testid="agentic-active-ledger">
              {charges} {charges === 1 ? "charge" : "charges"} · {orders} {orders === 1 ? "order" : "orders"}
            </strong>
          </div>
          {active ? (
            <ol className="ac-timeline" aria-label="Latest checkout events">
              {lastEvents.map(ev => (
                <li key={ev.checkoutId + ev.seq} className={/REJECTED|EXPIRED|FAILED|BLOCKED/.test(ev.eventType) ? "ac-risk" : ""}>
                  <span>{eventLabels[ev.eventType] ?? ev.eventType}</span>
                  <small>{ev.actor === "PSP_B" ? "Processor" : ev.actor === "AUTH_SIM" ? "Auth" : ev.actor.startsWith("ADAPTER") ? "Agent" : ev.actor === "SHOPPER" ? "Shopper" : "Merchant"}</small>
                </li>
              ))}
            </ol>
          ) : (
            <div className="ac-preview">
              <span>01</span><p>Start a €149 checkout with the shopping agent.</p>
              <span>02</span><p>Add two seats while approval is pending.</p>
              <span>03</span><p>Check whether the first approval can pay for the updated cart.</p>
            </div>
          )}
          {active && (
            <div className="ac-actions">
              <button className="btn btn-sm" data-testid="agent-retry-alpha" disabled={busy}
                onClick={() => run(() => isBeta ? startCheckoutViaBeta(active.intentId) : startCheckoutViaAlpha(active.intentId))}>
                Retry agent request
              </button>
              {!completed && !expired && (
                <button className="btn btn-sm" data-testid="agent-expire-btn" disabled={busy || active.status === "PAYMENT_IN_FLIGHT"}
                  onClick={() => run(() => expireAgenticChallenge(active.checkoutId))}>Expire handoff</button>
              )}
            </div>
          )}
        </section>
      </div>
      <div className="ac-totals">
        <span>All checkouts</span>
        <strong data-testid="agentic-order-count">Orders: {data?.totalOrdersCount ?? 0}</strong>
        <strong data-testid="agentic-charge-count">PSP B Charges: {data?.pspBChargeCount ?? 0}</strong>
      </div>
      {active && (
        <>
          <div className="ac-parity" data-testid="agentic-parity-summary">
            <strong>Alpha &amp; Beta</strong>
            <span className={parityVerified ? "ac-success" : "ac-risk"} data-testid="agentic-parity-badge">
              {parityVerified ? "Parity verified" : "Adapter mismatch"}
            </span>
            <code data-testid="agentic-status-pill">{active.status}</code>
            {active.order && <code>{active.order.orderId} · {active.order.chargeId}</code>}
          </div>
          <details className="tech-drawer" data-testid="agentic-tech-drawer">
            <summary data-testid="agentic-tech-summary">Technical details · Adapter payloads and event log</summary>
            <div className="tech-drawer-body">
              <div className="ac-payload">
                <div><strong>Alpha · Session</strong><pre className="json-box" data-testid="adapter-alpha-json">{JSON.stringify(alphaView, null, 2)}</pre></div>
                <div><strong>Beta · Checkout</strong><pre className="json-box" data-testid="adapter-beta-json">{JSON.stringify(betaView, null, 2)}</pre></div>
              </div>
              <div className="table-scroll">
                <table className="data-table" data-testid="agentic-events-table">
                  <thead><tr><th>#</th><th>Actor</th><th>Event</th><th>Detail</th></tr></thead>
                  <tbody>
                    {active.events.map(ev => (
                      <tr key={ev.seq}><td>{ev.seq}</td><td>{ev.actor}</td><td>{ev.eventType}</td><td>{ev.detail}</td></tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </details>
        </>
      )}
    </section>
  );
};
