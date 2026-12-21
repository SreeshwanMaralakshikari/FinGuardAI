/**
 * @file utils/enums.js
 * @description H-07: the status / risk-level / role lists in ONE place. Models,
 *   validators and routes import these instead of repeating string literals,
 *   so a list can never drift between the schema and the API.
 *   No imports: safe for any layer.
 */
export const ROLES = Object.freeze(['CUSTOMER', 'ANALYST', 'ADMIN']);
export const RISK_LEVELS = Object.freeze(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);
/** Risk levels an analyst may see (MEDIUM never enters the analyst queue, AUD-38). */
export const FLAGGED_RISK_LEVELS = Object.freeze(['HIGH', 'CRITICAL']);
/** Risk levels that create a FraudAlert. */
export const ALERT_RISK_LEVELS = Object.freeze(['MEDIUM', 'HIGH', 'CRITICAL']);
export const PAYMENT_METHODS = Object.freeze(['UPI', 'CARD', 'NET_BANKING', 'WALLET']);
/**
 * TEJAS D3: PENDING_STEP_UP = a MEDIUM payment waiting for the customer's security code (services/stepUpService.js);
 * CANCELLED = its check was cancelled by the customer or timed out, so the payment was never made.
 */
export const TRANSACTION_STATUSES = Object.freeze(['APPROVED', 'HELD', 'BLOCKED', 'PENDING_STEP_UP', 'CANCELLED']);
/**
 * Statuses that are a final fraud decision. Trust score and device reputation count only these: a payment still
 * waiting for its code is undecided, and a cancelled one was never made (it must not lower anyone's score).
 */
export const DECIDED_STATUSES = Object.freeze(['APPROVED', 'HELD', 'BLOCKED']);
/** TEJAS D3: how the customer proves it is them (a passkey may be added later). */
export const STEP_UP_METHODS = Object.freeze(['IN_APP_CODE']);
/** TEJAS D3: how a security check ended. */
export const STEP_UP_OUTCOMES = Object.freeze(['VERIFIED', 'FAILED', 'EXPIRED', 'CANCELLED']);
/** F-02: ACKNOWLEDGED = the customer confirmed a MEDIUM alert themselves. It is never "open" (not counted as needing action). */
export const ALERT_STATUSES = Object.freeze(['OPEN', 'REVIEWED', 'DISMISSED', 'ACKNOWLEDGED']);
export const CASE_STATUSES = Object.freeze(['OPEN', 'ASSIGNED', 'UNDER_REVIEW', 'RESOLVED', 'DISMISSED']);
/** Phase 10: which engine scored a payment. */
export const SCORING_ENGINES = Object.freeze(['RULES', 'ML']);
/** Phase 10: the 15 inputs of the ML service, in contract order (ml-service/app/features.py). */
export const ML_FEATURE_KEYS = Object.freeze([
  'amount', 'amountToAvgRatio', 'amountToMaxRatio', 'txnsLastHour', 'txnsLastDay',
  'isNewCity', 'isNewDevice', 'isNewPaymentMethod', 'isUnusualHour', 'hourOfDay',
  'deviceReputationScore', 'deviceIsBlacklisted', 'isHighRiskMerchant', 'hasProfile', 'paymentMethod',
]);
/**
 * TEJAS step 2b: the five payee signals of the ML service's v2 contract (ml-service/app/features.py PAYEE_FEATURES).
 * Sent next to the 15 keys above when the payee signals are known; the service then also scores the payment with
 * the challenger model v2 (which decides nothing).
 */
export const ML_PAYEE_FEATURE_KEYS = Object.freeze([
  'firstTimePayee', 'payeeAgeDays', 'sendersLast24h', 'payeeIsVpa', 'payeeWatchlisted',
]);
/** Every key of the v2 contract (v1 order, then the payee signals; paymentMethod stays among the v1 keys). */
export const ML_CHALLENGER_FEATURE_KEYS = Object.freeze([...ML_FEATURE_KEYS, ...ML_PAYEE_FEATURE_KEYS]);
/** Phase 10: why the rules scored a payment although ML was enabled (services/mlClient.js). */
export const ML_FALLBACK_REASONS = Object.freeze([
  'TIMEOUT', 'UNAVAILABLE', 'AUTH', 'CONTRACT', 'INVALID_RESPONSE', 'COOLDOWN', 'ERROR',
]);
/**
 * Phase 10: alert types an ML-scored payment can carry (FraudAlert.alertType without COMPOSITE).
 * TEJAS step 2: PAYEE_RISK comes from the watchlist hold (scoringService), not from a model feature (v1 has none).
 */
export const ML_SIGNAL_TYPES = Object.freeze([
  'AMOUNT_ANOMALY', 'VELOCITY_BREACH', 'LOCATION_DEVIATION', 'NEW_DEVICE', 'UNUSUAL_HOUR', 'HIGH_RISK_MERCHANT',
  'PAYEE_RISK',
]);
/** B-01: the rules of the score breakdown, in breakdown order (TEJAS step 2 adds 'payee'; older payments have six). */
export const SCORE_RULES = Object.freeze(['velocity', 'amount', 'location', 'device', 'time', 'merchant', 'payee']);
/**
 * Every action createAuditLog may write (A-09). The AuditLog schema validates against this list, so a new
 * action MUST be added here (a test scans the source for createAuditLog calls and fails on a missing one).
 */
