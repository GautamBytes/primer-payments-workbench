# Primer Payments Workbench

> **Independent prototype · simulated payments.** Not affiliated with or endorsed by Primer. Runs strictly locally on loopback (`127.0.0.1`) with opaque test tokens, fictional merchant records (**Nordic Cloud Audio**), SQLite WAL persistence, and local HTTP processor and authentication simulators. Makes zero live Primer, processor, bank, or model API calls.

Three connected merchant workflows exploring how Primer’s orchestration, standalone vault, and future agentic commerce flows can enforce safe state transitions and verifiable failure handling:

1. **Workflow Release Review (Lead Demo)** *(Proposed feature extending Primer Workflows, Companion & Autopilot)*
   - A scripted local proposer emits a typed Workflow patch (`wf_v2`) moving three EU/UK issuer cohorts from `psp_a` (Adyen EU Legacy Sim) to `psp_b` (Checkout EU Target Sim).
   - **Historical Replay** runs 60 historical inputs through `wf_v1` and `wf_v2`, strictly separated from pilot runs, and labels untried routes (`DE · Sparkasse Debit` on `psp_b`) **`Insufficient evidence`**.
   - **Approval Binding:** Approving binds to `(versionId, draftRevision, patchHash)`. Editing the draft after approval bumps the revision/hash and causes launch with the old approval to reject with `HTTP 409 APPROVAL_STALE_FOR_DRAFT`.
   - **Guarded Pilot Rollout:** Executes stable-bucket control (`wf_v1` → `psp_a`) and pilot (`wf_v2` → `psp_b`) payments over loopback HTTP. Overall pilot authorization improves (`22/24 = 91.7%`), but protected cohort `DE · Sparkasse Debit` hits `4/6 (66.7%) < 85%` threshold and **automatically pauses expansion** (`PAUSED_GUARDRAIL_BREACH`). New eligible traffic returns to `wf_v1` (`psp_a`) while already-started in-flight payments remain pinned to `wf_v2`.

2. **Vault Cutover Readiness (Renewal Continuity)** *(Proposed feature extending Standalone Primer Vault & Token Migration)*
   - Joins 50 synthetic subscription credentials (`sub_001`–`sub_050`) across migration manifests, renewal schedules, opaque vault tokens, destination processor recurring requirements (`originalNetworkTransactionId`), and legacy token validity.
   - Separates **`Imported: 98% (49/50)`** from **`Ready to Renew on New Route: 36/50`**, highlighting **`8` renewals due tomorrow missing a required network transaction reference** (kept safely on valid `psp_a`) and **`5` quarantined for review** (`2` ambiguous mappings, `2` conflicting versions, `1` no usable route because legacy token expired).
   - Ingesting corrected `manifest_v2` advances only the 8 fixed subscriptions while leaving unrelated assignments untouched; replaying `manifest_v2` is idempotent; importing older `manifest_v1` never overwrites verified `v2` mappings; rerunning renewals produces **at most 1 successful simulated charge per renewal** across SQLite and both loopback PSP ledgers.

3. **Agentic Checkout Handoff (Future Product Demo)** *(Proposed multi-adapter checkout state machine)*
   - Normalizes **Mock Adapter A (`mock_alpha_v1`, snake_case)** and **Mock Adapter B (`mock_beta_v2`, camelCase)** into one merchant checkout state machine backed by the local Auth Simulator (`127.0.0.1:4523`) and `psp_b` (`127.0.0.1:4522`).
   - Processor returns `SHOPPER_ACTION_REQUIRED`; Auth Simulator binds an HMAC-signed challenge strictly to `(merchantId, checkoutId, cartRevision, amountMinor, currency, expiresAt)`.
   - Changing the cart mid-challenge (`rev 1 €149.00 → rev 2 €229.00`) causes the original `rev 1` callback to reject (`HTTP 409 CALLBACK_REJECTED_CART_MISMATCH`) with **0 charges and 0 orders**, requiring fresh shopper confirmation and authentication.
   - Proves idempotency under duplicate callbacks, out-of-order late callbacks, and agent retries (strictly **1 charge and 1 order**), rejects expired handoffs (`HTTP 410`) with **0 charges**, and serves the exact same final result from Merchant API and both mock adapters.

---

## What Is Proposed vs. Simulated

| Layer | Implementation |
| --- | --- |
| State machine, approval hashing, SQLite WAL persistence, idempotency | **Real** local Express 5 + Node.js 22 `node:sqlite` (`WAL`, `BEGIN IMMEDIATE`) |
| Processor A (`psp_a`), Processor B (`psp_b`), Auth/3DS Simulator | **Real** separate loopback HTTP servers (`127.0.0.1:4521–4523`) with independent charge ledgers and HMAC-signed proofs |
| Agent Adapter A (`mock_alpha_v1`) & Adapter B (`mock_beta_v2`) | **Mock adapters** with distinct synthetic request/response schemas normalizing into one checkout state machine |
| Merchant, tokens, cards, historical/pilot outcomes, manifests | **Simulated** synthetic fixtures (`tok_primer_...`, `ntid_...`) — zero real PII or cardholder data |

---

## Quick Start & Commands

Requires **Node.js 22+**.

```bash
npm install
npm run build

# Start workbench + local loopback PSP A, PSP B, and Auth Simulator with a disposable SQLite DB
PRIMER_WORKBENCH_DB=/tmp/primer-demo.sqlite npm start
```

Open **`http://127.0.0.1:4520`** (or click **Reset Demo** in the top-right bar at any time).

```bash
# Deterministic CLI seed / reset
PRIMER_WORKBENCH_DB=/tmp/primer-demo.sqlite npm run seed
PRIMER_WORKBENCH_DB=/tmp/primer-demo.sqlite npm run reset

# Verification commands
npm run typecheck
npm test
npm run build
npm run test:e2e
```

---

## Public Primer References

- Primer Next Chapter (Companion & Autopilot): https://primer.io/blog/building-the-next-chapter-of-primer
- Standalone Primer Vault: https://primer.io/blog/primer-vault-standalone
- Primer Token Migration Guide: https://primer.io/docs/changelogs/migration-guides/token-migration
- Network Tokenization & Processor Requirements: https://primer.io/docs/payment-services/network-tokenization
- Primer Workflows & Testing Overview: https://www.primer.io/docs/testing/overview
- Primer Finance Suite & Unified Settlement Report: https://primer.io/docs/reconciliation/unified-settlement-report

---

## Local Screenshots

- [`docs/screenshots/01-workflow-rollout-pause.png`](docs/screenshots/01-workflow-rollout-pause.png) — Workflow Release Review showing automatic pause on protected cohort breach (`4/6 < 85%`) despite positive headline (`91.7%`)
- [`docs/screenshots/02-vault-blocked-renewals.png`](docs/screenshots/02-vault-blocked-renewals.png) — Vault Cutover Readiness showing `98% (49/50)` Imported vs `36/50` Ready and `8` blocked tomorrow renewals
- [`docs/screenshots/03-agentic-fresh-confirmation.png`](docs/screenshots/03-agentic-fresh-confirmation.png) — Agentic Checkout Handoff holding the updated cart (`rev 2 €229.00`) in `AWAITING_FRESH_CONFIRMATION` with `0` orders after stale `rev 1` callback arrives
