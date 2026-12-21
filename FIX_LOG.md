# FIX_LOG

Newest round first. Rounds 2 and 3 (the two audits of the Phase 1–9 code) are documented in `docs/audit/`
and in the round reports; Phase 10 itself is described in `docs/PHASE_10_ML_INTEGRATION.md`.

## TEJAS Pay-2: pay by phone number, saved contacts, payee warnings in tiers (21 Dec 2026)

What UPI apps added against scams, simulated: the telecom **Financial Fraud Risk Indicator** list (numbers marked
Medium / High / Very High risk), the name check when a saved contact's name differs from the bank-registered name,
and paying by mobile number. The "Submit a transaction" form is unchanged.

- **Demo phone numbers** (`utils/payDirectory.js`, `BankAccountModel.mobile`): every account gets a number starting
  with 57 (older accounts get one on their next use), demo people have numbers starting 5811…, so no real number is
  ever used. Lookup `GET /customer-api/pay/lookup?mobile=` (+91 / spaces / leading 0 accepted). A lookup by UPI ID
  never reveals anyone's number; the number is stored on the payment as `pay.viaMobile`.
- **Simulated fraud-risk number list** (three hidden scam profiles, not in the demo contacts):
  `prize.claims@fgpay` 5900000303 MEDIUM, `kyc.update.desk@fgpay` 5900000202 HIGH,
  `quickloan.help@fgpay` 5900000101 VERY HIGH (the tier applies whether paid by number or by UPI ID).
- **Payee warning in tiers** (`payService.assessPayeeRisk`, in every lookup as `risk: { tier, reasons }`):
  number list → its tier; watchlist CONFIRMED_FRAUD → VERY_HIGH; other watchlist entry → HIGH; mule pattern (new UPI
  ID, ≥3 senders in 24 h) → HIGH, except verified merchants (shops are paid by many people); registered name unknown
  → MEDIUM. `POST /customer-api/pay` checks again before the PIN (`checkPayeeRisk`): VERY_HIGH → 409
  `PAYEE_RISK_BLOCKED`, audited `PAYMENT_REFUSED_RISKY_PAYEE`, nothing stored, no PIN attempt used; HIGH without
  `acknowledgeRisk: true` → 409 `RISK_NOT_ACKNOWLEDGED`; MEDIUM / confirmed HIGH → allowed, the warning stored as
  `pay.riskWarning` (fraud scoring is unchanged, so a watchlisted payee is still held).
- **Saved contacts** (`GET/PUT/DELETE /customer-api/pay/saved-contacts`, max 50, A–Z, not the own UPI ID): the
  customer's own name for a payee. Lookups add `savedAs` and `nameCheck` (MATCH when the two names share a word,
  else MISMATCH), both stored on the payment.
- **Screens:** Pay by "UPI ID / Mobile number" tabs (`?by=mobile`; "Pay phone number" on Pay home, which also shows
  the own UPI number); every payee picked from a list is looked up first so its warning is current;
  `components/pay/RiskBanner.jsx` (MEDIUM amber, HIGH red + "I understand the risk and still want to pay", VERY_HIGH
  "Payment not allowed" with the 1930 helpline and no amount); name-mismatch caution; "Save contact / Rename
  contact"; "My contacts" with remove; a 409 from the server brings the customer back to the warning. Customer
  payment details ("Before paying") and the analyst Investigate panel list what was shown and done (`payCheckLines`).
- **Tests:** backend `tejas.pay.units` (Pay-2 parts) and new `tejas.pay2.api.test.js` (phone lookup and payment,
  older accounts, saved contacts and name check, the three list tiers, watchlist tiers with the analyst view, refusal
  before the PIN, mule pattern and the verified-merchant exception); the Pay-1 DB tests now confirm the warning where
  they pay a watchlisted payee. Frontend `tejas.pay2.test.jsx` (14). Browser check: Pay-2 40 screens and Pay-1 64
  screens again, 1280/375 px, both themes, axe clean, no overflow.

## TEJAS Pay-1b: FinGuard Pay screens — the app-style payment flow (14 Dec 2026)

The customer screens of FinGuard Pay (backend: Pay-1a). Our own name and look; every screen says it is a simulation.
On a phone the screens fill the page like an app; on a laptop they sit in a phone-sized frame.

- **Pay home** (`/customer/pay`, `pages/customer/pay/PayHome.jsx`): demo bank account and own UPI ID (copy),
  "Check balance" after the UPI PIN (`components/pay/BalanceDialog.jsx`: balance, money set aside, spendable now),
  create-PIN prompt on the first visit, PIN-lock notice with the reset link, quick actions, "Pay again" (recent
  payees), today's limits, the "paying from" city (the fraud rules need one; kept in this browser), the payment sound
  switch, and recent activity.
- **Paying** (`/customer/pay/send`, `PaySend.jsx`): type a UPI ID and "Verify" (registered name; "Name not available" +
  warning when unknown; own UPI ID refused), or pick a recent payee or a demo contact; amount (₹1 to ₹1,00,000) and
  note; summary + UPI PIN (`components/pay/PinPad.jsx`: masked box + number pad, cleared after every try); result
  (`components/pay/PayResult.jsx`): Paid (reference, account, balance left), Extra check needed (the D3 security code
  in place, then the final screen with the balance read back from the server), Held (money set aside, not sent),
  Stopped (no money taken, main reason), Not completed, Not sent. Refusals keep the PIN step with the way out (reset
  PIN, Payment controls, change the amount). The Idempotency-Key is kept for retries and renewed after a stored
  payment. `?to=` ("Pay again") starts at the amount.
- **History** (`/customer/pay/history`), **UPI PIN** (`/customer/pay/pin`: create, change with the current PIN, or
  "Forgot UPI PIN" with the account password; easy PINs refused before sending).
- **Bottom menu on phones** (`components/shared/BottomNav.jsx`: Home, Pay, History, Alerts, Profile; below `lg`
  only) and "FinGuard Pay" in the customer sidebar. Payment sound (two short notes, Web Audio) and vibration after a
  payment is sent; can be muted.
- **Elsewhere:** notification type `PAY_UPDATE` (colour, wallet icon, opens FinGuard Pay or the payment that could not
  be sent); the customer's payment detail shows "Paid with", UPI reference, what happened to the money and the note;
  analysts see "FinGuard Pay: to a person / merchant · money …" on a flagged payment; admins get "Demo money" on each
  customer row (`components/pay/DemoBalanceDialog.jsx`: balance, set aside, PIN state, add up to ₹1,00,000, reset).
- **Tests:** `src/__tests__/tejas.pay.test.jsx` (28). Browser check (production build, mocked API, axe WCAG 2.1 AA,
  1280/375 px, light/dark): 64 new screens and the 72 earlier ones, 0 problems.

## TEJAS Pay-1a fix 1: audit lookups in the new database tests (14 Dec 2026)

Laptop run of `tejas.pay.api.test.js`: 16/19. The three failures were the test's own audit-log queries: they filtered on
`userId`, but audit entries store the person as `actorId`, so they counted 0. The app wrote the entries correctly. The
five queries now use `actorId`. Test only; no app code changed.

## TEJAS Pay-1a: FinGuard Pay backend — demo bank account, UPI PIN, app-style payments (14 Dec 2026)

Backend of the app-style UPI payments (decision 16). Everything is simulated: no real money, no real UPI, no real bank.
The screens follow in Pay-1b; the "Submit a transaction" form is unchanged.

- **Demo bank account** (`models/BankAccountModel.js`): one per customer, created on first use with ₹50,000; balance
  kept in paise (integer); the customer's own UPI ID `<name><3 digits>@fgpay`; account ending (4 digits).
- **UPI PIN**: 6 digits chosen by the customer in the app (never sent by email or SMS), stored only as a bcrypt hash
  (`select: false`), separate from the login password. Weak PINs (111111, 123456, …) refused. Changing it needs the
  current PIN; "forgot PIN" uses the account password. 3 wrong PINs lock PIN payments for 30 minutes (shorter than a
  real bank, for demos). Audited `UPI_PIN_SET / _CHANGED / _RESET / _LOCKED`; change, reset and lock are notified.
