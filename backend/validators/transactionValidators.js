import { body, header, param, query } from 'express-validator';
import { PAYMENT_METHODS, CUSTOMER_RESPONSES } from '../utils/enums.js';
import { VPA_PATTERN, VPA_MAX_LENGTH, normalizeVpa } from '../utils/payee.js';

/** TEJAS D1: one message for every malformed UPI ID. */
export const VPA_MESSAGE = 'Payee UPI ID must look like name@bank (letters, digits, ".", "-" or "_" before the @)';

/** C-01: format of the optional Idempotency-Key request header. */
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{8,100}$/;
const MIN_AMOUNT = 0.01;
// Largest payment: ₹100 crore. MUST equal MAX_AMOUNT in ml-service/app/features.py and the form limit in the
// frontend (tests/ml.units.test.js checks all three), or very large payments cannot be ML-scored (E-01).
export const MAX_AMOUNT = 1_000_000_000;
/** E-07: money has 2 decimals — round half up, with a tiny epsilon against 1.005 → 1.00 float noise. */
const roundToPaise = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

// L-10: every free-text field is required to be a STRING first (.isString().bail()),
// then trimmed and length-capped. Before, `merchantCategory: ["CASINO"]` crashed the
// fraud service (HTTP 500), objects were stored as "[object Object]", and
// `deviceId: {"$gt": ""}` created a shared junk reputation row.

export const submitTransactionRules = [
  body('amount')
    // L-10: only a number or a numeric string (arrays/objects/booleans are rejected up front)
    .custom((value) => typeof value === 'number' || typeof value === 'string')
    .withMessage('Amount must be a number').bail()
    // AUD-27: upper bound — "1e400" passed isFloat and became Infinity (NaN loss / 500)
    // E-07: the same minimum as the model (0.01), so 0.005 gets an accurate message instead of a Mongoose error.
    .isFloat({ min: MIN_AMOUNT, max: MAX_AMOUNT }).withMessage('Amount must be at least ₹0.01 and at most ₹1,00,00,00,000')
    .toFloat() // AUD-10: form inputs arrive as strings — store and score a real Number
    .customSanitizer(roundToPaise), // E-07: at most 2 decimals (100.123456789 → 100.12)

  body('merchantName')
    .isString().withMessage('Merchant name must be a string').bail()
    .trim()
    .notEmpty().withMessage('Merchant name is required')
    .isLength({ max: 200 }).withMessage('Merchant name cannot exceed 200 characters'),

  body('merchantCategory')
    .optional()
    .isString().withMessage('Merchant category must be a string').bail()
    .trim()
    .notEmpty().withMessage('Merchant category cannot be an empty string')
    .isLength({ max: 50 }).withMessage('Merchant category cannot exceed 50 characters'),

  body('paymentMethod')
    .isString().withMessage('Payment method must be UPI, CARD, NET_BANKING, or WALLET').bail()
    .isIn(PAYMENT_METHODS).withMessage('Payment method must be UPI, CARD, NET_BANKING, or WALLET'),

  // E-06: location.city is REQUIRED. Leaving it out used to disable the location rule
  // (the model defaulted the city to "Unknown", which the rule skips). The country stays optional (default IN).
  body('location')
    .isObject().withMessage('Location must be an object with a city (required) and an optional country'),

  body('location.city')
    .exists({ values: 'null' }).withMessage('Location city is required').bail()
    .isString().withMessage('Location city must be a string').bail()
    .trim()
    .notEmpty().withMessage('Location city cannot be an empty string')
    .isLength({ max: 100 }).withMessage('Location city cannot exceed 100 characters'),

  body('location.country')
    .optional()
    .isString().withMessage('Location country must be a string').bail()
    .trim()
    .notEmpty().withMessage('Location country cannot be an empty string')
    .isLength({ max: 100 }).withMessage('Location country cannot exceed 100 characters'),

  // TEJAS D1: optional UPI ID of the payee. Empty / null / absent = no UPI ID (the merchant name identifies the payee).
  body('payeeVpa')
    .optional({ values: 'falsy' })
    .isString().withMessage(VPA_MESSAGE).bail()
    .isLength({ max: VPA_MAX_LENGTH }).withMessage(VPA_MESSAGE).bail()
    .customSanitizer(normalizeVpa)
    .matches(VPA_PATTERN).withMessage(VPA_MESSAGE),

  body('deviceId')
    .isString().withMessage('Device ID must be a string').bail()
    .trim()
    .notEmpty().withMessage('Device ID is required')
    .isLength({ max: 128 }).withMessage('Device ID cannot exceed 128 characters'),

  // C-01: optional; when present it must be 8–100 of A-Z a-z 0-9 _ - (an empty or repeated header fails too).
  header('Idempotency-Key')
    .optional()
    .matches(IDEMPOTENCY_KEY_PATTERN)
    .withMessage('Idempotency-Key must be 8 to 100 characters: letters, digits, "_" or "-"'),
];

