/**
 * @file services/stepUpService.js
 * @description TEJAS D3: the security check ("step-up") of a MEDIUM payment.
 *
 *   Before D3, MEDIUM meant "OTP" but no check existed: the payment was simply approved. Now it waits as
 *   PENDING_STEP_UP until the customer enters a one-time code:
 *     • right code                     → APPROVED   (outcome VERIFIED; the MEDIUM alert counts as "yes, that was me")
 *     • STEP_UP_POLICY.maxAttempts wrong codes → BLOCKED (outcome FAILED). Someone guessing codes is a strong fraud
 *                                        sign, so the payment is raised to HIGH: it enters the analyst queue with
 *                                        its alert, like any held payment (escalated, scoreBefore kept).
 *     • no answer before expiresAt     → CANCELLED  (outcome EXPIRED) — the payment was never made, no penalty
 *     • the customer cancels           → CANCELLED  (outcome CANCELLED)
 *
 *   The code: 6 random digits, valid STEP_UP_POLICY.ttlMs. Only a keyed hash is stored (HMAC-SHA256 with a key
 *   derived from JWT_SECRET, plus a per-code salt), in Transaction.stepUpSecret (select: false), removed when the
 *   check ends. Wrong codes count across resends, so a new code never gives more guesses.
 *
 *   Delivery: FinGuardAI has no SMS provider, so the code arrives as an in-app notification of type STEP_UP_CODE,
 *   labelled as a simulated SMS (deliverCode). A real SMS / push provider would replace only that function. This is
 *   a demonstration of the flow, not a second factor: the notification is visible in the same session. The passkey
 *   (TEJAS step 3c) is the real second factor.
 *
 *   Every change runs inside the customer's lock (utils/userLock.js) and is conditional on status PENDING_STEP_UP,
 *   so a verify, a cancel and the expiry sweep can never both win. After a check ends, the trust score and the
 *   device reputation are recalculated (pending payments are not counted, utils/statusCounts.js).
 *
 *   Errors for the routes are StepUpError { status, message, data }.
 */
import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import TransactionModel from '../models/TransactionModel.js';
import FraudAlertModel from '../models/FraudAlertModel.js';
import NotificationModel from '../models/NotificationModel.js';
import SystemConfigModel from '../models/SystemConfigModel.js';
import createNotification from '../utils/createNotification.js';
import createAuditLog from '../utils/createAuditLog.js';
import updateTrustScore from '../utils/updateTrustScore.js';
import updateDeviceReputation from '../utils/updateDeviceReputation.js';
import { withUserLock } from '../utils/userLock.js';
import { settlePayLocked } from './payService.js';
import { formatRupees } from '../utils/normalize.js';
import { getIO } from '../utils/socketManager.js';
import { resolveThresholds, decisionForScore } from './fraudDetectionService.js';
import DeviceReputationModel from '../models/DeviceReputationModel.js';

/** Fixed in one place (like PAYEE_RULE): not admin settings. */
export const STEP_UP_POLICY = Object.freeze({
  codeDigits: 6,
  ttlMs: 5 * 60_000,   // each code is valid 5 minutes
  maxAttempts: 3,      // wrong codes in total, across resends
  maxResends: 1,       // one new code
});

export const PENDING = 'PENDING_STEP_UP';

/** The reason added first when a check fails (also what analysts see first). */
export const FAILED_REASON = `The security code was entered wrongly ${STEP_UP_POLICY.maxAttempts} times`;

/** Outcome → final payment status. */
const OUTCOME_STATUS = Object.freeze({
  VERIFIED: 'APPROVED', FAILED: 'BLOCKED', EXPIRED: 'CANCELLED', CANCELLED: 'CANCELLED',
});

export class StepUpError extends Error {
  /** @param {number} status @param {string} message @param {object} [data] */
  constructor(status, message, data) {
    super(message);
    this.name = 'StepUpError';
    this.status = status;
    this.data = data;
  }
}