- **Paying** (`routes/PayAPI.js`, mounted at `/customer-api/pay`; logic in `services/payService.js`): a FinGuard Pay
  payment is an ordinary UPI payment for the fraud engines (`processTransaction` with the payee's UPI ID), so rules,
  ML, payee signals, the security code (D3) and payment controls (D4) apply unchanged. Before scoring, inside the
  customer's lock: PIN, daily limits (₹1,00,000 and 20 payments per India-time day), available balance. A refused
  payment is never stored. 12-digit reference number; note up to 50 characters; person (P2P, category
  `P2P_TRANSFER`) or merchant (category from the directory).
- **Money follows the status** (`Transaction.pay.settlement`): blocked when made → `NOT_DEBITED`; otherwise set aside
  (`RESERVED`) and then sent (`DEBITED`, payee customer credited and notified) when APPROVED, or released
  (`NOT_DEBITED`) when blocked / cancelled. Hooks: after storing, when a security check ends (`stepUpService`), when a
  case closes (`caseWorkflow`, with the money explained in the customer's outcome message). A payment that was BLOCKED
  when made never sends money, even if later cleared (the customer may already have paid again). Settlement is
  idempotent and re-run on every account/activity read, so it heals itself after a crash.
- **Demo directory** (`utils/payDirectory.js`): 9 merchants (two high-risk: casino, crypto) and 4 people with
  registered names (the simulated "verify name" step); other customers are found by their UPI ID. Unknown UPI IDs can
  still be paid, without a name.
- **Routes:** `GET account`, `PUT pin`, `POST pin/reset`, `POST balance` (PIN needed, like "Check balance"),
  `GET lookup`, `GET contacts`, `GET recent` ("Pay again"), `GET activity` (sent + received; the receiver sees only
  name, UPI ID, amount, note, reference), `POST /` (+ Idempotency-Key). Own limiters for PIN (10/min) and lookups (60/min).
- **Admin:** `GET /admin-api/users/:id/demo-account`, `POST /admin-api/users/:id/demo-balance` (`RESET` / `TOP_UP`
  up to ₹1,00,000, cap ₹10,00,000), customers only, audited `DEMO_BALANCE_RESET / _TOPPED_UP`, customer notified.
- **Other:** notification type `PAY_UPDATE`; enums `PAY_KINDS`, `PAY_SETTLEMENTS`; partial index on `pay.toUserId`;
  `BankAccount` added to `db:sync-indexes`. The `pay` key appears in payment responses only for FinGuard Pay payments,
  so the pinned response shapes of the Submit form are unchanged.
- **Tests:** `tejas.pay.units.test.js` (26, no database) and `tejas.pay.api.test.js` (19, database).

## TEJAS D4 fix 1: flaky case-assignment race test (14 Dec 2026)

Laptop run: 792/793. `cases.test.js` "two analysts grabbing an OPEN case at once" got 200 + 200. The route is right
(conditional `findOneAndUpdate`); the test was timing-dependent: when Alice's request finished before Bob's began, Bob
saw an ASSIGNED case and took it over (allowed, L-04). The test now holds each request's first `findById` until both
have read the case, so the two always overlap and exactly one wins (200) and one is told it changed (409). Test only;
no app code changed.

## TEJAS D4, step 4: customer payment controls ("kill switch") (14 Dec 2026)

A customer can freeze or unfreeze each payment method (UPI, card, net banking, wallet) at once — the payments
"switch off" facility RBI said it is considering. Backend and screens together, one push.

- **Stored on the user** (`UserModel.paymentFreezes: [{ method, frozenAt }]`, default empty, method from
  `PAYMENT_METHODS`). Nothing to migrate.
- **Routes** (`CustomerAPI.js`, logic in `services/paymentControlService.js`): `GET /customer-api/payment-controls` →
  every method with `frozen` / `frozenAt`; `PATCH /customer-api/payment-controls/:method { frozen: true|false }` →
  `{ controls, changed, cancelledPayments }`. Strict validation (`paymentControlRules`: known method, real boolean).
  Own rate limiter (`paymentControlLimiter`, 30 per minute per user) so an emergency freeze is never blocked by earlier
  profile edits. Freezing what is frozen (or unfreezing what is allowed) changes nothing and logs nothing.
- **A frozen method's payment is refused before scoring and never stored** (`processTransaction` →
  `assertMethodNotFrozenLocked` → `PaymentMethodFrozenError`, HTTP 409, `data.code = PAYMENT_METHOD_FROZEN`, method and
  `frozenAt`), inside the customer's lock. The refusal is audited (`PAYMENT_REFUSED_FROZEN`) so it can be counted. A
  retry of an earlier payment with the same Idempotency-Key still returns the original (the replay check comes first).
- **Freezing cancels that method's payments still waiting for a security code** (TEJAS D3,
  `stepUpService.cancelPendingForMethodLocked`: CANCELLED, audited `STEP_UP_CANCELLED` with `by: 'freeze'`), so a
  code entered later cannot make them.
- **Audit + notification**: `PAYMENT_METHOD_FROZEN` / `PAYMENT_METHOD_UNFROZEN`; the customer is told
  (notification type `PAYMENT_CONTROL`, linked to their account: new `relatedEntityType: 'USER'`), including "If you
  did not do this, change your password".
- **Analysts** see a customer's frozen methods on the flagged-payment list and detail (`userId.paymentFreezes`).
- **Model Insights** `paymentControls`: real customers with a frozen method, frozen now by method, and in the window:
  freezes, unfreezes, payments refused by a freeze (from the audit log). The demo generator never freezes; trust scores
  are not touched.
- **Screens**: "Payment controls" card on the customer dashboard (`PaymentControls.jsx`): one click to freeze; unfreeze
  asks once ("Allow UPI payments again?" → "Yes, unfreeze" / "Keep frozen"); the result is announced (including
  cancelled waiting payments). Submit: a frozen method is named above the button, which is disabled until another
  method is chosen (the server refuses it anyway). Analyst detail row "Frozen by the customer". Notification opens the
  dashboard. Model Insights card "Payment controls (customer freezes)". Audit log colour for freezes. The dashboard's
  open-alerts hint now mentions the security code (TEJAS D3).
- **Browser check** (production build, mocked API, axe WCAG 2.1 A/AA, 1280 / 375 px, light and dark): 24 new screens
  (dashboard card, freeze, unfreeze question, Submit warning, analyst row, Model Insights) plus the 48 screens of steps
  2b-2 and 3 — 72 screens, no violations, no sideways page scroll. It found one older problem, fixed: the dashboard's
  "Recent transactions" table scrolled sideways on a phone but could not be reached by keyboard (now a `ScrollRegion`).
- **Postponed (decided 14 Dec):** an audited "reset device reputation" tool for analysts/admins (the live test device
  has 11 fraud payments from testing, so its payments score HIGH/CRITICAL). Until then: test with a fresh Device ID.
- Tests: backend `tejas.paymentControls.units` (9) and `tejas.paymentControls.api` (10, MongoDB) — backend 793.
  Frontend `tejas.paymentControls.test.jsx` (11) — 700, coverage gates met.

## TEJAS D3, step 3b: the security check — screens (7 Dec 2026)

The screens for step 3a. **3a and 3b go live together** (one push).

