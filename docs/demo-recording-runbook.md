# Demo Recording Runbook (75–90 Seconds)

**Frame:** Independent Primer-inspired local prototype (`Nordic Cloud Audio`) running 100% locally on `127.0.0.1:4520` with separate loopback HTTP simulators (`psp_a:4521`, `psp_b:4522`, `auth_sim:4523`) and a disposable SQLite WAL database.

---

## Pre-Recording Setup

```bash
npm run build
rm -f /tmp/primer-recording.sqlite*
PRIMER_WORKBENCH_DB=/tmp/primer-recording.sqlite npm start
```

Open `http://127.0.0.1:4520` at `1440×900` and confirm **`Independent prototype · simulated payments`** is visible in the header.

---

## Beat 1 — Workflow Release Review (~30s · Lead Demo)

1. Point out the Historical Replay table: `50/60` routes change to `psp_b`, while **`DE · Sparkasse Debit (Protected)`** is explicitly marked **`Insufficient evidence`** (`0/0` untried on `psp_b`).
2. Click **Approve Draft** (`Approved rev 1`), then click **Edit Draft** (`Stale approval`) and click **Launch Rollout** → show `APPROVAL_STALE_FOR_DRAFT` blocking launch cleanly.
3. Click **Approve Draft** (`Approved rev 2`) → click **Launch Rollout** → click **Run Pilot Traffic**.
   - **Signature moment:** Overall pilot auth rises to **`91.7% (22/24)`**, yet **`DE · Sparkasse Debit`** hits **`4/6 (66.7%) < 85%`** and **automatically pauses expansion**.
4. Point out the in-flight payment stayed pinned to `wf_v2`, then click **Send Next Payment** → confirm new eligible traffic returns to approved baseline **`wf_v1 → psp_a`**.

---

## Beat 2 — Vault Cutover Readiness (~25s)

1. Click **Vault Cutover Readiness**.
2. Point out the headline comparison: **`Imported into Primer Vault: 98% (49/50)`** vs. **`Renewals Blocked Tomorrow: 8 renewals blocked`** (kept on valid `psp_a`), alongside **`Ready to Renew (New Route): 36/50`** and **`Quarantined for Review: 5`**.
3. Click **Cut Over Eligible** (`36` move to `psp_b`), then **Run Wave 1 Renewals** (`6` charged on `psp_b`, `4` on `psp_a`, `0` on review-held rows).
4. Click **Import Corrected Manifest (v2)** → blocked tomorrow drops to **`0`**, ready rises to **`44/50`**. Optionally click **Replay Older Manifest (v1)** (`8 older rows ignored`), click **Cut Over Eligible** (`8` move to `psp_b`), then click **Run / Rerun All Tomorrow Renewals** twice → **`14` charges total, `dups: 0`**.

---

## Beat 3 — Agentic Checkout Handoff (~25s)

1. Click **Agentic Checkout Handoff** → click **Start via Mock Adapter A (Alpha)** (`AWAITING_SHOPPER_ACTION`, `€149.00 rev 1`).
2. Click **Change Cart Mid-Challenge (+2 Seats)** (`€229.00 rev 2`), then click **Deliver Original Callback (rev 1)**.
   - **Signature moment:** Hero banner immediately leads with **`€149 → €229 · Fresh confirmation required`** and **`0 charges · 0 orders`** (`AWAITING_FRESH_CONFIRMATION`), while **`Confirm Updated Cart & Issue Fresh Auth`** becomes the sole primary action.
3. Click **Confirm Updated Cart & Issue Fresh Auth** → click **Complete Active Auth Callback** → **`COMPLETED`**, **`Orders: 1`**.
4. Click **Complete Active Auth Callback** again (duplicate ignored) and **Retry Same Agent Intent** → still **`Orders: 1`**, with the visible **Cross-Adapter Order & Payment Parity** summary confirming identical `orderId` and `chargeId` across Mock Adapter A and Mock Adapter B (optionally expand **Technical details** to show both full raw JSON payloads).

---

## Reset

Click **Reset Demo** in the top-right header (or run `PRIMER_WORKBENCH_DB=/tmp/primer-recording.sqlite npm run reset`).