// ── the code ─────────────────────────────────────────────────────────────────────────────────────────
/** A uniformly random code with leading zeros, e.g. "048213". */
export const generateCode = () => String(randomInt(0, 10 ** STEP_UP_POLICY.codeDigits)).padStart(STEP_UP_POLICY.codeDigits, '0');

/** The HMAC key: derived from JWT_SECRET (always set, validateEnv), separate from the token signing use. */
const hashKey = () => createHmac('sha256', String(process.env.JWT_SECRET ?? '')).update('finguardai-step-up-code-v1').digest();

/** Keyed hash of one code. The transaction id is part of it, so a hash cannot be reused on another payment. */
export const hashCode = ({ transactionId, salt, code }) =>
  createHmac('sha256', hashKey()).update(`${transactionId}:${salt}:${code}`).digest('hex');

/** Constant-time comparison of a typed code with the stored hash. */
export const codeMatches = ({ transactionId, secret, code }) => {
  if (!secret?.codeHash || !secret?.salt || typeof code !== 'string') return false;
  const expected = Buffer.from(secret.codeHash, 'hex');
  const actual = Buffer.from(hashCode({ transactionId, salt: secret.salt, code }), 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
};

/**
 * A new code for `transactionId`: the plain code (to deliver, never stored) and the fields to store.
 * @param {any} transactionId
 * @param {number} [now]
 */
export const newChallenge = (transactionId, now = Date.now()) => {
  const code = generateCode();
  const salt = randomBytes(16).toString('hex');
  return {
    code,
    secret: { codeHash: hashCode({ transactionId: String(transactionId), salt, code }), salt },
    issuedAt: new Date(now),
    expiresAt: new Date(now + STEP_UP_POLICY.ttlMs),
  };
};

/** The stepUp sub-document of a payment that is created waiting for its code (the secret is stored next to it). */
export const initialStepUp = (challenge) => ({
  method: 'IN_APP_CODE', issuedAt: challenge.issuedAt, expiresAt: challenge.expiresAt, attempts: 0, resends: 0,
});

/** True when a pending check has run out of time. */
export const isExpired = (stepUp, now = Date.now()) => Boolean(stepUp?.expiresAt) && new Date(stepUp.expiresAt).getTime() <= now;

/**
 * What the customer and the fraud team may see of a check (never the hash). null when the payment had none.
 * @param {object|null|undefined} stepUp
 */
export const publicStepUp = (stepUp) => {
  if (!stepUp?.method) return null;
  const attempts = stepUp.attempts ?? 0;
  const resends = stepUp.resends ?? 0;
  return {
    method: stepUp.method,
    issuedAt: stepUp.issuedAt,
    expiresAt: stepUp.expiresAt,
    attemptsLeft: Math.max(0, STEP_UP_POLICY.maxAttempts - attempts),
    resendsLeft: Math.max(0, STEP_UP_POLICY.maxResends - resends),
    ...(stepUp.outcome ? { outcome: stepUp.outcome, resolvedAt: stepUp.resolvedAt ?? null } : {}),
    ...(stepUp.escalated ? { escalated: true, scoreBefore: stepUp.scoreBefore } : {}),
  };
};

/** The text of the simulated SMS. Never mentions the fraud score (an SMS would not). */
export const codeMessage = ({ code, amount, merchantName }) =>
  `Simulated SMS: ${code} is your FinGuardAI security code for ₹${formatRupees(amount)} to ${merchantName}. ` +
  `It is valid for ${STEP_UP_POLICY.ttlMs / 60_000} minutes. Never share it with anyone, not even bank staff.`;

/**
 * Send a code to the customer. Today: an in-app notification (simulated SMS). Throws on failure; the caller
 * decides whether that is fatal (submit: best effort, the customer can ask for a new code).
 */
export const deliverCode = ({ transaction, code }) => createNotification({
  recipientId: transaction.userId,
  recipientRole: 'CUSTOMER',
  type: 'STEP_UP_CODE',
  title: 'Your security code',
  message: codeMessage({ code, amount: transaction.amount, merchantName: transaction.merchantName }),
  relatedEntityId: transaction._id,
  relatedEntityType: 'TRANSACTION',
});

// ── ending a check ───────────────────────────────────────────────────────────────────────────────────
const bestEffort = async (label, fn) => {
  try {
    return await fn();
  } catch (err) {
    console.error(`[stepUp] ${label} failed (the check itself is saved):`, err.message);
    return null;
  }
};

/**
 * The fields that raise a failed check to HIGH (or leave the score when it is already HIGH or above).
 * Pure, for tests. @returns {object} $set fields
 */
export const escalationFields = ({ transaction, thresholds }) => {
  const bands = resolveThresholds(thresholds).scoreThresholds;
  const fraudScore = Math.max(transaction.fraudScore, bands.highMin);
  const { riskLevel, estimatedLoss } = decisionForScore(fraudScore, transaction.amount, bands);
  const reasons = [FAILED_REASON, ...(transaction.reasons ?? []).filter((r) => r !== FAILED_REASON)];
  return {
    fraudScore,
    riskLevel,
    estimatedLoss,
    reasons,
    'stepUp.escalated': true,
    'stepUp.scoreBefore': transaction.fraudScore,
  };
};

/**
 * End the check of one PENDING payment. MUST be called inside withUserLock(userId). Conditional on the status,
 * so it returns null when the payment is no longer pending (another request ended it first).
 * @param {{ transaction: object, outcome: 'VERIFIED'|'FAILED'|'EXPIRED'|'CANCELLED', attempts?: number,
 *           ip?: string, now?: number, by?: 'customer'|'system'|'simulation'|'freeze' }} args
 * @returns {Promise<object|null>} the updated payment
 */
const settleLocked = async ({ transaction, outcome, attempts, ip, now = Date.now(), by = 'customer' }) => {
  const status = OUTCOME_STATUS[outcome];
  const $set = { status, 'stepUp.outcome': outcome, 'stepUp.resolvedAt': new Date(now) };
  if (attempts !== undefined) $set['stepUp.attempts'] = attempts;
  if (outcome === 'FAILED') {
    const thresholds = await SystemConfigModel.findOne({ singleton: 'system' }).lean();
    Object.assign($set, escalationFields({ transaction, thresholds }));
  }
  const updated = await TransactionModel.findOneAndUpdate(
    { _id: transaction._id, status: PENDING },
    { $set, $unset: { stepUpSecret: 1 } },
    { returnDocument: 'after', runValidators: true },
  );
  if (!updated) return null;

  const { userId, publicId } = updated;
  const amountText = `₹${formatRupees(updated.amount)} to ${updated.merchantName}`;

  // The MEDIUM alert: a right code (or the customer's own cancel) is "yes, I know this payment"; a failed check
  // raises the alert with the payment, so analysts can open a case from it. A timed-out check leaves it open.
  if (outcome === 'VERIFIED' || outcome === 'CANCELLED') {
    await bestEffort('alert acknowledgement', () => FraudAlertModel.updateOne(
      { transactionId: updated._id, riskLevel: 'MEDIUM', status: 'OPEN' }, { $set: { status: 'ACKNOWLEDGED' } }));
  } else if (outcome === 'FAILED') {
    await bestEffort('alert escalation', () => FraudAlertModel.updateOne(
      { transactionId: updated._id },
      { $set: { riskLevel: updated.riskLevel, fraudScore: updated.fraudScore, reasons: [...updated.reasons], status: 'OPEN' } }));
  }

  // The action literals stay inline: a test checks every createAuditLog action against AUDIT_ACTIONS.
  await createAuditLog(userId, 'CUSTOMER', {
    VERIFIED: 'STEP_UP_VERIFIED', FAILED: 'STEP_UP_FAILED', EXPIRED: 'STEP_UP_EXPIRED', CANCELLED: 'STEP_UP_CANCELLED',
  }[outcome], 'Transaction', publicId, {
    status, by,
    attempts: updated.stepUp?.attempts ?? 0,
    ...(outcome === 'FAILED' ? { riskLevel: updated.riskLevel, fraudScore: updated.fraudScore, scoreBefore: updated.stepUp?.scoreBefore } : {}),
  }, ip);

  if (outcome === 'FAILED') {
    await bestEffort('customer notification', () => createNotification({
      recipientId: userId, recipientRole: 'CUSTOMER', type: 'STEP_UP_CODE',
      title: 'Payment blocked',
      message: `Your payment of ${amountText} was blocked: the security code was entered wrongly ${STEP_UP_POLICY.maxAttempts} times. ` +
        'If this was not you, tell us on the payment ("Was this you?") — our fraud team is reviewing it.',
      relatedEntityId: updated._id, relatedEntityType: 'TRANSACTION',
    }));
    try {
      getIO().emit('fraud_alert', {
        transactionId: updated._id, publicId, userId, amount: updated.amount, merchantName: updated.merchantName,
        riskLevel: updated.riskLevel, fraudScore: updated.fraudScore, timestamp: updated.timestamp,
      });
    } catch (_) { /* socket not initialised (tests, scripts) — non-fatal */ }
  } else if (outcome === 'EXPIRED') {
    await bestEffort('customer notification', () => createNotification({
      recipientId: userId, recipientRole: 'CUSTOMER', type: 'STEP_UP_CODE',
      title: 'Payment not completed',
      message: `Your payment of ${amountText} was not made: the security check timed out. You can pay again.`,
      relatedEntityId: updated._id, relatedEntityType: 'TRANSACTION',
    }));
  }

  // TEJAS Pay-1: a FinGuard Pay payment's money set aside is now taken (VERIFIED) or released (anything else).
  if (updated.pay) await bestEffort('FinGuard Pay settlement', () => settlePayLocked({ userId, now }));

  // Pending payments were not counted; now this one is decided (or cancelled, which still does not count).
  await Promise.all([
    bestEffort('trust score update', () => updateTrustScore(userId)),
    bestEffort('device reputation update', () => withUserLock(`device:${updated.deviceId}`, async () => {
      await updateDeviceReputation(updated.deviceId, userId, updated, { recalculateOnly: true });
      // The MEDIUM flag was counted at submit; a failed check makes it a suspected fraud on this device too.
      if (outcome === 'FAILED') {
        await DeviceReputationModel.updateOne({ deviceId: updated.deviceId }, { $inc: { fraudTransactionCount: 1 } });
      }
    })),
  ]);
  return updated;
};

/** Load one of the customer's payments with its secret (for verify / resend). */
const loadOwn = (userId, transactionId, withSecret = false) => {
  const query = TransactionModel.findOne({ _id: transactionId, userId });
  return withSecret ? query.select('+stepUpSecret') : query;
};

const stateOf = (txn) => ({ status: txn.status, stepUp: publicStepUp(txn.stepUp) });

/** Inside the lock: a pending payment whose time ran out is ended as EXPIRED first. Returns the current payment. */
const expireIfDueLocked = async (txn, ip, now = Date.now()) => {
  if (txn.status !== PENDING || !isExpired(txn.stepUp, now)) return txn;
  return (await settleLocked({ transaction: txn, outcome: 'EXPIRED', ip, now, by: 'system' }))
    ?? await TransactionModel.findById(txn._id);
};

const notFound = () => new StepUpError(404, 'Transaction not found.');
const notPending = (txn) => new StepUpError(409, txn.status === 'CANCELLED' && txn.stepUp?.outcome === 'EXPIRED'
  ? 'The security check timed out, so this payment was not made. You can pay again.'
  : 'This payment is not waiting for a security check.', stateOf(txn));

// ── the customer's actions ───────────────────────────────────────────────────────────────────────────
/**
 * The check of one payment, with the simulated SMS that carries its current code (the customer's own notification).
 * A pending check that ran out of time is ended first.
 */
export const getStepUp = ({ user, transactionId, ip }) => withUserLock(user._id, async () => {
  let txn = await loadOwn(user._id, transactionId);
  if (!txn) throw notFound();
  txn = await expireIfDueLocked(txn, ip);
  let simulatedSms = null;
  if (txn.status === PENDING) {
    const latest = await NotificationModel.findOne({
      recipientId: user._id, type: 'STEP_UP_CODE', relatedEntityType: 'TRANSACTION', relatedEntityId: txn._id,
    }).sort({ createdAt: -1, _id: -1 }).select('message createdAt').lean();
    if (latest) simulatedSms = { message: latest.message, sentAt: latest.createdAt };
  }
  return { transaction: txn, ...stateOf(txn), simulatedSms };
});

/**
 * Check a typed code. Right → APPROVED. Wrong → StepUpError 400 with the attempts left; the last wrong code
 * ends the check as FAILED (BLOCKED, raised to HIGH) and is reported the same way (data.status = 'BLOCKED').
 */
export const verifyStepUp = ({ user, transactionId, code, ip }) => withUserLock(user._id, async () => {
  let txn = await loadOwn(user._id, transactionId, true);
  if (!txn) throw notFound();
  txn = await expireIfDueLocked(txn, ip);
  if (txn.status !== PENDING) throw notPending(txn);

  if (codeMatches({ transactionId: String(txn._id), secret: txn.stepUpSecret, code })) {
    const updated = await settleLocked({ transaction: txn, outcome: 'VERIFIED', ip });
    if (!updated) throw notPending(await TransactionModel.findById(txn._id));
    return { transaction: updated, ...stateOf(updated) };
  }

  const attempts = (txn.stepUp?.attempts ?? 0) + 1;
  if (attempts >= STEP_UP_POLICY.maxAttempts) {
    const failed = await settleLocked({ transaction: txn, outcome: 'FAILED', attempts, ip });
    const current = failed ?? await TransactionModel.findById(txn._id);
    throw new StepUpError(400,
      `That code is not correct. After ${STEP_UP_POLICY.maxAttempts} wrong codes the payment has been blocked and sent to our fraud team.`,
      stateOf(current));
  }
  const counted = await TransactionModel.findOneAndUpdate(
    { _id: txn._id, status: PENDING },
    { $set: { 'stepUp.attempts': attempts } },
    { returnDocument: 'after' },
  );
  if (!counted) throw notPending(await TransactionModel.findById(txn._id));
  const left = STEP_UP_POLICY.maxAttempts - attempts;
  throw new StepUpError(400, `That code is not correct. ${left} ${left === 1 ? 'attempt' : 'attempts'} left.`, stateOf(counted));
});

/** A new code (STEP_UP_POLICY.maxResends per payment): new 5 minutes; the wrong-code count stays. */
export const resendStepUp = ({ user, transactionId, ip, now = Date.now() }) => withUserLock(user._id, async () => {
  let txn = await loadOwn(user._id, transactionId);
  if (!txn) throw notFound();
  txn = await expireIfDueLocked(txn, ip, now);
  if (txn.status !== PENDING) throw notPending(txn);
  if ((txn.stepUp?.resends ?? 0) >= STEP_UP_POLICY.maxResends) {
    throw new StepUpError(429, 'A new code was already sent for this payment. Enter it, or cancel the payment.', stateOf(txn));
  }
  const challenge = newChallenge(txn._id, now);
  const updated = await TransactionModel.findOneAndUpdate(
    { _id: txn._id, status: PENDING, 'stepUp.resends': txn.stepUp?.resends ?? 0 },
    {
      $set: { stepUpSecret: challenge.secret, 'stepUp.issuedAt': challenge.issuedAt, 'stepUp.expiresAt': challenge.expiresAt },
      $inc: { 'stepUp.resends': 1 },
    },
    { returnDocument: 'after', runValidators: true },
  );
  if (!updated) throw notPending(await TransactionModel.findById(txn._id));
  await deliverCode({ transaction: updated, code: challenge.code });
  await createAuditLog(user._id, 'CUSTOMER', 'STEP_UP_CODE_RESENT', 'Transaction', updated.publicId, { resends: updated.stepUp.resends }, ip);
  return { transaction: updated, ...stateOf(updated) };
});

/** The customer does not want to make this payment after all → CANCELLED (no penalty). */
export const cancelStepUp = ({ user, transactionId, ip }) => withUserLock(user._id, async () => {
  let txn = await loadOwn(user._id, transactionId);
  if (!txn) throw notFound();
  txn = await expireIfDueLocked(txn, ip);
  if (txn.status !== PENDING) throw notPending(txn);
  const updated = await settleLocked({ transaction: txn, outcome: 'CANCELLED', ip });
  if (!updated) throw notPending(await TransactionModel.findById(txn._id));
  return { transaction: updated, ...stateOf(updated) };
});

/**
 * TEJAS D4: the customer froze a payment method → every payment of that method still waiting for its code is
 * cancelled (it was never made, and must not be made later by entering the code). MUST be called inside
 * withUserLock(userId) — the freeze holds that lock. Returns the number of payments cancelled.
 * @param {{ userId: any, method: string, ip?: string }} args
 */
export const cancelPendingForMethodLocked = async ({ userId, method, ip }) => {
  const waiting = await TransactionModel.find({ userId, paymentMethod: method, status: PENDING });
  let cancelled = 0;
  for (const txn of waiting) {
    if (await settleLocked({ transaction: txn, outcome: 'CANCELLED', ip, by: 'freeze' })) cancelled += 1;
  }
  return cancelled;
};

// ── the system's side ────────────────────────────────────────────────────────────────────────────────
/**
 * End every pending check whose time ran out (all customers, or one). Run every minute by server.js and before a
 * customer's own lists are read, so an expired check never shows as pending. Each payment in its owner's lock.
 * @param {{ userId?: any, now?: number, limit?: number }} [options]
 * @returns {Promise<number>} checks ended
 */
export const expireDueStepUps = async ({ userId, now = Date.now(), limit = 200 } = {}) => {
  const due = await TransactionModel.find({
    status: PENDING, 'stepUp.expiresAt': { $lte: new Date(now) }, ...(userId !== undefined ? { userId } : {}),
  }).sort({ 'stepUp.expiresAt': 1 }).limit(limit).select('_id userId').lean();
  let ended = 0;
  for (const { _id, userId: owner } of due) {
    const done = await withUserLock(owner, async () => {
      const txn = await TransactionModel.findOne({ _id, status: PENDING });
      if (!txn || !isExpired(txn.stepUp, now)) return null;
      return settleLocked({ transaction: txn, outcome: 'EXPIRED', now, by: 'system' });
    }).catch((err) => {
      console.error('[stepUp] could not end an expired check:', err.message);
      return null;
    });
    if (done) ended += 1;
  }
  return ended;
};

/**
 * The admin demo generator has no customer to type a code: it ends the check of its own synthetic payment at once
 * with the outcome its scenario stands for (simulationService.simulatedStepUpOutcome).
 * @returns {Promise<object>} the payment after the check (unchanged when it was not pending)
 */
export const settleSimulatedStepUp = ({ transaction, outcome }) => withUserLock(transaction.userId, async () => {
  const txn = await TransactionModel.findOne({ _id: transaction._id, status: PENDING, isSimulated: true });
  if (!txn) return transaction;
  const updated = await settleLocked({
    transaction: txn,
    outcome,
    ...(outcome === 'FAILED' ? { attempts: STEP_UP_POLICY.maxAttempts } : {}),
    by: 'simulation',
  });
  return updated ?? transaction;
});