- **`StepUpCheck`** (new, `components/common/StepUpCheck.jsx`): the customer's check of one payment — "Security check
  needed", the **Simulated SMS** with the code (labelled: FinGuardAI has no SMS service), a 6-digit code box
  (`autocomplete="one-time-code"`, digits only, checked before sending), time left and attempts left, "Send a new
  code" (once; then "New code already sent") and "Cancel payment". Wrong codes show the server's message and the
  attempts left; after the third, the outcome. At zero time it asks the server, which ends the check (at most every
  5 seconds if this device's clock runs ahead). `StepUpOutcome` shows how an ended check finished. Texts and helpers
  in `utils/stepUp.js`.
- **Submit result**: a MEDIUM payment opens with the check; when it ends, the result updates in place (status, and
  for 3 wrong codes the raised score, HIGH and "Was this you?"). Subtitle and scoring pipeline name the check
  ("Security code required"; then e.g. "Wrong security code 3 times, blocked and sent to an analyst").
- **Transaction history**: a waiting payment has a **Verify** button; the detail modal shows the check (or its
  outcome). The open payment is in the address (`?open=<id>`), so the code notification and the alerts page link
  straight to it; when the check ends the list reloads.
- **Badges**: `PENDING_STEP_UP` = "Waiting for code" (sky), `CANCELLED` = "Not completed" (slate), both with dark-theme
  colours.
- **Fraud alerts**: while a MEDIUM alert's payment waits for its code, the button is "Enter security code" (opens the
  payment) instead of "Acknowledge" (the backend refuses that, 409). **Notifications**: `STEP_UP_CODE` has a shield
  icon and opens the payment.
- **Analysts**: `StepUpNote` on the flagged-payment and case pages — "Security check failed", how many wrong codes,
  "score raised from 35 to 50".
- **Admin**: Model Insights card "Security checks (MEDIUM payments)" (passed / failed / timed out / cancelled /
  waiting, how the failed ones were closed, demo apart); the demo-generator summary lists CANCELLED and the checks'
  outcomes; STEP_UP_VERIFIED is green in the audit log.
- **Wording**: landing page, Model Card and the policy-floor note now say MEDIUM needs the customer's security code
  (it no longer says "approved with an alert").
- **Browser check** (production build, mocked API, axe WCAG 2.1 A/AA, 1280 / 375 px, light and dark): 28 new screens
  (pay → code, 3 wrong codes → blocked, history Verify, alerts, notification bell, analyst note, Model Insights) and
  the 20 screens of step 2b-2 — 48 screens, no violations, no sideways page scroll, no page errors. It found one
  problem, fixed: the alerts page's link was named "Enter the security code for …" while it shows "Enter security
  code" (WCAG 2.5.3 label in name).
- Tests: new `tejas.stepUp.test.jsx` (24); `round4ui` decision text updated. Frontend 689, coverage gates met.
  - Laptop run (7 Dec): 689/689, but React warned "two children with the same key" in the history detail: the code
    box and "Was this you?" both used the payment id as key. Fixed (`step-up-<id>`) in
    `FinGuardAI_TEJAS_Step3b_Fix1.zip`.

## TEJAS D3, step 3a: a real security check for MEDIUM payments — backend (7 Dec 2026)

