import mongoose from 'mongoose';
import {
  PAYMENT_METHODS, RISK_LEVELS, TRANSACTION_STATUSES,
  SCORING_ENGINES, ML_FEATURE_KEYS, ML_FALLBACK_REASONS, ML_SIGNAL_TYPES, CUSTOMER_RESPONSES, SCORE_RULES,
  ML_CHALLENGER_FEATURE_KEYS, STEP_UP_METHODS, STEP_UP_OUTCOMES, PAY_KINDS, PAY_SETTLEMENTS, PAYEE_RISK_TIERS,
  NAME_CHECKS,
} from '../utils/enums.js';

const { Schema } = mongoose;

const locationSchema = new Schema(
  {
    city:    { type: String, trim: true, default: 'Unknown' },
    country: { type: String, trim: true, default: 'IN' },
  },
  { _id: false }   // embedded sub-document; no separate _id needed
);

// B-01: one entry per scoring rule (see fraudDetectionService.breakdown)
const scoreBreakdownSchema = new Schema(
  {
    rule:   { type: String, enum: [...SCORE_RULES], required: true },
    label:  { type: String, required: true },
    points: { type: Number, required: true, min: 0 },
    max:    { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

// Phase 10: one SHAP value per ML feature (see services/scoringService.js)
const shapValueSchema = new Schema(
  {
    feature: { type: String, enum: [...ML_FEATURE_KEYS], required: true },
    label:   { type: String, required: true, maxlength: 80 },
    value:   { type: String, required: true, maxlength: 40 },   // readable value, e.g. "10.0×" or "Yes"
    shap:    { type: Number, required: true },                  // log-odds push: > 0 raises the risk
  },
  { _id: false }
);

// TEJAS step 2b: what the challenger model v2 (+ payee signals) would have scored. Comparison only: it never
// changes the score, the decision or anything a customer sees (left out of every customer response).
const challengerSchema = new Schema(
  {
    modelVersion:     { type: String, required: true, maxlength: 64 },
    mlScore:          { type: Number, required: true, min: 0, max: 100 },
    fraudProbability: { type: Number, required: true, min: 0, max: 1 },
    reasons:          { type: [{ type: String, maxlength: 300 }], default: undefined },
    reasonFeatures:   { type: [{ type: String, enum: [...ML_CHALLENGER_FEATURE_KEYS] }], default: undefined },
  },
  { _id: false }
);

// Phase 10: which engine produced the score, and the ML explanation when the model scored it.
const scoringSchema = new Schema(
  {
    engine:           { type: String, enum: [...SCORING_ENGINES], required: true },
    ruleScore:        { type: Number, min: 0, max: 100, required: true },  // the rule engine's score, for comparison
    mlScore:          { type: Number, min: 0, max: 100 },                  // the model's own score (engine ML)
    ruleFloor:        { type: Boolean },                                   // true: a hard rule signal (or the payee watchlist hold) raised the ML score
    watchlistHold:    { type: Boolean },                                   // TEJAS step 2: true when that raise came from the payee watchlist (held)
    mlLatencyMs:      { type: Number, min: 0 },                            // R4-04: ML round trip (absent when ML was not called)
    modelVersion:     { type: String, maxlength: 64 },
    fraudProbability: { type: Number, min: 0, max: 1 },
    fallbackReason:   { type: String, enum: [...ML_FALLBACK_REASONS] },     // only when ML was enabled but not used
    signals:          { type: [{ type: String, enum: [...ML_SIGNAL_TYPES] }], default: undefined },
    shapBaseValue:    { type: Number },
    shapValues:       { type: [shapValueSchema], default: undefined },
    challenger:       { type: challengerSchema, default: undefined },      // TEJAS step 2b (engine ML only)
  },
  { _id: false }
);

// R4: the customer's answer to "Was this you?" on a HELD / BLOCKED payment (set once; analysts see it).
const customerResponseSchema = new Schema(
  {
    answer:      { type: String, enum: [...CUSTOMER_RESPONSES], required: true },
    note:        { type: String, trim: true, maxlength: 300, default: '' },
    respondedAt: { type: Date, required: true },
  },
  { _id: false }
);

// TEJAS D1: who receives the money (utils/payee.js buildPayee). `vpa` only when the customer entered a UPI ID.
const payeeSchema = new Schema(
  {
    key: { type: String, required: true, trim: true, maxlength: 220 },
    vpa: { type: String, trim: true, maxlength: 100 },
  },
  { _id: false }
);

// TEJAS D1: what the system knew about the payee at the moment of payment (services/payeeService.js), counted over
// EARLIER payments only. Stored with the payment so an analyst later sees the picture the scoring saw.
// TEJAS step 2: they feed the payee rule (fraudDetectionService payeeCheck) and the watchlist hold (scoringService).
const payeeSignalsSchema = new Schema(
  {
    firstTimePayee:  { type: Boolean, required: true },           // this customer never paid this payee before
    payeeAgeDays:    { type: Number, min: 0, required: true },    // days since anyone first paid this payee (0 = new)
    sendersLast24h:  { type: Number, min: 0, required: true },    // distinct customers who paid this payee in 24 h
    inflowLast24h:   { type: Number, min: 0, required: true },    // ₹ sent to this payee in 24 h (all outcomes)
    watchlisted:     { type: Boolean, required: true },           // on the active payee watchlist
  },
  { _id: false }
);

// TEJAS D3: the security check of a MEDIUM payment (services/stepUpService.js). Public: shown to the customer and
// the fraud team. The code itself is never stored: only its keyed hash, in stepUpSecret below.
const stepUpSchema = new Schema(
  {
    method:      { type: String, enum: [...STEP_UP_METHODS], required: true },
    issuedAt:    { type: Date, required: true },            // when the current code was sent
    expiresAt:   { type: Date, required: true },            // the check times out after this
    attempts:    { type: Number, min: 0, default: 0 },      // wrong codes entered so far (all codes together)
    resends:     { type: Number, min: 0, default: 0 },      // new codes requested
    outcome:     { type: String, enum: [...STEP_UP_OUTCOMES] }, // set once the check has ended
    resolvedAt:  { type: Date },
    escalated:   { type: Boolean },                          // FAILED: the payment was raised to HIGH for the analysts
    scoreBefore: { type: Number, min: 0, max: 100 },        // the fraud score before that raise
  },
  { _id: false }
);

// The keyed hash of the current code and its salt. Never selected unless asked for (+stepUpSecret), removed when
// the check ends.
const stepUpSecretSchema = new Schema(
  {
    codeHash: { type: String, required: true },
    salt:     { type: String, required: true },
  },
  { _id: false }
);

// TEJAS Pay-1: a payment made in the FinGuard Pay screens (simulated UPI app). Absent on every other payment (the
// "Submit a transaction" form, the demo generator, older data). Money moves only through services/payService.js.
const paySchema = new Schema(
  {
    kind:         { type: String, enum: [...PAY_KINDS], required: true },     // person (P2P) or merchant (P2M)
    note:         { type: String, trim: true, maxlength: 50, default: '' },   // the customer's remark ("for dinner")
    upiRef:       { type: String, required: true, match: /^\d{12}$/ },        // 12-digit reference number (simulated)
    accountLast4: { type: String, required: true, match: /^\d{4}$/ },         // the paying demo account
    fromUpiId:    { type: String, required: true, maxlength: 100 },           // the payer's own UPI ID
    fromName:     { type: String, required: true, maxlength: 100 },           // the payer's registered name
    toName:       { type: String, maxlength: 200 },                           // the payee's registered name (null = not in the directory)
    toUserId:     { type: Schema.Types.ObjectId, ref: 'User' },               // the payee, when it is another customer
    verifiedMerchant: { type: Boolean },
    settlement:   { type: String, enum: [...PAY_SETTLEMENTS], required: true },
    settledAt:    { type: Date },                                             // when the money was taken (or released)
    balanceAfter: { type: Number, min: 0 },                                   // ₹ left in the account right after the debit
    failure:      { type: String, enum: ['INSUFFICIENT_BALANCE'] },           // approved, but the money could not be sent
    // TEJAS Pay-2: what the customer was shown before paying (evidence for the fraud team)
    savedAs:      { type: String, trim: true, maxlength: 40 },               // their own name for this contact, if saved
    nameCheck:    { type: String, enum: [...NAME_CHECKS] },                   // savedAs vs the registered name
    viaMobile:    { type: Boolean },                                          // paid by phone number
    riskWarning: {
      type: new Schema({
        tier:         { type: String, enum: [...PAYEE_RISK_TIERS.filter((t) => t !== 'NONE')], required: true },
        reasons:      { type: [String], default: [] },
        acknowledged: { type: Boolean, default: false },                     // "I understand the risk" (HIGH)
      }, { _id: false }),
    },
  },
  { _id: false }
);

const transactionSchema = new Schema(
  {
    publicId: {
      type: String,
      unique: true,
      sparse: true,           // publicId is always set at insert (AUD-05); sparse kept for legacy documents
      match: [/^TXN-\d{4}-\d{5,}$/, 'Invalid TXN public ID format'], // 5 digits, more once a year passes 99,999 (L-15)
    },
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'User ID is required'],
    },
    amount: {
      type: Number,
      required: [true, 'Amount is required'],
      min: [0.01, 'Amount must be greater than 0'],
    },
    merchantName: {
      type: String,
      required: [true, 'Merchant name is required'],
      trim: true,
      maxlength: [200, 'Merchant name cannot exceed 200 characters'],
    },
    merchantCategory: {
      type: String,
      trim: true,
      default: 'GENERAL',    // used by _checkHighRiskMerchant rule in fraudDetectionService
    },
    paymentMethod: {
      type: String,
      enum: {
        values: [...PAYMENT_METHODS],
        message: 'Payment method must be UPI, CARD, NET_BANKING, or WALLET',
      },
      required: [true, 'Payment method is required'],
    },
    // TEJAS D1: absent on payments made before D1 (the UI then shows the merchant name as the payee).
    payee: {
      type: payeeSchema,
    },
    payeeSignals: {
      type: payeeSignalsSchema,
    },
    location: {
      type: locationSchema,
      default: () => ({}),
    },
    deviceId: {
      type: String,
      required: [true, 'Device ID is required'],
      trim: true,             // device fingerprint string (e.g. UUID from frontend)
    },
    ipAddress: {
      type: String,
      trim: true,             // captured from req.ip in the route handler
    },
    timestamp: {
      type: Date,
      default: Date.now,      // transaction submission time; separate from createdAt
    },
    fraudScore: {
      type: Number,
      required: [true, 'Fraud score is required'],
      min: [0, 'Fraud score cannot be below 0'],
      max: [100, 'Fraud score cannot exceed 100'],
    },
    riskLevel: {
      type: String,
      enum: {
        values: [...RISK_LEVELS],
        message: 'Risk level must be LOW, MEDIUM, HIGH, or CRITICAL',
      },
      required: [true, 'Risk level is required'],
    },
    reasons: {
      type: [String],
      default: [],            // human-readable strings from fraudDetectionService
    },
    recommendedAction: {
      type: String,
      enum: {
        values: ['APPROVE', 'OTP', 'HOLD', 'BLOCK'],
        message: 'Recommended action must be APPROVE, OTP, HOLD, or BLOCK',
      },
      required: [true, 'Recommended action is required'],
    },
    estimatedLoss: {
      type: Number,
      min: [0, 'Estimated loss cannot be negative'],
      default: 0,             // ₹ amount at risk; 0 for APPROVE/LOW-risk
    },
    // B-01: why the score is what it is — all six rules, points 0 included. [] on legacy documents.
    scoreBreakdown: {
      type: [scoreBreakdownSchema],
      default: [],
    },
    // R4: absent until the customer answers "Was this you?"
    customerResponse: {
      type: customerResponseSchema,
    },
    // Phase 10: absent on transactions scored before Phase 10 (the UI then shows the rule breakdown only).
    scoring: {
      type: scoringSchema,
    },
    status: {
      type: String,
      enum: {
        values: [...TRANSACTION_STATUSES],
        message: `Status must be one of ${TRANSACTION_STATUSES.join(', ')}`,
      },
      required: [true, 'Transaction status is required'],
    },
    stepUp: {
      type: stepUpSchema,     // TEJAS D3: only on payments that needed a security check
    },
    stepUpSecret: {
      type: stepUpSecretSchema,
      select: false,
    },
    pay: {
      type: paySchema,        // TEJAS Pay-1: only on FinGuard Pay payments
    },
    // B-03: set when an analyst DISMISSES the case and the HELD / BLOCKED payment is released to
    // APPROVED. calcBehaviorProfile treats such a transaction as trusted (an APPROVED MEDIUM one,
    // never reviewed, still is not). Absent on every other transaction.
    releasedByCaseAt: {
      type: Date,
    },
    // A-08: true only for transactions created by the admin simulation generator (never set from a request body).
    // Absent (not false) on real transactions, so the sparse index below stays tiny.
    isSimulated: {
      type: Boolean,
    },
    // C-01: the client's Idempotency-Key (never returned by the API). Unique per user, see index below.
    idempotencyKey: {
      type: String,
      select: false,
    },
  },
  {
    timestamps: true,
  }
);

// ── Indexes ───────────────────────────────────────────────────────────────────
transactionSchema.index({ userId: 1, timestamp: -1 });
// C-05: {riskLevel, status} was dropped (no query filters on that pair); {status, timestamp} serves the loss-prevented aggregation.
transactionSchema.index({ status: 1, timestamp: -1 });
// L-15: submit scores/updates by deviceId three times per request (reputation
// counts, device lookups) and the analyst device page filters on it.
transactionSchema.index({ deviceId: 1 });
// Analyst flagged list / fraud patterns and admin analytics filter by risk level and date.
transactionSchema.index({ riskLevel: 1, timestamp: -1 });
// C-08: "which devices has this user used" (distinct device count + known-device check) is served by this index.
transactionSchema.index({ userId: 1, deviceId: 1 });
// TEJAS D1: payee history (first payment, distinct senders and inflow in 24 h) and "has this customer paid this payee".
transactionSchema.index({ 'payee.key': 1, timestamp: -1 });
transactionSchema.index({ userId: 1, 'payee.key': 1 });
// TEJAS Pay-1: money received by a customer (their FinGuard Pay activity). Partial: only payments to a customer.
transactionSchema.index(
  { 'pay.toUserId': 1, timestamp: -1 },
  { partialFilterExpression: { 'pay.toUserId': { $exists: true } } }
);
// A-08: counting / clearing simulated data; sparse = only the (few) simulated documents are indexed.
transactionSchema.index({ isSimulated: 1 }, { sparse: true });

// C-01: a retried POST with the same Idempotency-Key must not create a second payment. Partial, so the many
// transactions without a key (seeds, legacy, header omitted) are not indexed and never collide.
transactionSchema.index(
  { userId: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $exists: true, $type: 'string' } } }
);

const TransactionModel = mongoose.model('Transaction', transactionSchema);

export default TransactionModel;
