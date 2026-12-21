/**
 * @file services/transactionService.js
 * @description A-09: the submit-transaction orchestration, moved out of routes/CustomerAPI.js.
 *   The route only validates the request, calls processTransaction and shapes the HTTP response.
 *   Nothing here touches Express: any caller (the route, a test, a later simulation generator)
 *   passes { user, payload, context }.
 *
 *   Steps (all inside the per-user lock, L-08 / N-28):
 *     0. C-01 idempotency replay   — same user + Idempotency-Key → the ORIGINAL result, nothing written
 *     1. load live thresholds, behaviour profile, device reputation, live velocity counts
 *     2. scoreTransaction → status (Phase 10: ML model when enabled and answering, otherwise the
 *        rule engine checkFraud — services/scoringService.js)
 *     3. insert the transaction with its TXN public id in one write (AUD-05)
 *     TEJAS D4: a payment method the customer froze is refused first (nothing stored, paymentControlService.js)
 *     TEJAS Pay-1: a FinGuard Pay payment (args.pay) is then checked for its UPI PIN, the daily limits and the balance
 *       (nothing stored when refused, payService.preparePayLocked); once stored, its money is set aside or taken
 *       (payService.settlePayLocked)
 *     4. MEDIUM+ → FraudAlert (C-02 idempotent retry), audit, customer notification, socket event
 *        TEJAS D3: a MEDIUM payment is stored as PENDING_STEP_UP with a security check; its code is sent after the
 *        alert (services/stepUpService.js ends the check: APPROVED, BLOCKED or CANCELLED)
 *     5. behaviour profile (APPROVED + LOW only), device reputation, trust score — best effort
 *     6. TRANSACTION_SUBMITTED audit entry
 *   Everything after step 3 is best-effort: the payment is saved, so a failing helper must never
 *   turn the request into a 500 (the customer would retry and pay twice, BE-5).
 */
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { scoreTransaction } from './scoringService.js';
import { createWithSequentialId } from '../utils/generateSequentialId.js';
import calcBehaviorProfile from '../utils/calcBehaviorProfile.js';
import updateDeviceReputation from '../utils/updateDeviceReputation.js';
import updateTrustScore from '../utils/updateTrustScore.js';
import createNotification from '../utils/createNotification.js';
import createAuditLog from '../utils/createAuditLog.js';
import { withUserLock } from '../utils/userLock.js';
import { formatRupees } from '../utils/normalize.js';
import { getIO } from '../utils/socketManager.js';
import { ALERT_RISK_LEVELS } from '../utils/enums.js';
import { isDeviceCapReached } from '../utils/deviceCap.js';
import { buildPayee } from '../utils/payee.js';
import { computePayeeSignals, customerPayeeView, plainPayee } from './payeeService.js';
import { newChallenge, initialStepUp, deliverCode, publicStepUp } from './stepUpService.js';
import { assertMethodNotFrozenLocked } from './paymentControlService.js';
import { preparePayLocked, initialSettlement, settlePayLocked, publicPay } from './payService.js';
import TransactionModel from '../models/TransactionModel.js';
import FraudAlertModel from '../models/FraudAlertModel.js';
import BehaviorProfileModel from '../models/BehaviorProfileModel.js';
import DeviceReputationModel from '../models/DeviceReputationModel.js';
import SystemConfigModel from '../models/SystemConfigModel.js';

/**
 * Post-commit helpers must never turn an already-saved transaction into an HTTP
 * 500 (the customer would retry and pay twice): log and carry on (BE-5).
 */
const bestEffort = async (label, fn) => {
  try {
    return await fn();
  } catch (err) {
    console.error(`[transactionService] ${label} failed after the transaction was saved:`, err.message);
    return null;
  }
};

/** Keep only the known location fields (the validator already guarantees they are strings). */
const pickLocation = (location) => {
  const picked = {};
  if (location?.city !== undefined) picked.city = location.city;
  if (location?.country !== undefined) picked.country = location.country;
  return picked;
};

/**
 * C-02: create the alert for a transaction exactly once. If an earlier attempt actually wrote
 * the alert but reported an error (timeout / dropped reply), the unique index on
 * FraudAlert.transactionId rejects the retry: return the alert that already exists
 * instead of failing (or creating a second one).
 */