Before this step a MEDIUM payment was marked "OTP" but simply approved: the code said "there is NO OTP step". Now it
waits for a one-time code. Backend only; the screens are step 3b, and **3a and 3b must be pushed together**
(without 3b's screens a customer could not enter the code, so every MEDIUM payment would time out).

- **New statuses** (`utils/enums.js`): `PENDING_STEP_UP` (waiting for the code) and `CANCELLED` (the customer cancelled
  or the check timed out: the payment was never made). `DECIDED_STATUSES` = APPROVED / HELD / BLOCKED.
- **How a check ends** (`services/stepUpService.js`, fixed numbers in `STEP_UP_POLICY`: 6 digits, 5 minutes, 3 wrong
  codes in total, 1 new code):
  - right code → **APPROVED**; the MEDIUM alert counts as "yes, that was me" (ACKNOWLEDGED);
  - 3 wrong codes → **BLOCKED** and raised to **HIGH** (score lifted to the HIGH band, reason "The security code was
    entered wrongly 3 times" first, `stepUp.escalated` + `scoreBefore` kept): it enters the analyst queue with its
    alert, the customer can still answer "Was this you?", the admin dashboard gets the live alert;
  - no answer in time → **CANCELLED** (outcome EXPIRED), the customer is told; cancel → **CANCELLED** (CANCELLED).
- **Design change from the proposal:** a timed-out or cancelled check is CANCELLED, not BLOCKED. As BLOCKED it would
  have lowered the customer's own trust score and counted as "loss prevented" when they simply changed their mind.
- **The code** is never stored: only an HMAC-SHA256 (key derived from JWT_SECRET, per-code salt, the payment id inside)
  in `Transaction.stepUpSecret` (`select: false`, removed when the check ends); constant-time comparison. Wrong codes
  count across a new code, so asking for a new code never gives more guesses.
- **Delivery:** no SMS provider, so the code arrives as an in-app notification `STEP_UP_CODE` labelled "Simulated
  SMS" (`deliverCode` is the one function a real SMS / push provider would replace). This shows the flow; it is not a
  second factor (same session). The passkey (optional step 3c) would be.
- **Routes** (`/customer-api/transactions/:id/step-up`): `GET` (state + the simulated SMS), `POST verify` `{ code }`,
  `POST resend`, `POST cancel`. 400 wrong code (attempts left; after the last one `data.status = 'BLOCKED'`), 409 not
  waiting / timed out, 429 second new code, 422 malformed. Own rate limiter (30 per minute per user). Acknowledging the
  alert of a waiting payment is refused (409): "that was me" is not a code.
- **Time-out:** `server.js` ends timed-out checks once a minute; the customer's own list and detail reads end them on
  demand (works on Render's free plan and offline).
- **Every change is inside the customer's lock and conditional on PENDING_STEP_UP**, so verify, cancel and the sweep
  can never both win (test: two right codes at once → one 200, one 409). Afterwards the trust score and the device
  reputation are recalculated; a failed check also counts as a suspected fraud on the device.
- **Trust score and device reputation count decided payments only** (`utils/statusCounts.js`): a waiting payment is
  undecided and a cancelled one never happened. Every older payment has a decided status, so old numbers are unchanged.
- **Demo generator** (`simulationService.js`): a synthetic customer cannot type a code, so each MEDIUM check is ended at
  once by scenario (`simulatedStepUpOutcome`): the real customer passes (normal, large amount, risky merchant, new
  phone), a takeover abroad fails, a new phone with a bigger amount and a burst never answer. Its summary now has
  `byStepUp`, and `byRiskLevel` is the band each payment was scored in.
- **Model Insights** gets `stepUp` (real and demo apart): checks, waiting, verified, failed, expired, cancelled, and how
  the cases of failed checks were closed (were the people who failed really fraudsters?).
- Analysts' flagged list includes `stepUp`; the customer view and the submit response carry only the public part.
  Unchanged: verified MEDIUM payments still never teach the behaviour profile (L-01); older MEDIUM payments stay
  APPROVED; the ML service; no new index and no migration.
- Tests: new `tejas.stepUp.units` (21, no database) and `tejas.stepUp.api` (12, MongoDB: code never stored or returned,
  verify, 3 wrong codes → analysts, new code, cancel, sweep and on-demand time-out, acknowledge refused, owner only,
  malformed codes not counted, simultaneous verifies, Model Insights). Updated for MEDIUM = waiting: `transactions`,
  `fraudAlerts` (the code SMS is one more notification), `ml.integration`, `tejas.payee.api`, `tejas.challenger.api`,
  `round2b.api` (generator summary), `round2a.units` and `round2a.api` (response keys), `admin` (comment). Backend 774.
  - Laptop run 1 (7 Dec): 773/774 — `round2a.api` also pins the submit response keys and was missed; fixed in
    `FinGuardAI_TEJAS_Step3a_Fix1.zip`. All 12 new step-up database tests passed on the first run.

## TEJAS D5, step 2b-2: challenger in shadow mode — backend and screens (5 Dec 2026)

The backend now sends the five payee signals, so model v2 scores every payment next to v1. **v1 still decides**;
v2's opinion is only stored and shown to analysts and admins for comparison. Promoting v2 is a later step.

- **Payload** (`mlFeatureBuilder.buildPayeeFeatures`, `utils/enums.js` `ML_CHALLENGER_FEATURE_KEYS`): when the
  payee signals are known, the 15 v1 inputs plus `firstTimePayee`, `payeeAgeDays`, `sendersLast24h`,
  `payeeIsVpa`, `payeeWatchlisted` (20). Unknown payee → the plain v1 payload, as before. The 24-hour inflow is
  never sent.
- **Client** (`mlClient.js`): `parseChallenger` reads the extra block and drops it if anything is malformed (the
  v1 answer is kept). If the ML service rejects the payee keys (an older service: 422), the client retries once
  without them and sends v1 payloads for 30 minutes (`PAYEE_RETRY_MS`), so a version mismatch never turns into
  rule-engine fallbacks.
- **Storage** (`TransactionModel.scoring.challenger`): model version, score, probability, reasons and reason
  features. It does not change the final score, risk level or status.
- **Privacy fix (my mistake in step 1):** the customer payment detail (`GET /customer-api/transactions/:id`)
  returned the whole stored payment, including the payee's senders in 24 h and 24-hour inflow (other
  customers' activity), and the customer alert detail/acknowledge routes populated the whole payment too.
  Now: `transactionService.customerTransactionView` (customer payee view, no challenger, no idempotency key)
  and `CUSTOMER_ALERT_TXN_FIELDS` (only the fields the alert screen shows). Tests check both.
- **Analyst view** (`MlExplanation.jsx`): one line under the ML explanation — what the challenger would give and
  its three main reasons, saying it does not decide. Customers never see it.
- **Model Insights** (`modelInsightsService.js`, `ModelInsights.jsx`): "Challenger model (v2) vs current model
  (v1)": band agreement matrix, who rated higher, mean score difference, closed cases (which model alone would
  have flagged confirmed fraud / false alarms), biggest disagreements. "Payee watchlist hold": payments to a
  listed payee, how many were held only because of the list, held/blocked/approved, closed cases fraud vs false
  alarm — the live data for open decision 10. **Real and demo-generator payments are counted separately**
  (`isSimulated`); the demo ones follow the simulation v2 was trained on, so they cannot show whether v2 works.
- **Model Card** (`/model`): new section "Challenger model fg-xgb-2.0.0 (being compared, not deciding)" — test
  results side by side, scam types, payee input importance. A test checks every number against
  `model_meta_v2.json`, `metrics_v2.json` and `model_comparison.json`.
- **Tests read `MONGO_URI_TEST` from `backend/.env`** (`tests/env.js`, only that one key, only when not already
  set), so the PowerShell `$env:MONGO_URI_TEST = ...` line is no longer needed. `setup.js` still refuses any
  database whose name does not contain "test".
- **Accessibility:** the new tables and the two older Model Card tables (results, calibration — the calibration
  table was wider than a 375 px screen) are `ScrollRegion`s, keyboard-scrollable on phones (axe
  scrollable-region-focusable). Browser check: submit, history, analyst detail, Model Insights, Model Card at
  1280 / 375 px, light and dark — 20 screens, no axe violations, no sideways page scroll.
- **Checked end to end** with the real ML service (gunicorn, both models) and the backend scoring code: a scam
  payment → v1 2 (LOW), challenger 5; a payment to a watchlisted mule → v1 0, final 60 HIGH by the watchlist
  hold, challenger 2; a regular shop → 0 / 0; unknown payee → v1 payload, no challenger, no fallback.
- Tests: backend `tejas.challenger.units` (28), `tejas.challenger.api` (8, MongoDB); `ml.units` and
  `tejas.payeeScoring.units` updated for the new payload. Backend 741. Frontend `tejas.challenger` (7);
  `round4b` counts one more "68 %" cell (the new table) — 665. ML service: README payee SHAP order corrected
  (no code change, 158).

## TEJAS D5, step 2b-1: model v2 (challenger) with payee signals — ML service only (3 Dec 2026)

Model v2 learns from who receives the money. It runs **next to** v1 and decides nothing; the backend starts
sending payee signals in step 2b-2. No backend or frontend change in this step.

- **Generator** (`training/generate_data.py`): every payment gets a payee (shops by merchant name or their UPI
  QR, friends' UPI IDs, new people, mule and scam UPI IDs) and the five signals the backend computes
  (`payeeService.computePayeeSignals`: first payment to the payee, payee age, different senders in 24 h, UPI ID
  or merchant, watchlisted). The watchlist follows confirmed reports; wrong entries (a shop's QR, an honest
  person in a wrongly confirmed dispute) are removed after a review, as in the app. The payee draws come from a
  **separate random stream**: every v1 column of every row is unchanged (two fingerprints pinned in a test), and
  retraining v1 on the new data reproduces `model/fraud_model.json` byte for byte.
  - Two first versions of the payee world were corrected before training on the evidence of the data itself:
    honest UPI IDs stayed listed forever (3.3 % of honest payments went to a "watchlisted" payee), and mule
    UPI IDs were spread over too many weeks to ever collect from three victims in a day.
- **Contract** (`app/features.py`): a `FeatureSet` class; `V1` is the unchanged 15-key contract (all old names
  still mean v1), `V2` = v1 + `firstTimePayee`, `payeeAgeDays`, `sendersLast24h`, `payeeIsVpa`,
  `payeeWatchlisted`. Payee reason sentences never contain other customers' numbers.
- **Training** (`train.py --feature-set v2`): same split, seed and settings; monotonic: first payment, younger
  payee, more senders, watchlisted never lower the risk. → `model/fraud_model_v2.json` (`fg-xgb-2.0.0`),
  `model_meta_v2.json`, `reports/metrics_v2.json`, `shap_summary_v2.png`.
- **Rule copy** (`rule_engine.py`): the step 2a payee rule, same numbers as the backend's `PAYEE_RULE` (a test
  table mirrors the backend's). `evaluate_floor.py` gained the watchlist hold (`apply_app_decision`) and stays
  the historical v1 measurement (its report reproduces exactly).
- **New `training/compare_models.py`** → `reports/model_comparison.json`: rules (6 / 7), v1, v2, the app's
  decision today and with v2; the payee rule's three parts and a threshold sensitivity table.
- **Serving** (`model.py`, `server.py`, `config.py`): v2 is loaded next to v1 (`ML_CHALLENGER=off` or no v2
  files → v1 only). A payload with all five payee signals is scored by v1 exactly as before plus v2 in an extra
  `challenger` block; partial payee data is a 422; `/health` adds `challengerVersion`, `/contract` the v2
  contract. Today's backend sends v1 payloads and only reads known fields, so nothing changes for it.
  Measured: +3 MB memory (190 MB of Render's 512 MB), +0.9 ms per request with payee data.
- **Results** (test set, 713 fraud): v2 PR-AUC 0.768 → **0.798**; at HIGH precision 0.912 → 0.915, recall
  0.682 → **0.710**, false alarms 47 → 47; scam payments caught 2.4 % → **19.5 %**, SIM swap 87 % → 93 %,
  mule cash-out 43 % → 47 %. Payee rule parts (all payments): watchlist 24.6 % fraud, possible mule 13.1 %,
  first large payment to a UPI ID 7.8 % (base rate 0.65 %). The numbers were not changed.
- **Finding for step 2a's watchlist hold:** in this simulation the hold adds 35 HIGH false alarms (47 → 82) and
  catches almost nothing extra; most payments to a listed payee here are honest. It depends on how often a
  listed mule is still paid by new victims, which simulated data cannot settle. v2 gives the watchlist no
  weight (too few examples). To be decided with live Model Insights data (step 2b-2).
- Tests: `tests/test_challenger.py` (52) — feature sets, challenger model (SHAP additivity, payee monotonicity,
  one payee fact alone never alerts), API (v1 answer unchanged, challenger block, 422, switched off), generator
  (v1 fingerprints, backend signal definitions, watchlist), payee rule port, app decision. 158/158 + ruff.

## TEJAS D1, step 2a: payee signals in the fraud score (3 Dec 2026)

The payee signals from step 1 now score. Step 2b (generator scenarios, the Python rule copy, model v2 next to v1) follows.

- **Seventh rule, "Payee risk"** (`fraudDetectionService.js`, `PAYEE_RULE`, cap 60). All values in one frozen object,
  to be re-measured in step 2b:
  - payee on the **watchlist**: +50, or the admin's HIGH band if that is higher, so it alone is always HIGH (held);
  - **possible mule**: a UPI ID first paid at most 7 days ago, paid by at least 3 different customers in 24 h: +25 (MEDIUM);
  - **first payment to a UPI ID, more than 3× the customer's average** (customers with a history only): +10. With the
    amount rule (+15) this is MEDIUM, the basis of the D2 scam check.
  - Mule and first-payment points need a UPI ID: a shop is normally paid by many people, and a big purchase at a new
    shop is ordinary. A first version also scored merchant payees and customers without a history; the test audit
    showed that it duplicated the high-value rule and turned every HIGH casino payment of the demo generator into
    CRITICAL (no HIGH band left), so it was narrowed before release.
  - Unknown signals (lookup failed) add 0 points.
- **Watchlist hold with the ML model on** (`scoringService.js`): model v1 knows nothing about payees, so a watchlisted
  payee is a hard policy signal **without** the cap below HIGH: the ML score is raised to the rule score (at least
  HIGH). The payment is held (blocked when the rules say CRITICAL) and reaches the analyst queue. Stored as
  `scoring.ruleFloor` + new `scoring.watchlistHold`. Its reason is always named first, even when the model alone
  already scored higher. Mule and first-payment signals are not holds: with ML on, the model decides them until v2.
- **Privacy:** customers see the reasons, so they never contain other customers' numbers ("receiving money from many
  different people", not "6 senders, ₹38,000").
- New alert type **`PAYEE_RISK`** (FraudAlert, ML signal list, the alert recreated on an idempotent retry); breakdown
  rule list `SCORE_RULES` in `utils/enums.js`. Payments scored before this keep their six-row breakdown. No migration.
- Frontend: a 7th breakdown colour (indigo-700, ≥ 4.5:1); the ML note and the scoring pipeline name the watchlist hold
  ("held or blocked on the rule engine's score"); "Seven warning-sign rules"; the customer warning no longer says
  "confirmed fraud cases" (the watchlist also holds analyst reports); Model Card, Model Insights hint and landing text
  updated. The browser check found the old floor note ("only the model can hold or block") on a watchlist hold, which
  is how `watchlistHold` came about.
- Tests: `tests/tejas.payeeScoring.units.test.js` (30, no database); `tests/tejas.payee.api.test.js` +6 (database:
  rules and ML hold, removed entry, mule, first payment, R-05 replay) and its two step-1 "shadow mode" tests rewritten;
  the six-rule assertions in five suites now expect seven. Frontend `tejas.payee.test.jsx` +4, contrast test 7 colours.
- Checked in the Claude workspace: backend lint and every database-free suite (no new failure vs. the baseline; the
  rule engine keeps 100 % lines, 91 % branches), frontend lint, 658/658 with coverage, production build, and a real
  browser (production build, mocked API): Submit result, history detail and analyst investigation at 1280/375 px in
  both themes, 12 screens, 0 axe violations, no overflow, no page errors.

## TEJAS D1, step 1: payees and the payee watchlist (14 Nov 2026)

Who receives the money, so that mule accounts (one payee collecting from many victims) become visible. **Shadow mode:**
the new payee signals are stored and shown to analysts, but they do not change any fraud score yet (step 2 adds them to
the rule engine and the ML model, and retrains it).

- **Payee on every new payment.** Optional `payeeVpa` (UPI ID, `name@bank`) on `POST /customer-api/transactions`;
  without it the merchant is the payee. Stored as `payee { key, vpa? }`; keys are `vpa:<upi id>` or
  `merchant:<name>`, compared case- and space-insensitively (`utils/payee.js`). A malformed UPI ID is a 422.
- **Payee signals at payment time** (`payeeSignals`, earlier payments only): first payment of this customer to the
  payee, days since anyone first paid it, distinct customers who paid it in 24 h, ₹ received in 24 h, on the
  watchlist. The customer's response shows only `firstTimePayee` and `watchlisted` (other customers' activity stays
  with analysts). A failing lookup leaves the signals out instead of failing the payment.
- **Payee watchlist** (`PayeeWatchlist`, a shared negative registry): `GET/POST /analyst-api/payees/watchlist`,
  `DELETE /analyst-api/payees/watchlist/:id` (soft removal, history kept; adding again reactivates). Fraud confirmed
  (case RESOLVED) adds the payment's **UPI ID** payee automatically with the case as evidence; merchant payees are
  never added automatically. Audited: `PAYEE_WATCHLISTED`, `PAYEE_UNWATCHLISTED`.
- **Payee profile** `GET /analyst-api/payees/profile?key=…`: totals, last 24 h, distinct senders, risk mix, recent
  payments, watchlist status. Audited as `PAYEE_VIEWED` (it reads other customers' payments).
- The flagged-transactions list returns `payee` and `payeeSignals`.
- **One-time backfill** for existing databases: `npm run db:backfill-payees` (or `:offline`) gives older payments
  their merchant payee; run `npm run db:sync-indexes` first for the two new indexes. Idempotent.
- Tests: `tests/tejas.payee.units.test.js` (52, no database) and `tests/tejas.payee.api.test.js` (database);
  the two response-shape tests now include `payee` and `payeeSignals`.

**Frontend (zip 2):**
- *Submit transaction*: optional **Payee UPI ID** field, validated with the same rules as the API
  (`src/utils/payee.js`, pinned to the backend's examples by a test). The result shows "Paid to" and warns the
  customer when the payee is on the watchlist, or notes a first payment to a UPI ID (`PayeeNotice`). Every example
  payment now sets the UPI ID, and a new example "Unknown UPI ID" shows the mule pattern.
- Analysts: a **payee panel** on the flagged-transaction investigation and the case page (who received the money,
  watchlist status, "paid by N customers in 24 h", first payment, new payee; linked to the profile); a **Payees**
  page (look up a UPI ID or merchant, `?key=` deep links); a **Payee Watchlist** page (add, filter, remove with a
  reason). Flagged CSV export has a Payee column.
- Checked in a real browser (production build, mocked API): 24 screens in both themes at 1280 px and 375 px with no
  axe WCAG 2.1 A/AA violations, no horizontal page overflow and no console errors. That run found two problems,
  fixed: the payee profile's payments table was not keyboard-scrollable on phones (now a `ScrollRegion`), and the
  watchlist table pushed the Remove button off a 1280 px screen.
- Tests: `src/__tests__/tejas.payee.test.jsx` (40); the CSV header test includes the Payee column.

**Flaky chart test fixed (23 Nov):** the three `BarCard` tests in `src/__tests__/charts.test.jsx` failed now and then on
the Windows laptop (and once in the Claude workspace). Recharts animates bars in unless the user prefers reduced motion;
jsdom has no `matchMedia`, so the bars only appeared after the animation frames, about 2 s per test here and about 5 s
on the laptop, right at the 5 s wait. The test now reports "prefers reduced motion" (`vi.stubGlobal('matchMedia', …)`),
so the final bars are drawn at once, as for a reduced-motion user in a real browser: about 0.08 s per test. Test change
only, no app change. Checked: 654/654 twice with `--coverage` while all CPU cores were kept busy.

## New security advisories and npm's install-scripts notice (31 Oct 2026)

Advisories published after the upgrade, all in development and test tools (none ship to the live site):
- **follow-redirects ≤ 1.16.1** (high): via axios in the frontend and mongodb-memory-server in the backend. Pinned to `^1.16.2` with `overrides`.
- **minimatch < 11.0.1** (moderate): inside ESLint and test-exclude. Pinned to `^11.0.3` (both apps).
- **glob 9 – 14.0.1** (moderate): inside Jest. Pinned to `^14.0.3` (backend).
- Checked first that every user of these packages calls only APIs that did not change. Afterwards ESLint still checks the same files (backend 105, frontend 166) with 0 problems, backend coverage measures the same 44 files with identical numbers, all tests pass (backend 599, frontend 614) and the build works.
- `npm audit` now: frontend **0**, backend **5 low** (deepmerge inside Jest; no fixed version exists yet; test tool only).

npm 11's notice "3 packages have install scripts not yet covered by allowScripts" (backend only):
- `@parcel/watcher` (Jest file watcher; builds from source only when no prebuilt binary exists), `unrs-resolver` (Jest; checks its native binary) and `mongodb-memory-server` (downloads a MongoDB binary, which this project never uses, because tests use `MONGO_URI_TEST`).
- Verified with a clean `npm ci --ignore-scripts`: lint clean and all 599 tests pass with none of the three scripts run.
- Recorded as denials with `npm deny-scripts` (`allowScripts` in `backend/package.json`). npm 11 stops showing the notice, a future npm that blocks unreviewed scripts will skip them on purpose, and npm 10 ignores the field.

## Everything to the latest version (29 Oct 2026)

Every package in all three parts is on its newest release. Only the restore point `pre-upgrade` (git tag) has the old versions.

| Part | Upgrades | Code changes they needed |
|---|---|---|
| Backend | eslint 10, @eslint/js 10, dotenv 18, express 5.3, **express-rate-limit 8.7.2** (security fix for `skipSuccessfulRequests`), mongoose 9.11.4, all others at latest; `test-exclude` overridden to 8.0.0 (same code, current glob), so `npm ci` prints no deprecation warnings | The four per-user rate limiters fall back to the IP through `ipKeyGenerator`: an IPv6 visitor is counted per /56 network, so rotating addresses no longer dodges a limit. `max` → `limit`. New `tests/rateLimiter.test.js`. |
| Frontend | **recharts 3.10**, eslint 10, jsdom 30, @testing-library/jest-dom 7 (+ its required peer @testing-library/dom), axios 1.21, react 19.3.1, react-hook-form 7.91, react-router-dom 7.18.5, vitest 5.0.5, all others at latest | recharts 3: per-bar colours drawn through the bar `shape` (`Cell` is deprecated); legend **and** tooltip keep the order Transactions → 7-day average → forecast (recharts 3 sorts both alphabetically); `Legend position="top"` (replaces deprecated `verticalAlign`). ESLint 10 tracks JSX itself, so the local `jsx-uses-vars` rule is gone; `npm run lint` now checks the whole frontend. New `tests/charts.test.jsx`. |
| ML service | numpy 2.5.4, pandas 3.1.0, shap 0.54.1, pytest 9.2.0, ruff 0.17.3; **Python 3.14** is the main version (3.13 still tested) | None. Retraining from seed 42 with the new libraries gives the **byte-identical** model file and identical metrics and rule-floor reports. |
| CI and runtimes | actions/checkout, setup-node and setup-python v7; ML on Python 3.13 and 3.14. **Node.js 24 everywhere** (decided 31 Oct: Vercel offers no Node 26): CI, Render, Vercel and local machines; `engines` is `^24.15.0` (the test environment jsdom 30 needs 24.15+). The project was also run once on Node 26.12 (599/614 tests, build, API start all pass), so a later switch is safe. | Backend `.node-version` / `.nvmrc` pin 24 on Render. |

Found and fixed during the three error checks (none caused by the upgrade unless noted):
- Analyst dashboard: the read-only "Latest flagged transactions" table could not be scrolled with the keyboard on narrow layouts (axe `scrollable-region-focusable`, present before the upgrade). New `ScrollRegion` makes it a focusable, labelled region only when it overflows.
- `public/theme-init.js` had an unused `catch (e)`; it was never linted before (`npm run lint` only covered `src`).
- `VITE_DEV_HOST` (the launcher setting) was missing from `frontend/.env.example`; a stale "coming" comment on the ACKNOWLEDGED badge.

Checks:
- **Pass 1, syntax and integrity:** clean installs with no warnings; 165 scripts parse; Python compiles; all 331 tracked files are valid UTF-8 / JSON / YAML with no corruption; 6 images decode; backend lint + 599/599 with coverage on MongoDB 7.0 and 8.0; frontend lint + 614/614 with coverage gates + build; ML 106/106 on Python 3.14 and 3.13; Render-style ML install starts under gunicorn.
- **Pass 2, semantics and cross-module:**
  - all 52 frontend API calls match a backend route and method;
  - the backend, the ML service and the trained model agree on the 15 features, payment methods and maximum amount;
  - 5,000 fuzzed feature sets from the real backend builder are all accepted by the real ML validator;
  - enums, badge colours, case workflow and audit types agree between backend and frontend;
  - environment variables are documented, and no dependency is missing or unused;
  - production dependencies have 0 known vulnerabilities (npm audit, pip-audit).
- **Pass 3, runtime:**
  - fresh install of the full stack (Python 3.14);
  - real UI journeys in both themes: register → ML-scored takeover → "Was this you?" → analyst opens, assigns and resolves a case → payment BLOCKED → customer notified → thresholds preview, simulation, model insights, user deactivate and reactivate → audit log → theme toggle → sign out;
  - no page errors, 5xx or axe violations, and no sideways scroll at 375 px;
  - offline setup, copy, accounts and launcher from a clean install;
  - API boots on Node 26.
- Remaining, outside our control: 5 low-severity `deepmerge` advisories inside Jest (test tooling only, no patched version exists).

## CI database version (29 Oct 2026)

GitHub's runners moved to a Linux kernel (6.19+) on which MongoDB 8.0 and newer refuse to start ("MongoDB cannot start: Linux kernel versions 6.19 and newer has a known incompatibility", [MongoDB production notes](https://www.mongodb.com/docs/manual/administration/production-notes/), SERVER-121912). The backend CI job therefore failed before any test ran. The CI service container is now `mongo:7.0`, which is not affected. The full backend suite passes on MongoDB 7.0.34 (592/592) and on 8.0.23. Not affected: the live site (Atlas is managed by MongoDB) and the offline demo (Windows).

## Offline demo kit (26 Oct 2026)

| Change | Details |
|---|---|
| Offline settings | `npm run offline:setup` writes `backend/.env.offline` (git-ignored): local MongoDB `finguardai_offline`, local ML service at `127.0.0.1:5001`, new local-only JWT secret and ML key, and the admin login and invite code copied from `.env`. The `*:offline` scripts start Node with `--env-file=.env.offline`, so `.env` (Atlas) is never changed. |
| Copy the live data | `npm run offline:copy` copies every collection and index from the live database to the local one. Atlas is only read; the target must be on this machine and is replaced. |
| Fresh data | `seed:admin:offline` and `seed:demo:offline`. The demo seed now adds an account-takeover payment for Aarav, so the "fraud confirmed" case exists with the ML model too (before, his casino payment stayed MEDIUM under the policy floor and that case was never created), and opens one case per customer. |
| Launcher | `start-offline.cmd` / `start-offline.ps1` (Windows PowerShell 5.1): checks the setup and MongoDB, starts the ML service, waits until the model is loaded, then the API and website, and opens the browser. Already-running parts are reused. |
| Avatar | A profile picture that cannot load (Cloudinary, offline) now falls back to the initials instead of a broken-image icon (`components/common/Avatar.jsx`, used by the navbar and profile page). |

| Windows fix (29 Oct) | On Windows the website's dev server listened on IPv6 `::1` (what `localhost` means there), so the launcher's IPv4 check never saw it and the browser did not open. The launcher now starts it with `VITE_DEV_HOST=127.0.0.1` (new optional setting in `vite.config.js`), checks both `127.0.0.1` and `::1`, and waits up to 2 minutes for the first start. `offline:accounts` columns now fit long emails. |

Checks: backend 590/590 on **real MongoDB 8.0** (13 new tests, including passwords with spaces, `#`, quotes and backslashes read identically by dotenv and Node's `--env-file`); frontend lint and 607/607 with coverage gates. The full offline path was rehearsed on real MongoDB:
- a pretend "live" database seeded with ML scoring;
- `offline:setup` and `offline:copy` (documents and indexes identical);
- the launcher (run with PowerShell 7 and stand-ins for the Windows-only commands);
- signing in with the copied admin (password with spaces and `#`), demo customer and analyst;
- every admin page with no errors, and a new payment scored by the ML model.

## Round 4, last part: model transparency and CI (15 Oct 2026)

| ID | Change |
|---|---|
| R4-09 | **Public model card** at `/model` (no sign-in, outside the wake gate): purpose, training data, results against the rule engine, results by fraud type, calibration, what the model looks at, fairness and privacy, limitations, and how FinGuardAI uses it. Every number is in `components/modelcard/modelFacts.js`, and a test checks each one against `ml-service/model/model_meta.json` and `ml-service/reports/*.json`, so the card cannot drift from the model. Landing page links to it. |
| R4-08 | **Admin "Model insights"** (`/admin/model`, `GET /admin-api/model-insights?days=7\|30\|90`): share of payments scored by the model and why the rules took over, policy-floor count, a 4 × 4 ML-band vs rule-band agreement table, the ten biggest disagreements, live mean \|SHAP\| over the last 500 model-scored payments, and closed-case outcomes by engine and by the customer's "Was this you?" answer. Uses only simple queries and `$group`, so it also runs on the test stand-in database. |
| R4-12 | **GitHub Actions CI** (`.github/workflows/ci.yml`): on every push and pull request, three parallel jobs with no secrets: backend (ESLint, Jest with coverage, throw-away `mongo:8` container), frontend (ESLint, Vitest with coverage gates, production build) and ml-service (ruff, pytest). Checked with actionlint, and each job's steps were rehearsed from a clean clone. |
| Housekeeping | Removed `backend/state.json`, a file the local test database stand-in wrote by accident (no secrets in it), and added it to `backend/.gitignore`. |

Checks:
- Backend: lint; 577 tests. On the stand-in database, the same 40 failures as before, caused by operators the stand-in lacks; the 5 new tests pass. 577/577 expected on real MongoDB (CI and Atlas).
- Frontend: lint; 605/605 with the coverage gates; production build. All from a clean `npm ci`.
- ML service: ruff clean; 106/106 in a fresh virtual environment.
- axe-core WCAG 2 A/AA on `/model` and `/admin/model`, both themes: no violations. No horizontal scrolling at 375 px.

## Round 4: Guardian look and demo flow (14 Oct 2026)

| ID | Change |
|---|---|
| R4-01 | **Two themes.** A light theme and a dark "night watch" theme, chosen before the first paint (`public/theme-init.js`), with a toggle in the navbar and on the public pages; it follows the device setting until the user picks one. All colours are CSS variables (`src/index.css`), so component class names did not change. Fonts are self-hosted: Rajdhani (headings, numbers) and IBM Plex Sans. Charts read their colours from the theme (`useChartColors`). New shield emblem and favicon. |
| R4-02 | **Public landing page** at `/`, rendered outside the server wake gate so it appears at once. It wakes the API in the background and shows the server status, and it replays three real scoring results (`components/landing`). |
| R4-03 | **Example payments** on *Submit transaction*: everyday payment, account takeover, high-risk merchant, very large payment. They fill the form only; the customer still submits. |
| R4-04 | **Scoring pipeline** on the result: rule engine → ML model (score, version, time) → decision, including why the rules decided and whether the policy floor applied. The backend stores `scoring.mlLatencyMs`. |
| R4-10b | **"Was this you?"**: on a held or blocked payment the customer confirms or disputes it, with an optional note (`POST /customer-api/transactions/:id/response`). Evidence only: the status never changes. It is stored once, audited (`CUSTOMER_RESPONDED`), and the assigned analyst (or every active analyst) gets a `CUSTOMER_RESPONSE` notification. Analysts see the answer on the flagged-payment and case pages. |
| R4-05 | Optional **one-click demo sign-in** (customer and analyst only, never admin), off unless `VITE_DEMO_LOGINS=true`. |
| R4-06 | **Link previews** (Open Graph and Twitter tags, `og-image.png`; the absolute URL comes from Vercel automatically). |
| R4-07 | **Root README** with live links, screenshots, how scoring works, results, local setup, tests, deployment and troubleshooting. |

Checks:
- Backend: lint; 572 tests (the same 40 emulator-only failures on the stand-in database; 572/572 expected on Atlas).
- Frontend: lint; 598/598 with the coverage gates; production build.
- ML service: 106/106.
- axe-core WCAG 2 A/AA scan of 10 pages in both themes: no violations.
- No horizontal scrolling at 375 px.
- Browser end-to-end run: landing → register → example payment → held → dispute → the analyst sees the answer and is notified.

---

## Error-check round after Phase 10 (14 Oct 2026)

Source: *FinGuardAI Error Check Report (Phase 1–10 zip)*. No High-severity errors were found; all items below are fixed.

| ID | Fix |
|---|---|
| E-01 | One amount limit everywhere: ₹100 crore (form, backend validator, ML contract + `model_meta.json`), pinned by a test in each service. Payments above ₹10 crore used to be rejected by the ML service (422) and were always rule-scored. |
| E-02 | Thresholds page explains which settings the ML model uses (bands for every payment; merchant list and high-value amount as policy) and which only drive the rule engine. |
| E-03 | Root README: planned with the Round 4 look (screenshots must match). |
| E-04 | ML service refuses to start with the `.env.example` placeholder key (as the backend already did). |
| E-05 | ML reasons use Indian digit grouping (₹1,50,000; 5,43,478.3×), identical to the backend's SHAP labels. |
| E-06 | One request id per scoring call: sent as `X-Request-Id`, logged when the rules take over, stored in the TRANSACTION_SUBMITTED audit entry. |
| E-07 | Admin scoring card names the real cause: wrong API key, rejected answer, contract mismatch, or waking up. |
| E-08 | ML alerts without a mapped reason are classified by the strongest SHAP feature (then the rule signals), not as COMPOSITE. |
| E-09 | ML client releases unread HTTP bodies on error paths. |
| E-10 | Duplicate `backend/seedDemoData.mjs` removed; Phase 10 doc, architecture doc and ML README updated; ruff clean with default rules (generator output verified byte-identical). |
| D-1 | **Alert-only rule floor**: high-risk merchant, blacklisted device or high-value amount → at least MEDIUM when the rules rate it MEDIUM+, never HIGH by the floor alone. Measured with `training/evaluate_floor.py`: HIGH unchanged (precision 0.912, 47 false alarms); MEDIUM alerts 0.56 % → 2.63 %; mule cash-outs caught at MEDIUM 54.7 % → 84.9 %. An uncapped floor (HIGH false alarms 269) was rejected. |
| D-2 | **Wake on visit**: the Submit page (`POST /customer-api/ml-warm-up`) and the admin dashboard wake an ML service silent for 10 minutes; during a cold start payments skip straight to the rules instead of waiting 2.5 s. Never on a timer. |

Checks: ML service 106/106 pytest + ruff; backend lint + 566 tests (the same 40 emulator-only failures as before on the stand-in database); frontend lint + 577/577 + coverage gates + build; end to end with the real gunicorn ML service, the real backend, Vite and Chromium.

---

## Round 1: review round after the frontend build

Source of the IDs: `FinGuardAI_Error_Check_Report.md` (D-, L-, F-) and `FinGuardAI_Complete_Zip_Error_Report.md` (N-).
Verified at the end of the first round: backend 221/221 tests, frontend lint clean + 285/285 tests + production build, both from a clean `npm ci` on the committed lockfiles; every page and the main workflows were also exercised live in a headless browser against the fixed backend.

## Decisions you made
- **MEDIUM risk** stays APPROVED (no OTP flow) but no longer trains the "normal" profile (L-01).
- **Analyst sign-up** needs `ANALYST_INVITE_CODE` (L-11).
- **`COOKIE_MODE`** switch added: `cross-site` (default) or `same-site` (D-02).

## Fixed: backend
| ID | Change |
|---|---|
| L-01 | Only LOW-risk approved transactions update the behaviour profile, known devices and usual locations; MEDIUM wording corrected |
| L-02, L-04, BE-11/12 | Case workflow enforced server-side (transition table, assignee-only status change, atomic update, reassign keeps status, unique `fraudAlertId`). DISMISSED sets the alert to DISMISSED, releases the transaction (HELD/BLOCKED → APPROVED) and notifies the customer; RESOLVED keeps it blocked. `lossPrevented` no longer counts dismissed cases |
| L-05, N-14 | `YYYY-MM-DD` filters are IST days on every endpoint; trends window starts at IST midnight, peak hours use the same window |
| L-06 | A user's sockets are closed on logout, deactivation and password change; handshake rejects revoked/inactive users |
| L-08, N-28 | Per-user (and per-device) lock around transaction submission: velocity, trust score and reputation see consistent state |
| L-09 | Unknown e-mail costs the same bcrypt comparison as a wrong password |
| L-10, L-13, N-26 | `isString` + length caps on transaction/role fields; missing body no longer 500s; null nested objects → 422 |
| L-12 | Register limiter counts every request; change-password limiter (5 failures/15 min per user); transaction limiter per user |
| L-14 | Threshold validation (ints, `maxPerDay ≥ maxPerHour`, merchant list limits, finite amount); audit stores before/after |
| L-15 | Dead cookies cleared on logout/check-auth; `express.urlencoded` removed; password max 72 bytes; exact-millisecond token revocation after a password change; merchant/city matching normalised; trust-score velocity live; `en-IN` formatting; ids beyond 99,999; new indexes; behaviour profile without `Math.max(...)`; post-commit helpers can no longer turn a saved transaction into a 500; failed-login and alert-creation audit entries; page cap |
| N-09 | Uploads: magic-byte check, Cloudinary failures → 502, old image destroyed best-effort |
| N-11 | `TZ` forced from `APP_TIME_ZONE`, validated at startup, used consistently |
| N-24, N-25, N-29 | Note POST returns the full saved note; `resolutionSummary` validated whenever present; dead branch removed |
| D-04, D-05, D-09, D-10 | Startup checks (DB name, Render without production, placeholder secrets); test-DB name guard; seed refuses weak passwords on remote/production DBs and exits non-zero if the e-mail exists with another role |
| D-11 | `GET /` 200, `/health` has `version`; `.node-version`/`.nvmrc`; `.env.example` completed |
| D-02 | `COOKIE_MODE` / `COOKIE_DOMAIN` |
| D-01 | `package-lock.json` for both apps, generated from a clean state and checked with `npm ci` (Linux native packages present) |

## Fixed: frontend
| ID | Change |
|---|---|
| N-01, N-07 | Modal rewritten (focus only on open, trap, restore, scroll lock, `dismissible`); same hook for the mobile drawer |
| N-02 | Load failures show an error with Retry instead of empty states or zero KPIs |
| N-03, N-08 | Latest-request-wins guards, per-thunk loading/error; dashboards no longer share state with list pages |
| N-04, N-13 | ThresholdConfig: no form after a failed load; integer/range rules identical to the backend |
| N-05, N-06, N-12, N-14 | Device lookup single request, case-close errors inside the dialog, Stop always available, trends wording |
| N-15 to N-23 | Accessibility labels/roles, form validation parity, invite-code field, return-to-page after login, free-text merchant category, pagination clamp, live-alert cap, chart labels, Investigate column first, config clean-ups (font, tokens, build guard, sourcemaps off, pinned vitest) |
| F-04 | Logout failure message is honest about the server session |
| N-10 | ~185 new tests (285 total) incl. routing with the real initial auth state |

## Still open (known, not fixed in this round)
- **L-03** Scoring design: soft signals alone cannot reach MEDIUM; first-ever transaction is never flagged by amount alone. Tune on the Thresholds page or change the weights deliberately.
- **L-07** Device reputation is keyed by the client-sent device id and shared across users.
- **N-27** Analysts get no live alert (only ADMIN sockets receive `fraud_alert`); no analyst notification for new HIGH/CRITICAL alerts. Simulation only broadcasts an event (O-06).
- **D-02 (Safari/iPhone)** needs a real-device test; `COOKIE_MODE=same-site` plus a custom domain is the fix if it fails.
- **D-06, D-07, D-14** Phase 9 doc alternatives, trust-proxy hop count (`TRUST_PROXY`) and exact-origin CORS must be checked on the first real deployment.
- **Axios** 401 uses a hard redirect and 403 has no special handling.
- **Real OTP flow** does not exist; MEDIUM is approved without it.
- **Rate limits are per process.** Sockets are websocket-only (no polling fallback).
- **Documentation** (Phase 1–9 documents) was not edited: the inconsistencies listed in section 7 of the first error report remain in those documents.
- **Concurrency tests** (`itAtomic`) skip themselves on emulators; run against real MongoDB once.
- **Existing databases**: the new unique index on `FraudCase.fraudAlertId` needs duplicate cases removed first; `express.urlencoded` removal means form-encoded bodies are no longer accepted.
- The Phase 1 features never built: fraud-by-device analytics, trend predictions, customer event timeline, trust-score history.

# Second review round (three independent review passes after the first fix round)

Verified at the end: backend 231/231 tests, frontend lint clean + 297/297 tests + production build, both from a clean `npm ci`; a live browser run of the whole app found no defects beyond those listed below, all of which were fixed.

## Fixed in round 2
| Area | Change |
|---|---|
| Transactions | A failing fraud-alert insert no longer turns a saved payment into a 500; the insert is retried once (analysts can only open a case from an alert). A merchant category such as "crypto exchange" now matches a configured `CRYPTO_EXCHANGE`; the reason text shows the configured name |
| Cases | If closing a case fails halfway the case is reopened so the analyst can retry; the retry no longer double-writes the alert audit entry; DISMISSED also takes the released payment out of the device's flag / fraud counters; trust score and device updates run under the same user / device locks as a normal payment; the "assigned" notification can no longer fail the request |
| API hygiene | Validation errors no longer echo submitted values (the password); upload limits on fields / parts / field size; profile updates are rate limited (20 / hour / user); date filters accept only `YYYY-MM-DD` or ISO 8601, a zone-less date-time is India time, `startDate` after `endDate` is a 400; first duplicate cookie wins on sockets; `APP_TIME_ZONE` is trimmed; a malformed stored image URL cannot throw; seed script works through a symlinked path; `MONGODB_URI` with a `<placeholder>` and an invite code of only spaces are rejected; `@jest/globals` is a declared devDependency |
| Frontend | After a rejected assign / status / note / open-case action the page reloads the case (buttons and "assigned to me" match the server; a late reply for a case you already left is ignored); the dashboard alert card no longer claims MEDIUM alerts wait for an analyst; passwords are limited to 72 bytes like the server; threshold fields have the server's maxima; merchant categories are normalised exactly like the server; form errors from the server are cleared on the next invalid submit; risk badges, grey helper text and the case "dismissed" badge meet WCAG AA contrast; the mobile drawer closes when the window grows past the `lg` breakpoint; each page sets `document.title`; row buttons have row-specific accessible names; long names no longer overflow the dashboard heading on phones; the profile picture row no longer overflows at 390 px; `VITE_API_URL` must be exactly a bare lower-case origin; stale notes in `docs/FRONTEND_BUILD_NOTES.md` refreshed |

## Still open on purpose (decided, or needs a product decision)
- **Sessions**: logout / deactivation clear the cookie and close sockets, but the JWT itself stays valid until it expires (6 h). Revoking it needs a server-side session store.
- **Double failure while closing a case** (the close and the undo both fail) leaves the case closed with the payment still held; the log shows `Could not reopen case…`. An analyst would have to fix the transaction by hand.
- The "7-day average" on the trends chart uses a shorter window for the first six days. Customers receive the detailed fraud reasons for their own payment. The behaviour-profile rebuild reads the user's history on every payment. Any analyst may take over an assigned case (only the assignee may change its status).
- List pages draw their empty state for one frame before the first fetch starts. A failed reload after a status change is silent. Nested dialogs are not supported (none exist).
- The five `itAtomic` concurrency tests report as passed but do nothing on emulators such as FerretDB; run them on real MongoDB.
- `amountThreshold: 0` is accepted (flags every payment); a test pins it.
