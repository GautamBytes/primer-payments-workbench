import type {
  AgentAdapterKind,
  AgenticCheckoutRecord,
  CartLineItem
} from "../shared/types.js";

/**
 * Normalized internal checkout start command accepted by the merchant checkout state machine.
 */
export interface NormalizedAgentCheckoutStart {
  originAdapter: AgentAdapterKind;
  intentId: string;
  agentId: string;
  shopperAlias: string;
  items: CartLineItem[];
  amountMinor: number;
  currency: string;
}

/**
 * Mock Adapter A ("Protocol Alpha" — snake_case session format)
 */
export interface MockAlphaRequest {
  protocol?: "mock_alpha_v1";
  agent_ref?: string;
  intent_id?: string;
  shopper_handle?: string;
  currency_code?: string;
  line_items?: Array<{
    sku: string;
    title: string;
    qty: number;
    unit_price_minor: number;
  }>;
}

export function normalizeAlphaRequest(body: MockAlphaRequest): NormalizedAgentCheckoutStart {
  const items: CartLineItem[] = (
    body.line_items && body.line_items.length > 0
      ? body.line_items
      : [
          {
            sku: "nca_studio_annual",
            title: "Nordic Cloud Audio · Studio Annual",
            qty: 1,
            unit_price_minor: 14900
          }
        ]
  ).map((li) => ({
    sku: String(li.sku),
    name: String(li.title),
    quantity: Number(li.qty),
    unitPriceMinor: Number(li.unit_price_minor)
  }));

  const amountMinor = items.reduce((sum, it) => sum + it.quantity * it.unitPriceMinor, 0);

  return {
    originAdapter: "mock_alpha_v1",
    intentId: String(body.intent_id || "alpha_intent_001"),
    agentId: String(body.agent_ref || "agent_alpha_concierge"),
    shopperAlias: String(body.shopper_handle || "soren.lind@nordic-audio.example"),
    items,
    amountMinor,
    currency: String(body.currency_code || "EUR")
  };
}

export function formatAlphaResponse(checkout: AgenticCheckoutRecord): Record<string, unknown> {
  return {
    adapter: "mock_alpha_v1 (Mock Adapter)",
    session_id: checkout.checkoutId,
    intent_id: checkout.intentId,
    merchant_ref: checkout.merchantId,
    handoff_state: checkout.status,
    cart_rev: checkout.cartRevision,
    total_minor: checkout.amountMinor,
    currency_code: checkout.currency,
    active_challenge_id: checkout.activeChallengeId,
    expires_at: checkout.expiresAt,
    order_ref: checkout.order?.orderId ?? null,
    payment_ref: checkout.order?.chargeId ?? null,
    error_detail: checkout.lastErrorReason
  };
}

/**
 * Mock Adapter B ("Protocol Beta" — camelCase nested basket/fulfillment format)
 */
export interface MockBetaRequest {
  spec?: "mock_beta_v2";
  idempotencyToken?: string;
  actor?: { agentId?: string };
  customer?: { emailAlias?: string };
  basket?: {
    currency?: string;
    items?: Array<{
      itemCode: string;
      label: string;
      count: number;
      priceMinor: number;
    }>;
  };
}

export function normalizeBetaRequest(body: MockBetaRequest): NormalizedAgentCheckoutStart {
  const items: CartLineItem[] = (
    body.basket?.items && body.basket.items.length > 0
      ? body.basket.items
      : [
          {
            itemCode: "nca_studio_annual",
            label: "Nordic Cloud Audio · Studio Annual",
            count: 1,
            priceMinor: 14900
          }
        ]
  ).map((it) => ({
    sku: String(it.itemCode),
    name: String(it.label),
    quantity: Number(it.count),
    unitPriceMinor: Number(it.priceMinor)
  }));

  const amountMinor = items.reduce((sum, it) => sum + it.quantity * it.unitPriceMinor, 0);

  return {
    originAdapter: "mock_beta_v2",
    intentId: String(body.idempotencyToken || "beta_intent_001"),
    agentId: String(body.actor?.agentId || "agent_beta_procurement"),
    shopperAlias: String(body.customer?.emailAlias || "soren.lind@nordic-audio.example"),
    items,
    amountMinor,
    currency: String(body.basket?.currency || "EUR")
  };
}

export function formatBetaResponse(checkout: AgenticCheckoutRecord): Record<string, unknown> {
  return {
    adapter: "mock_beta_v2 (Mock Adapter)",
    checkoutId: checkout.checkoutId,
    idempotencyToken: checkout.intentId,
    merchantId: checkout.merchantId,
    lifecycleStatus: checkout.status,
    basketSnapshot: {
      revision: checkout.cartRevision,
      amountMinor: checkout.amountMinor,
      currency: checkout.currency,
      itemCount: checkout.items.reduce((s, i) => s + i.quantity, 0)
    },
    shopperChallenge: checkout.activeChallengeId
      ? { challengeId: checkout.activeChallengeId, expiresAt: checkout.expiresAt }
      : null,
    fulfillment: checkout.order
      ? {
          orderId: checkout.order.orderId,
          chargeId: checkout.order.chargeId,
          processor: checkout.order.processorId
        }
      : null,
    blockReason: checkout.lastErrorReason
  };
}
