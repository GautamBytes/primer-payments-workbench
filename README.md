# Primer Payments Workbench

An independent prototype for a fictional subscription merchant, Nordic Cloud Audio. Three workflows use the same local payment simulators to explore changes to a cart, a routing policy and a subscription vault.

All customer records, payment methods, agent adapters and processor responses are simulated. The app uses no live credentials or external payment services. It is unaffiliated with Primer.

## Run locally

Use Node.js 22.15 or later and npm.

```sh
npm ci
npm run build
npm start
```

Open [Checkout](http://127.0.0.1:4520/#checkout), [Workflows](http://127.0.0.1:4520/#workflows) or [Vault](http://127.0.0.1:4520/#vault). **Reset demo** restores the fixtures and clears all three local workflows.

The React client and Express API share port 4520. The two processor simulators use ports 4521 and 4522. The authentication simulator uses port 4523. The server binds to loopback by default. To use a temporary database, run `PRIMER_WORKBENCH_DB="$(mktemp -d)/workbench.sqlite" npm start` on macOS or Linux.

## What to try

### Checkout

Start a €149 checkout, add two seats, then send the original approval. The new total is €229. The original callback fails because the signed challenge binds the merchant, checkout, cart revision, amount, currency and expiry. Confirm the new amount and complete the payment. Replay the approval or retry the same agent request to verify that only one charge and one order exist.

The active charge count comes from the processor ledger. Orders come from SQLite. The two mock adapters expose different response formats for the same checkout. Expand the technical details to compare them.

### Workflows

Approve the draft, edit it and attempt to launch it. The server requires fresh approval because the revision and patch hash changed. Approve again, launch and run the pilot. The release uses the approved rules and thresholds even if the draft changes later.

The historical review compares routing decisions on 60 inputs with separately observed outcomes. There is no historical estimate for German Sparkasse debit cards on the proposed processor. The pilot uses a fixed sample deliberately weighted toward the new route to exercise the thresholds. The sample proportions differ from the configured allocation.

The pilot approves 22 of 24 attempts versus 14 of 17 in the control. Only four of six Sparkasse payments succeed. The 85% group minimum pauses the rollout and sends new payments to the baseline. The earlier authorization keeps its original route. A separate overall floor applies at the end of the pilot wave. Manual probes are excluded from the sample.

### Vault

The simulation starts on December 10, 2026. Each dot represents one subscription. Select it to inspect the route, renewal date, missing references and charge history.

Of 50 subscriptions, 49 have imported credentials and 36 are ready for the new route. Eight can renew through the previous processor while they await network references. Five need review and one awaits import. The amounts shown for upcoming fallback renewals are grouped by currency.

Move eligible subscriptions, run the first wave, import corrections and move the eight newly eligible subscriptions. Run all renewals twice. There should be 14 successful renewals across both processor ledgers and five held for review. SQLite reservations pin each renewal to a processor and prevent a retry from charging through a different route.

## Verification

```sh
npm run typecheck
npm run build
npm test
npm run test:e2e
```

The integration suite covers concurrent callbacks, restart recovery, approval changes and replayed requests. Playwright uses temporary databases and loopback ports 4540–4543. It checks the three workflows, responsive layouts, keyboard navigation and reset. Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to a local Chromium binary or install a browser with `npx playwright install chromium`. Screenshots are written to `test-results/screenshots`.

## Product references

[Primer Workflows](https://primer.io/platform/workflows) · [Primer Vault](https://primer.io/blog/primer-vault-standalone) · [Agentic commerce](https://primer.io/blog/agentic-commerce)