const createAlertOnce = async (alertDoc) => {
  try {
    return await FraudAlertModel.create(alertDoc);
  } catch (err) {
    if (err?.code === 11000) {
      const existing = await FraudAlertModel.findOne({ transactionId: alertDoc.transactionId });
      if (existing) return existing;
    }
    throw err;
  }
};

/** One alert type per alert: the rule that fired, COMPOSITE when several different rules did. */
const alertTypeFromSignals = (signals) => (signals.length === 1 ? signals[0] : 'COMPOSITE');

/** Phase 10: the engine fields mirrored onto a FraudAlert (nothing for transactions without `scoring`). */
const alertScoringFields = (scoring) => (scoring?.engine
  ? { scoringEngine: scoring.engine, ...(scoring.modelVersion ? { modelVersion: scoring.modelVersion } : {}) }
  : {});

// recommendedAction → transaction status.
//   TEJAS D3: OTP (MEDIUM) waits for the customer's security code (PENDING_STEP_UP) instead of being approved
//   unchecked. Even when verified it is NOT learned as normal behaviour (L-01).
export const ACTION_TO_STATUS = Object.freeze({ APPROVE: 'APPROVED', OTP: 'PENDING_STEP_UP', HOLD: 'HELD', BLOCK: 'BLOCKED' });

/** Plain {rule,label,points,max} objects (no Mongoose subdocuments) for API output. */
const plainBreakdown = (breakdown) =>
  (breakdown ?? []).map(({ rule, label, points, max }) => ({ rule, label, points, max }));

/**
 * Phase 10: plain copy of Transaction.scoring for API output (null on transactions scored before Phase 10).
 * Only the known fields are copied, so a Mongoose subdocument never leaks its internals.
 */
export const plainScoring = (scoring) => {
  if (!scoring?.engine) return null;
  const out = { engine: scoring.engine, ruleScore: scoring.ruleScore };
  if (scoring.mlScore !== undefined) out.mlScore = scoring.mlScore;
  if (scoring.ruleFloor) out.ruleFloor = true;
  if (scoring.watchlistHold) out.watchlistHold = true; // TEJAS step 2
  if (scoring.mlLatencyMs !== undefined) out.mlLatencyMs = scoring.mlLatencyMs;
  if (scoring.modelVersion !== undefined) out.modelVersion = scoring.modelVersion;
  if (scoring.fraudProbability !== undefined) out.fraudProbability = scoring.fraudProbability;
  if (scoring.fallbackReason !== undefined) out.fallbackReason = scoring.fallbackReason;
  if (scoring.shapBaseValue !== undefined) out.shapBaseValue = scoring.shapBaseValue;
  if (scoring.shapValues?.length) {
    out.shapValues = scoring.shapValues.map(({ feature, label, value, shap }) => ({ feature, label, value, shap }));
  }
  return out;
};

/**
 * The `data` object of POST /customer-api/transactions, built from the STORED transaction (so a
 * first submission and an idempotent replay produce the same shape).
 * @param {object} txn    the saved Transaction (document or lean object)
 * @param {object|null} alert  its FraudAlert, if any
 */
export const buildTransactionResponse = (txn, alert) => ({
  id: txn._id,
  publicId: txn.publicId,
  amount: txn.amount,
  merchantName: txn.merchantName,
  merchantCategory: txn.merchantCategory,
  paymentMethod: txn.paymentMethod,
  fraudScore: txn.fraudScore,
  riskLevel: txn.riskLevel,
  reasons: [...(txn.reasons ?? [])],
  recommendedAction: txn.recommendedAction,
  estimatedLoss: txn.estimatedLoss,
  status: txn.status,
  fraudAlert: alert ? { id: alert._id } : null,
  timestamp: txn.timestamp,
  scoreBreakdown: plainBreakdown(txn.scoreBreakdown), // B-01
  scoring: plainScoring(txn.scoring),                 // Phase 10
  payee: plainPayee(txn.payee),                       // TEJAS D1 (null before D1)
  payeeSignals: customerPayeeView(txn.payeeSignals),  // TEJAS D1: the customer's own view only
  stepUp: publicStepUp(txn.stepUp),                   // TEJAS D3 (null when no security check was needed)
  ...(txn.pay?.kind ? { pay: publicPay(txn.pay) } : {}), // TEJAS Pay-1: only on FinGuard Pay payments
});