export const AUDIT_ACTIONS = Object.freeze([
  'USER_REGISTERED', 'USER_LOGIN', 'USER_LOGOUT', 'LOGIN_FAILED', 'PASSWORD_CHANGED', 'PROFILE_UPDATED',
  'USER_ACTIVATED', 'USER_DEACTIVATED',
  'TRANSACTION_SUBMITTED', 'FRAUD_ALERT_CREATED', 'FRAUD_ALERT_STATUS_CHANGED',
  'TRANSACTION_RELEASED', 'TRANSACTION_BLOCKED',
  'CASE_CREATED', 'CASE_ASSIGNED', 'CASE_STATUS_CHANGED', 'CASE_NOTE_ADDED',
  'THRESHOLDS_UPDATED', 'SIMULATION_STARTED', 'SIMULATION_STOPPED',
  'TRANSACTION_VIEWED', 'DEVICE_VIEWED',
  'ALERT_ACKNOWLEDGED', 'SIMULATION_DATA_GENERATED', 'SIMULATION_DATA_CLEARED',
  'CUSTOMER_RESPONDED',
  'PAYEE_WATCHLISTED', 'PAYEE_UNWATCHLISTED', 'PAYEE_VIEWED',
  'STEP_UP_VERIFIED', 'STEP_UP_FAILED', 'STEP_UP_EXPIRED', 'STEP_UP_CANCELLED', 'STEP_UP_CODE_RESENT',
  'PAYMENT_METHOD_FROZEN', 'PAYMENT_METHOD_UNFROZEN', 'PAYMENT_REFUSED_FROZEN', // TEJAS D4
  'UPI_PIN_SET', 'UPI_PIN_CHANGED', 'UPI_PIN_RESET', 'UPI_PIN_LOCKED', // TEJAS Pay-1
  'DEMO_BALANCE_RESET', 'DEMO_BALANCE_TOPPED_UP',                     // TEJAS Pay-1 (admin)
  'PAYMENT_REFUSED_RISKY_PAYEE',                                      // TEJAS Pay-2: very high-risk payee
]);
/** R4: the customer's answer to "Was this you?" on a held / blocked payment. */
export const CUSTOMER_RESPONSES = Object.freeze(['CONFIRMED', 'DISPUTED']);
/** In-app notification types (NotificationModel.type). R4 adds CUSTOMER_RESPONSE for analysts. */
/**
 * TEJAS D3 adds STEP_UP_CODE: the simulated SMS that carries a security code (and the check's outcome).
 * TEJAS D4 adds PAYMENT_CONTROL: a payment method was frozen or unfrozen on the account.
 * TEJAS Pay-1 adds PAY_UPDATE: FinGuard Pay account news (money received, UPI PIN set / changed / locked, a payment
 * that could not be sent, an administrator's demo-balance change).
 */
export const NOTIFICATION_TYPES = Object.freeze([
  'FRAUD_ALERT', 'CASE_ASSIGNED', 'CASE_STATUS_CHANGED', 'CUSTOMER_RESPONSE', 'STEP_UP_CODE', 'PAYMENT_CONTROL',
  'PAY_UPDATE',
]);
/** TEJAS Pay-1: who a FinGuard Pay payment goes to — a person (P2P) or a merchant (P2M). */
export const PAY_KINDS = Object.freeze(['PERSON', 'MERCHANT']);
/**
 * TEJAS Pay-1: what happened to the money of a FinGuard Pay payment (services/payService.js).
 *   RESERVED    = set aside while the payment waits for its security code or for the fraud team (not yet sent);
 *   DEBITED     = taken from the demo account (and, for another customer, credited to theirs);
 *   NOT_DEBITED = nothing was taken (blocked, cancelled, failed check, confirmed fraud, or the balance fell short).
 */
export const PAY_SETTLEMENTS = Object.freeze(['RESERVED', 'DEBITED', 'NOT_DEBITED']);
/**
 * TEJAS Pay-2: the warning a customer sees about a payee before paying (services/payService.assessPayeeRisk), in the
 * tiers of the telecom Financial Fraud Risk Indicator that UPI apps use:
 *   NONE · MEDIUM (warn, the customer may continue) · HIGH (warn, the customer must confirm) ·
 *   VERY_HIGH (FinGuard Pay refuses the payment).
 */
export const PAYEE_RISK_TIERS = Object.freeze(['NONE', 'MEDIUM', 'HIGH', 'VERY_HIGH']);
/** TEJAS Pay-2: the customer's saved name for a contact vs the bank-registered name. */
export const NAME_CHECKS = Object.freeze(['MATCH', 'MISMATCH', 'UNKNOWN']);
/** TEJAS D1: how a payee got onto the watchlist (models/PayeeWatchlistModel.js). */
export const WATCHLIST_SOURCES = Object.freeze(['CONFIRMED_FRAUD', 'ANALYST_REPORT']);
