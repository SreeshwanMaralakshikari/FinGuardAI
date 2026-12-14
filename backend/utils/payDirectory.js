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

/** Demo people with a registered name but no FinGuard account (money sent to them leaves the demo bank). */
export const DEMO_PEOPLE = Object.freeze([
  { upiId: 'ravi.kumar@fgpay', name: 'Ravi Kumar' },
  { upiId: 'priya.sharma@fgpay', name: 'Priya Sharma' },
  { upiId: 'anil.reddy@fgpay', name: 'Anil Reddy' },
  { upiId: 'meena.iyer@fgpay', name: 'Meena Iyer' },
].map(Object.freeze));

const byUpiId = new Map([
  ...DEMO_MERCHANTS.map((m) => [m.upiId, { kind: 'MERCHANT', upiId: m.upiId, name: m.name, category: m.category, verifiedMerchant: true }]),
  ...DEMO_PEOPLE.map((p) => [p.upiId, { kind: 'PERSON', upiId: p.upiId, name: p.name }]),
]);

/**
 * The directory entry of a (normalised) UPI ID, or null.
 * @param {string} upiId  already normalised (normalizeVpa)
 * @returns {{ kind: 'PERSON'|'MERCHANT', upiId: string, name: string, category?: string, verifiedMerchant?: boolean }|null}
 */
export const findInDirectory = (upiId) => {
  const entry = byUpiId.get(upiId);
  return entry ? { ...entry } : null;
};

/** Every directory entry (contacts screen): people first, then merchants. */
export const directoryEntries = () => [
  ...DEMO_PEOPLE.map((p) => findInDirectory(p.upiId)),
  ...DEMO_MERCHANTS.map((m) => findInDirectory(m.upiId)),
];