/**
 * TEJAS step 2b: a stored transaction as the CUSTOMER may see it (GET /customer-api/transactions/:id). Everything
 * the history detail shows, minus what belongs to the fraud team: the challenger model's opinion
 * (scoring.challenger) and the payee signals about OTHER customers (how many people paid the payee, how much it
 * received, its age) — the customer keeps only their own view (customerPayeeView), as on submit.
 * @param {object} txn  Transaction document or lean object
 */
export const customerTransactionView = (txn) => {
  const out = typeof txn?.toObject === 'function' ? txn.toObject() : { ...txn };
  if (out.scoring?.challenger) {
    const { challenger: _hidden, ...scoring } = out.scoring;
    out.scoring = scoring;
  }
  if (out.payeeSignals !== undefined) out.payeeSignals = customerPayeeView(out.payeeSignals);
  if (out.stepUp !== undefined) out.stepUp = publicStepUp(out.stepUp); // TEJAS D3
  if (out.pay !== undefined) out.pay = publicPay(out.pay);             // TEJAS Pay-1: no internal ids
  delete out.stepUpSecret;
  delete out.idempotencyKey;
  return out;
};

/** Payment fields embedded in a customer's fraud alert (the alerts page shows no more). */
export const CUSTOMER_ALERT_TXN_FIELDS = 'publicId amount merchantName merchantCategory paymentMethod timestamp status riskLevel fraudScore';

/** C-01: the transaction this user already stored under `idempotencyKey`, with its alert. */
const RULE_ALERT_TYPES = {
  velocity: 'VELOCITY_BREACH', amount: 'AMOUNT_ANOMALY', location: 'LOCATION_DEVIATION',
  device: 'NEW_DEVICE', time: 'UNUSUAL_HOUR', merchant: 'HIGH_RISK_MERCHANT', payee: 'PAYEE_RISK',
};

const findReplay = async (userId, idempotencyKey) => {
  const transaction = await TransactionModel.findOne({ userId, idempotencyKey });
  if (!transaction) return null;
  let alert = await FraudAlertModel.findOne({ transactionId: transaction._id });
  // R-05: the original attempt saved the payment but its alert insert failed (best effort, BE-5). The customer's retry
  // is the second chance: without an alert a HIGH / CRITICAL payment could never be reviewed. Same idempotent insert.
  if (!alert && ALERT_RISK_LEVELS.includes(transaction.riskLevel)) {
    // Phase 10: an ML-scored payment is classified by the features behind its reasons, like the first attempt.
    const fired = transaction.scoring?.engine === 'ML'
      ? [...(transaction.scoring.signals ?? [])]
      : (transaction.scoreBreakdown ?? []).filter((r) => r.points > 0).map((r) => RULE_ALERT_TYPES[r.rule]);
    alert = await bestEffort('fraud alert creation (replay)', () => createAlertOnce({
      transactionId: transaction._id,
      userId,
      alertType: alertTypeFromSignals(fired),
      riskLevel: transaction.riskLevel,
      fraudScore: transaction.fraudScore,
      reasons: [...(transaction.reasons ?? [])],
      status: 'OPEN',
      ...alertScoringFields(transaction.scoring),
    }));
  }
  return {
    transaction,
    alert,
    replayed: true,
    fraud: {
      fraudScore: transaction.fraudScore,
      riskLevel: transaction.riskLevel,
      reasons: [...transaction.reasons],
      recommendedAction: transaction.recommendedAction,
      estimatedLoss: transaction.estimatedLoss,
      breakdown: plainBreakdown(transaction.scoreBreakdown),
      rawScore: transaction.scoreBreakdown.reduce((sum, r) => sum + r.points, 0),
      scoring: plainScoring(transaction.scoring),
    },
  };
};

/**
 * Score, store and follow up one payment for `user`.
 *
 * @param {object} args
 * @param {{ _id: any }} args.user   the paying customer (req.user)
 * @param {object} args.payload      { amount, merchantName, merchantCategory?, paymentMethod, deviceId,
 *                                     location, payeeVpa?, idempotencyKey? } — already validated / sanitised
 * @param {{ ip?: string, simulated?: boolean }} [args.context]  request context (client ip for the audit trail;
 *                                   `simulated` is set ONLY by the admin simulation generator, never from a request, A-08)
 * @param {{ payee: object, note?: string, pin: string, riskWarning?: object }} [args.pay]  TEJAS Pay-1: set only by the FinGuard Pay route
 *                                   (payee = payService.lookupPayee result; the payload then carries paymentMethod UPI
 *                                   and the payee's UPI ID). The PIN, limits and balance are checked inside the lock.
 * @returns {Promise<{ transaction: object, alert: object|null, fraud: object, replayed: boolean }>}
 *   `replayed` is true when `payload.idempotencyKey` matched an earlier transaction of this user: that
 *   transaction is returned and NOTHING is written. The payload of a replay is ignored (the original
 *   result wins even when amount / merchant differ).
 */