/** R4: POST /customer-api/transactions/:id/response ("Was this you?"). */
export const customerResponseRules = [
  param('id').isMongoId().withMessage('A valid transaction id is required'),
  body('answer')
    .isString().withMessage('Answer must be CONFIRMED or DISPUTED').bail()
    .isIn(CUSTOMER_RESPONSES).withMessage('Answer must be CONFIRMED or DISPUTED'),
  body('note')
    .optional()
    .isString().withMessage('Note must be text').bail()
    .trim()
    .isLength({ max: 300 }).withMessage('Note cannot exceed 300 characters'),
];

/** TEJAS D3: the payment id of a security-check route. */
export const stepUpRules = [
  param('id').isMongoId().withMessage('A valid transaction id is required'),
];

/** TEJAS D3: a typed security code — exactly 6 digits (spaces around it are ignored). */
export const stepUpVerifyRules = [
  ...stepUpRules,
  body('code')
    .isString().withMessage('Enter the 6-digit code').bail()
    .trim()
    .matches(/^\d{6}$/).withMessage('Enter the 6-digit code'),
];

/** TEJAS D4: PATCH /customer-api/payment-controls/:method { frozen } */
export const paymentControlRules = [
  param('method').isIn([...PAYMENT_METHODS]).withMessage(`Payment method must be one of ${PAYMENT_METHODS.join(', ')}`),
  body('frozen').isBoolean({ strict: true }).withMessage('frozen must be true or false'),
];

// ── TEJAS Pay-1: FinGuard Pay ────────────────────────────────────────────────────────────────────────────
/** A UPI PIN field: exactly 6 digits (no trimming: a PIN is typed on a keypad). */
const pinField = (field, message = 'The UPI PIN must be exactly 6 digits') =>
  body(field).isString().withMessage(message).bail().matches(/^\d{6}$/).withMessage(message);

/** The payee's UPI ID in a query (?upiId=) or body field. */
const upiIdRule = (location) => location('upiId')
  .isString().withMessage(VPA_MESSAGE.replace('Payee UPI ID', 'UPI ID')).bail()
  .isLength({ max: VPA_MAX_LENGTH }).withMessage(VPA_MESSAGE.replace('Payee UPI ID', 'UPI ID')).bail()
  .customSanitizer(normalizeVpa)
  .matches(VPA_PATTERN).withMessage(VPA_MESSAGE.replace('Payee UPI ID', 'UPI ID'));

