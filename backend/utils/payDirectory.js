/**
 * @file utils/payDirectory.js
 * @description TEJAS Pay-1: the SIMULATED payee directory of FinGuard Pay. Pure data and helpers (no imports from
 *   models or services).
 *
 *   A real UPI app asks the payee's bank for the name registered on a UPI ID before the customer pays (NPCI OC-101A).
 *   FinGuardAI has no bank to ask, so this list plays that role for a few demo merchants and people. Every other
 *   customer's own FinGuard Pay UPI ID is found in the BankAccount collection (services/payService.lookupPayee).
 *   All names are invented; "@fgpay" is FinGuard Pay's own demo provider handle.
 *
 *   Customer UPI IDs always end in 3 digits before "@fgpay" (payService.makeUpiId); the entries below have no digits,
 *   so a customer can never be given a directory UPI ID.
 */

/** FinGuard Pay's provider handle (the part after "@"). */
export const PAY_PROVIDER = 'fgpay';

/** merchantCategory stored for a payment to a person (person-to-person transfer). */
export const P2P_CATEGORY = 'P2P_TRANSFER';

/**
 * Demo merchants: verified, with the category the fraud rules see. Two are high-risk categories on purpose
 * (CASINO, CRYPTO_EXCHANGE), so the merchant rule can be shown from the app.
 */
export const DEMO_MERCHANTS = Object.freeze([
  { upiId: 'dailymart@fgpay', name: 'Daily Mart Supermarket', category: 'GROCERY' },
  { upiId: 'freshbites@fgpay', name: 'Fresh Bites Restaurant', category: 'FOOD' },
  { upiId: 'citypower@fgpay', name: 'City Power Distribution Ltd', category: 'UTILITIES' },
  { upiId: 'metrorecharge@fgpay', name: 'Metro Mobile Recharge', category: 'UTILITIES' },
  { upiId: 'swiftcabs@fgpay', name: 'Swift Cabs', category: 'TRAVEL' },
  { upiId: 'booknook@fgpay', name: 'Book Nook Stores', category: 'RETAIL' },
  { upiId: 'gadgethub@fgpay', name: 'Gadget Hub Electronics', category: 'ELECTRONICS' },
  { upiId: 'luckystar@fgpay', name: 'Lucky Star Gaming', category: 'CASINO' },
  { upiId: 'coinxchange@fgpay', name: 'CoinXchange Digital Assets', category: 'CRYPTO_EXCHANGE' },
].map(Object.freeze));

/**
 * Demo mobile numbers (TEJAS Pay-2, "pay by phone number"). Every demo number starts with 5: no Indian mobile number
 * does (mobile numbers start with 6–9), so a demo number can never be a real person's. Customers' own FinGuard Pay
 * numbers start with 57 (payService.makeMobile); the directory uses 58… and 59….
 */
export const DEMO_MOBILE_PATTERN = /^5\d{9}$/;

/**
 * Demo people with a registered name but no FinGuard account (money sent to them leaves the demo bank).
 * The last three are SCAM PROFILES for demos: their numbers are on the simulated fraud-risk list below.
 */
export const DEMO_PEOPLE = Object.freeze([
  { upiId: 'ravi.kumar@fgpay', name: 'Ravi Kumar', mobile: '5811000001' },
  { upiId: 'priya.sharma@fgpay', name: 'Priya Sharma', mobile: '5811000002' },
  { upiId: 'anil.reddy@fgpay', name: 'Anil Reddy', mobile: '5811000003' },
  { upiId: 'meena.iyer@fgpay', name: 'Meena Iyer', mobile: '5811000004' },
  { upiId: 'prize.claims@fgpay', name: 'Prize Claims Office', mobile: '5900000303' },
  { upiId: 'kyc.update.desk@fgpay', name: 'KYC Update Desk', mobile: '5900000202' },
  { upiId: 'quickloan.help@fgpay', name: 'Quick Loan Helpdesk', mobile: '5900000101' },
].map(Object.freeze));

/**
 * SIMULATED fraud-risk list of mobile numbers, in the three tiers of the Department of Telecommunications' Financial
 * Fraud Risk Indicator (Medium / High / Very High) that UPI apps check before a payment. Invented demo numbers only.
 */
export const RISKY_NUMBERS = Object.freeze(new Map([
  ['5900000303', 'MEDIUM'],
  ['5900000202', 'HIGH'],
  ['5900000101', 'VERY_HIGH'],
]));

/** The simulated fraud-risk tier of a mobile number: 'MEDIUM' | 'HIGH' | 'VERY_HIGH', or null. */
export const riskyNumberTier = (mobile) => (mobile ? RISKY_NUMBERS.get(mobile) ?? null : null);

const byUpiId = new Map([
  ...DEMO_MERCHANTS.map((m) => [m.upiId, { kind: 'MERCHANT', upiId: m.upiId, name: m.name, category: m.category, verifiedMerchant: true }]),
  ...DEMO_PEOPLE.map((p) => [p.upiId, { kind: 'PERSON', upiId: p.upiId, name: p.name, mobile: p.mobile }]),
]);
const byMobile = new Map(DEMO_PEOPLE.map((p) => [p.mobile, p.upiId]));

/** The directory UPI ID linked to a demo mobile number, or null. */
export const upiIdForDemoMobile = (mobile) => byMobile.get(mobile) ?? null;

/**
 * The directory entry of a (normalised) UPI ID, or null.
 * @param {string} upiId  already normalised (normalizeVpa)
 * @returns {{ kind: 'PERSON'|'MERCHANT', upiId: string, name: string, category?: string, verifiedMerchant?: boolean,
 *   mobile?: string }|null}
 */
export const findInDirectory = (upiId) => {
  const entry = byUpiId.get(upiId);
  return entry ? { ...entry } : null;
};

/** Every directory entry (contacts screen): people first, then merchants. The scam profiles are not listed (they are
 *  reached by their UPI ID or number, like a stranger who calls). */
export const directoryEntries = () => [
  ...DEMO_PEOPLE.filter((p) => !RISKY_NUMBERS.has(p.mobile)).map((p) => findInDirectory(p.upiId)),
  ...DEMO_MERCHANTS.map((m) => findInDirectory(m.upiId)),
];