export const processTransaction = async ({ user, payload, context = {}, pay = null }) => {
  const { amount, merchantName, merchantCategory, paymentMethod, deviceId, idempotencyKey } = payload;
  const location = pickLocation(payload.location);
  const payee = buildPayee({ payeeVpa: payload.payeeVpa, merchantName }); // TEJAS D1
  const userId = user._id;
  const ip = context.ip;
  const simulated = context.simulated === true; // A-08

  // L-08 / N-28: one submission at a time PER USER. Velocity, trust score, device
  // reputation and the behaviour profile are all read-then-write; overlapping
  // requests of one user used to read the same snapshot (12 parallel payments → no
  // velocity flag) and could write derived scores out of order.
  return withUserLock(userId, async () => {
    // 0. C-01: a retry with a key we already stored returns the original result.
    //    Inside the lock, so two simultaneous requests with one key create ONE transaction.
    if (idempotencyKey) {
      const replay = await findReplay(userId, idempotencyKey);
      if (replay) return replay;
    }

    // 0b. TEJAS D4: a payment method the customer froze is refused before scoring; nothing is stored
    //     (PaymentMethodFrozenError, audited as PAYMENT_REFUSED_FROZEN). Inside the lock, so it sees every freeze
    //     that finished before this payment started.
    await assertMethodNotFrozenLocked({ userId, paymentMethod, amount, merchantName, ip });

    // 0c. TEJAS Pay-1: a FinGuard Pay payment needs the right UPI PIN, room in today's limits and enough balance.
    //     Refused → PayError, nothing stored. Inside the lock, so two payments can never spend the same rupee.
    const payFields = pay
      ? await preparePayLocked({ user, payee: pay.payee, note: pay.note, pin: pay.pin, amount, ip, riskWarning: pay.riskWarning })
      : null;

    // 1. Load live thresholds — never hardcode (D-P4-08)
    //    AUD-18: .lean() — a hydrated Mongoose document must not reach the threshold merge.
    const thresholds = await SystemConfigModel.findOne({ singleton: 'system' }).lean();

    // 2. Fetch behavioral context for fraud evaluation.
    //    AUD-03: velocity is counted LIVE at check time. The stored
    //    transactionVelocity is a snapshot from the customer's previous
    //    transaction, so five purchases yesterday still read "5 in the last
    //    hour" today. All outcomes count (a burst of blocked attempts is
    //    velocity too). The current transaction is not saved yet, so the counts
    //    are prior transactions only — consistent with the >= rule (C-P5-01).
    const now = Date.now();
    const [behaviorProfile, deviceReputation, txnsLastHour, txnsLastDay] = await Promise.all([
      BehaviorProfileModel.findOne({ userId }).lean(),
      DeviceReputationModel.findOne({ deviceId }).lean(),
      TransactionModel.countDocuments({ userId, timestamp: { $gte: new Date(now - 60 * 60 * 1000) } }),
      TransactionModel.countDocuments({ userId, timestamp: { $gte: new Date(now - 24 * 60 * 60 * 1000) } }),
    ]);
    // C-08: an unknown device id of a user who already used the maximum number of devices is scored as usual
    // (it is "unrecognised" to the behaviour profile) but never gets a DeviceReputation document.
    const deviceCapped = await bestEffort('device cap check', () => isDeviceCapReached(userId, deviceId, Boolean(deviceReputation)));
    // TEJAS D1: payee signals are stored with the payment, shown to analysts and (step 2) scored by the payee rule and
    // the watchlist hold. Best effort: a failing lookup leaves them out (the payee rule then adds 0 points) instead of
    // failing the payment.
    const payeeSignals = await computePayeeSignals({ userId, payeeKey: payee.key, now }).catch((err) => {
      console.error('[transactionService] payee signals lookup failed; the payment is scored without them:', err.message);
      return null;
    });
    const profileForCheck = {
      ...(behaviorProfile ?? {}),
      transactionVelocity: { perHour: txnsLastHour, perDay: txnsLastDay },
    };

    // 3. Build transaction input for the pure fraud service function
    const transactionInput = {
      amount,
      merchantName,
      merchantCategory: merchantCategory ?? 'GENERAL',
      paymentMethod,
      location,
      deviceId,
      userId,
      payee,                        // TEJAS step 2: the payee rule needs to know whether it is a UPI ID
      timestamp: new Date(),
    };

    // 4. Run fraud detection — no DB side-effects (D-P4-05). Phase 10: the ML model scores the payment
    //    when it is enabled and answers within ML_TIMEOUT_MS; otherwise the pure rule engine does.
    // E-06: one id per scoring request. It is sent to the ML service (X-Request-Id, in its log line), logged
    // by scoringService when the rules had to take over, and kept in the TRANSACTION_SUBMITTED audit entry.
    const scoringRequestId = randomUUID();
    const fraud = await scoreTransaction({
      transaction: transactionInput,
      behaviorProfile: profileForCheck,
      deviceReputation,
      thresholds,
      payeeSignals,                 // TEJAS step 2
      requestId: scoringRequestId,
    });
    const { fraudScore, riskLevel, reasons, recommendedAction, estimatedLoss, signals, breakdown, scoring } = fraud;

    // 5. Map recommendedAction → transaction status
    const status = ACTION_TO_STATUS[recommendedAction] ?? 'HELD';

    // TEJAS D3: a payment that needs a security check gets its code now (the hash includes the payment id, so the
    // id is chosen here). The plain code is only delivered (step 8b), never stored.
    const _id = new mongoose.Types.ObjectId();
    const challenge = status === 'PENDING_STEP_UP' ? newChallenge(_id) : null;

    // 6. Persist transaction together with its TXN-YYYY-NNNNN public ID in a
    //    single insert (AUD-05 — replaces create-then-save, D-P4-07 revised)
    let transaction;
    try {
      transaction = await createWithSequentialId(TransactionModel, 'publicId', 'TXN', {
        _id,
        userId,
        amount,
        merchantName,
        merchantCategory: merchantCategory ?? 'GENERAL',
        paymentMethod,
        location,
        payee,                      // TEJAS D1
        ...(payeeSignals ? { payeeSignals } : {}),
        deviceId,
        ipAddress: ip,
        fraudScore,
        riskLevel,
        reasons,
        scoreBreakdown: breakdown,
        scoring,                    // Phase 10
        recommendedAction,
        estimatedLoss,
        status,
        ...(challenge ? { stepUp: initialStepUp(challenge), stepUpSecret: challenge.secret } : {}),
        ...(payFields ? { pay: { ...payFields, settlement: initialSettlement(status), ...(status === 'BLOCKED' ? { settledAt: new Date() } : {}) } } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
        ...(simulated ? { isSimulated: true } : {}), // A-08
      });
    } catch (err) {
      // Backstop for several server instances (the lock is per process): the unique
      // (userId, idempotencyKey) index rejected the loser of the race → replay the winner.
      if (idempotencyKey && err?.code === 11000) {
        const replay = await findReplay(userId, idempotencyKey);
        if (replay) return replay;
      }
      throw err;
    }

    // 7. Public ID was assigned atomically at insert time (AUD-05)
    const { publicId } = transaction;

    // 7b. TEJAS Pay-1: an approved FinGuard Pay payment is paid now (money taken, payee credited). Best effort: the
    //     payment is saved with its money set aside, and the next settle (any account or activity read) finishes it.
    if (payFields) {
      await bestEffort('FinGuard Pay settlement', () => settlePayLocked({ userId }));
      transaction = (await bestEffort('re-read after settlement', () => TransactionModel.findById(transaction._id))) ?? transaction;
    }

    // 8. MEDIUM+ risk: create FraudAlert and Customer notification.
    //    Everything here runs after the transaction was saved, so all of it
    //    (alert, audit entry, notification, socket event) is best-effort (BE-5).
    let fraudAlert = null;
    if (ALERT_RISK_LEVELS.includes(riskLevel)) {
      // L-15: the type comes from the rules that fired, not from parsing reason text.
      const alertType = alertTypeFromSignals(signals);

      // The transaction is already saved: a failing alert insert must not turn
      // the request into a 500 (the customer would retry and pay twice).
      // Analysts can only open a case from an alert, so one retry is made before giving up
      // (a HIGH / CRITICAL payment without an alert could not be reviewed or released).
      const alertDoc = {
        transactionId: transaction._id,
        userId,
        alertType,
        riskLevel,
        fraudScore,
        reasons,
        status: 'OPEN',
        ...alertScoringFields(scoring),
      };
      fraudAlert = await bestEffort('fraud alert creation', () => createAlertOnce(alertDoc))
        ?? await bestEffort('fraud alert creation (retry)', () => createAlertOnce(alertDoc)); // C-02: idempotent

      if (fraudAlert) {
        await createAuditLog( // BS-19: alert creation is part of the audit trail
          userId,
          'CUSTOMER',
          'FRAUD_ALERT_CREATED',
          'FraudAlert',
          fraudAlert._id.toString(),
          { transactionId: publicId, alertType, riskLevel, fraudScore },
          ip
        );

        await bestEffort('customer notification', () => createNotification({
          recipientId: userId,
          recipientRole: 'CUSTOMER',
          type: 'FRAUD_ALERT',
          title: challenge ? 'Security check needed' : `${riskLevel} Risk Transaction Detected`,
          message: challenge
            ? `Your payment of ₹${formatRupees(amount)} at ${merchantName} needs a security check before it is made. ` +
              `Enter the code we sent you. Fraud score: ${fraudScore}/100.`
            : `Your transaction of ₹${formatRupees(amount)} at ${merchantName} was flagged. Fraud score: ${fraudScore}/100.`,
          relatedEntityId: fraudAlert._id,
          relatedEntityType: 'FRAUD_ALERT',
        }));
      }

      // Push live event to admin WebSocket room (non-fatal — C-P4-03)
      try {
        getIO().emit('fraud_alert', {
          transactionId: transaction._id,
          publicId,
          userId,
          amount,
          merchantName,
          riskLevel,
          fraudScore,
          timestamp: transaction.timestamp,
        });
      } catch (_) { /* socket not yet initialized — non-fatal */ }
    }

    // 8b. TEJAS D3: send the security code (after the alert, so it is the newest notification). Best effort: the
    //     payment is saved; without the code the customer asks for a new one. The demo generator settles its own
    //     checks (services/simulationService.js), so no code is sent to a synthetic customer.
    if (challenge && !simulated) {
      await bestEffort('security code delivery', () => deliverCode({ transaction, code: challenge.code }));
    }

    // 9. Update behavioral profile — only APPROVED + LOW-risk transactions teach
    //    the trusted baseline (C-P4-01 revised by AUD-37 and L-01):
    //      • HELD / BLOCKED are suspected fraud;
    //      • MEDIUM is suspicious by definition, even after a passed security
    //        check (TEJAS D3) — learning from it let an attacker's new device
    //        and city become "usual" after one attempt.
    //    (A transaction an analyst later DISMISSES joins the baseline then — B-03.)
    //    updateDeviceReputation and updateTrustScore run for all outcomes (AUD-09).
    //    The device lock keeps two customers who share a device from writing a
    //    stale reputation over a fresher one (N-28).
    const shouldUpdateBehaviorProfile = status === 'APPROVED' && riskLevel === 'LOW';
    await Promise.all([
      shouldUpdateBehaviorProfile
        ? bestEffort('behaviour profile update', () => calcBehaviorProfile(userId))
        : Promise.resolve(),
      deviceCapped
        ? Promise.resolve() // C-08
        : bestEffort('device reputation update', () =>
          withUserLock(`device:${deviceId}`, () => updateDeviceReputation(deviceId, userId, transaction))),
      bestEffort('trust score update', () => updateTrustScore(userId)),
    ]);

    // 10. Audit log
    await createAuditLog(
      userId,
      'CUSTOMER',
      'TRANSACTION_SUBMITTED',
      'Transaction',
      publicId,
      { amount, merchantName, paymentMethod, riskLevel, fraudScore, status, scoringEngine: scoring.engine, scoringRequestId },
      ip
    );

    return { transaction, alert: fraudAlert, fraud, replayed: false };
  });
};