/** TEJAS Pay-2: a typed mobile number: 10 digits after removing spaces, "+91" or a leading 0. */
const mobileDigits = (value) => {
  let digits = String(value ?? '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return digits;
};
const MOBILE_MESSAGE = 'Enter a 10-digit mobile number';

/** GET /customer-api/pay/lookup?upiId= or ?mobile= (TEJAS Pay-2: pay by phone number) — exactly one of them. */
export const payLookupRules = [
  query().custom((q) => (q.upiId === undefined) !== (q.mobile === undefined))
    .withMessage('Give either a UPI ID or a mobile number'),
  upiIdRule(query).optional(),
  query('mobile').optional()
    .isString().withMessage(MOBILE_MESSAGE).bail()
    .isLength({ max: 20 }).withMessage(MOBILE_MESSAGE).bail()
    .customSanitizer(mobileDigits)
    .matches(/^[5-9]\d{9}$/).withMessage(MOBILE_MESSAGE),
];

/** PUT /customer-api/pay/saved-contacts { upiId, nickname } */
export const paySaveContactRules = [
  upiIdRule(body),
  body('nickname').isString().withMessage('Enter a name for this contact').bail()
    .trim()
    .isLength({ min: 1, max: 40 }).withMessage('A contact name has 1 to 40 characters'),
];

/** DELETE /customer-api/pay/saved-contacts/:upiId */
export const payRemoveContactRules = [
  param('upiId').isString().bail().isLength({ max: VPA_MAX_LENGTH }).customSanitizer(normalizeVpa)
    .matches(VPA_PATTERN).withMessage('A valid UPI ID is required'),
];

/** PUT /customer-api/pay/pin { newPin, currentPin? } (currentPin is required by the service when a PIN exists) */
export const paySetPinRules = [
  pinField('newPin', 'The new UPI PIN must be exactly 6 digits'),
  body('currentPin').optional({ values: 'null' }).isString().withMessage('Enter your current 6-digit UPI PIN').bail()
    .matches(/^\d{6}$/).withMessage('Enter your current 6-digit UPI PIN'),
];

/** POST /customer-api/pay/pin/reset { password, newPin } */
export const payResetPinRules = [
  body('password').isString().withMessage('Enter your account password').bail()
    .notEmpty().withMessage('Enter your account password')
    .isLength({ max: 200 }).withMessage('Enter your account password'),
  pinField('newPin', 'The new UPI PIN must be exactly 6 digits'),
];

/** POST /customer-api/pay/balance { pin } */
export const payBalanceRules = [pinField('pin')];

/**
 * POST /customer-api/pay { upiId, amount, note?, pin, deviceId, location } (+ optional Idempotency-Key).
 * Amount: ₹1 to ₹1,00,000 (one UPI payment; payService.PAY_POLICY), at most 2 decimals.
 */
export const payRules = [
  upiIdRule(body),
  body('amount')
    .custom((value) => typeof value === 'number' || typeof value === 'string')
    .withMessage('Amount must be a number').bail()
    .isFloat({ min: 1, max: 100_000 }).withMessage('Amount must be at least ₹1 and at most ₹1,00,000')
    .toFloat()
    .customSanitizer(roundToPaise),
  body('note')
    .optional({ values: 'null' })
    .isString().withMessage('Note must be text').bail()
    .trim()
    .isLength({ max: 50 }).withMessage('Note cannot exceed 50 characters'),
  pinField('pin'),
  body('acknowledgeRisk').optional().isBoolean({ strict: true }).withMessage('acknowledgeRisk must be true or false'),
  body('viaMobile').optional().isBoolean({ strict: true }).withMessage('viaMobile must be true or false'),
  ...submitTransactionRules.filter((chain) => ['location', 'location.city', 'location.country', 'deviceId', 'Idempotency-Key']
    .includes(chain.builder.fields[0])),
];

/** POST /admin-api/users/:id/demo-balance { action: RESET | TOP_UP, amount? } */
export const demoBalanceRules = [
  param('id').isMongoId().withMessage('A valid user id is required'),
  body('action').isIn(['RESET', 'TOP_UP']).withMessage('action must be RESET or TOP_UP'),
  body('amount')
    .if(body('action').equals('TOP_UP'))
    .custom((value) => typeof value === 'number' || typeof value === 'string')
    .withMessage('Amount must be a number').bail()
    .isFloat({ min: 1, max: 100_000 }).withMessage('A top-up must be at least ₹1 and at most ₹1,00,000')
    .toFloat()
    .customSanitizer(roundToPaise),
];
