/**
 * @file services/payService.js
 * @description TEJAS Pay-1: FinGuard Pay, the app-style UPI payments of the customer screens. Everything is SIMULATED:
 *   a demo bank account per customer (models/BankAccountModel.js), a 6-digit UPI PIN the customer chooses, the
 *   daily UPI limits, a 12-digit reference number, and money that moves between demo accounts. No real money,
 *   no real UPI, no real bank.
 *
 *   A FinGuard Pay payment is an ordinary payment for the fraud engines: it goes through
 *   transactionService.processTransaction (UPI, with the payee's UPI ID), so the rules, the ML model, the payee
 *   signals, the security code (D3) and payment controls (D4) all apply unchanged. This service adds, inside the
 *   customer's lock and BEFORE scoring (preparePayLocked):
 *     1. the UPI PIN (3 wrong PINs lock PIN payments for PAY_POLICY.pinLockMinutes);
 *     2. the daily limits (₹1,00,000 and 20 payments per calendar day in India time);
 *     3. the available balance (balance minus money set aside for payments that are still undecided).
 *   A refused payment is never stored (like a frozen payment method).
 *
 *   Money (Transaction.pay.settlement) follows the payment's status (settlePayLocked):
 *     • stored BLOCKED                         → NOT_DEBITED at once (nothing is ever taken);
 *     • stored APPROVED / PENDING_STEP_UP / HELD → RESERVED (set aside), then
 *         – APPROVED (at once, after the right security code, or released by the fraud team) → DEBITED: taken from
 *           the account and, when the payee is another customer, credited to theirs;
 *         – BLOCKED / CANCELLED (failed or cancelled check, fraud confirmed)                 → NOT_DEBITED.
 *     • A payment that was BLOCKED when it was made never moves money, even if the fraud team later clears it: it
 *       was stopped, and the customer may already have paid again (caseWorkflow tells them so).
 *   settlePayLocked is idempotent (every step is conditional on the current settlement), so it is simply called
 *   again wherever a status may have changed: after a payment is stored, when a security check ends, when a case
 *   closes, and whenever the customer opens their account or activity (self-healing after a crash).
 *
 *   Locks: every function that reads the balance and then changes it runs inside withUserLock(userId), the same
 *   lock a payment holds. A credit to ANOTHER customer is a single atomic $inc and needs no lock (it only adds).
 */
import { randomInt } from 'node:crypto';
import bcrypt from 'bcryptjs';
import BankAccountModel from '../models/BankAccountModel.js';
import TransactionModel from '../models/TransactionModel.js';
import UserModel from '../models/UserModel.js';
import createAuditLog from '../utils/createAuditLog.js';
import createNotification from '../utils/createNotification.js';
import { withUserLock } from '../utils/userLock.js';
import { formatRupees } from '../utils/normalize.js';
import { normalizeVpa } from '../utils/payee.js';
import { findInDirectory, directoryEntries, PAY_PROVIDER } from '../utils/payDirectory.js';
import { getZonedParts, zonedTimeToUtc } from '../config/timeZone.js';

/** The numbers of FinGuard Pay, in ONE place (the screens show them from GET /customer-api/pay/account). */
export const PAY_POLICY = Object.freeze({
  startingBalance: 50_000,     // ₹ in every new demo account (decision 16)
  minAmount: 1,                // ₹ smallest UPI payment
  maxAmount: 100_000,          // ₹ largest single payment (standard UPI limit)
  dailyAmountLimit: 100_000,   // ₹ per calendar day (India time), all FinGuard Pay payments together
  dailyCountLimit: 20,         // payments per calendar day
  pinDigits: 6,
  pinMaxAttempts: 3,
  pinLockMinutes: 30,          // shorter than a real bank's lock, so a demo can carry on (the screen says so)
  noteMax: 50,
  topUpMax: 100_000,           // ₹ an administrator may add at once
  balanceCap: 1_000_000,       // ₹ a top-up may not take the balance above this
  bcryptRounds: 10,
});

/** A refused FinGuard Pay request. `status` is the HTTP status; `data.code` tells the screens what happened. */
export class PayError extends Error {
  constructor(status, code, message, data = {}) {
    super(message);
    this.name = 'PayError';
    this.status = status;
    this.data = { code, ...data };
  }
}

// ── small pure helpers (exported for tests) ──────────────────────────────────────────────────────────────

/** ₹ → paise (integer). */
export const toPaise = (rupees) => Math.round((Number(rupees) + Number.EPSILON) * 100);
/** paise → ₹. */
export const toRupees = (paise) => Math.round(paise) / 100;

/** Exactly 6 digits. */
export const PIN_PATTERN = /^\d{6}$/;

/** A PIN that is too easy to guess: one digit repeated (111111) or a straight run (123456, 987654). */
export const isWeakPin = (pin) =>
  /^(\d)\1+$/.test(pin) || '0123456789'.includes(pin) || '9876543210'.includes(pin);

/**
 * The part of a UPI ID before the digits, from the customer's name: lower-case letters and digits, words joined by
 * "." ("Asha  Rao" → "asha.rao"), at most 20 characters; "user" when nothing usable is left.
 */
export const upiHandleFromName = (name) => {
  const slug = String(name ?? '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '.')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 20)
    .replace(/\.+$/, '');
  return slug.length >= 2 ? slug : 'user';
};

/** A customer's UPI ID: handle + 3 digits + "@fgpay" (the digits keep it apart from the demo directory). */
export const makeUpiId = (name, digits = randomInt(100, 1000)) => `${upiHandleFromName(name)}${digits}@${PAY_PROVIDER}`;

/** A 12-digit reference number (simulated UTR), never starting with 0. */
export const newUpiRef = () => `${randomInt(1, 10)}${String(randomInt(0, 100_000_000_000)).padStart(11, '0')}`;

/** Start of today (India time) as a Date. */
export const startOfAppDay = (now = Date.now()) => {
  const { year, month, day } = getZonedParts(now);
  return zonedTimeToUtc(year, month, day);
};

const isLocked = (pin, now) => Boolean(pin?.lockedUntil) && new Date(pin.lockedUntil).getTime() > now;

/** The account as the customer sees it (never the PIN hash, never the balance: that needs the PIN). */
export const accountView = (account, now = Date.now()) => ({
  upiId: account.upiId,
  bankName: account.bankName,
  accountLast4: account.accountLast4,
  pinSet: Boolean(account.pinSet),
  pinLockedUntil: isLocked(account.pin, now) ? new Date(account.pin.lockedUntil) : null,
  simulated: true,
});

/** The `pay` part of a payment as its payer sees it (no internal ids). */
export const publicPay = (pay) => {
  if (!pay?.kind) return null;
  const out = {
    kind: pay.kind,
    note: pay.note ?? '',
    upiRef: pay.upiRef,
    accountLast4: pay.accountLast4,
    toName: pay.toName ?? null,
    verifiedMerchant: Boolean(pay.verifiedMerchant),
    settlement: pay.settlement,
  };
  if (pay.settledAt) out.settledAt = pay.settledAt;
  if (pay.balanceAfter !== undefined && pay.balanceAfter !== null) out.balanceAfter = pay.balanceAfter;
  if (pay.failure) out.failure = pay.failure;
  return out;
};

const bestEffort = async (label, fn) => {
  try {
    return await fn();
  } catch (err) {
    console.error(`[payService] ${label} failed:`, err.message);
    return null;
  }
};

// ── account ──────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The customer's demo account, created with the starting balance on first use. Safe under races: a second
 * creation for the same user finds the first one; a clash of the random UPI ID tries other digits.
 * @param {{ _id: any, name?: string }} user
 */
export const ensureAccount = async (user) => {
  const existing = await BankAccountModel.findOne({ userId: user._id });
  if (existing) return existing;
  const name = user.name ?? (await UserModel.findById(user._id).select('name').lean())?.name;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      return await BankAccountModel.create({
        userId: user._id,
        upiId: makeUpiId(name),
        accountLast4: String(randomInt(0, 10_000)).padStart(4, '0'),
        balancePaise: toPaise(PAY_POLICY.startingBalance),
      });
    } catch (err) {
      if (err?.code !== 11000) throw err;
      const mine = await BankAccountModel.findOne({ userId: user._id });
      if (mine) return mine;            // another request created it first
      // else: the UPI ID was taken — try other digits
    }
  }
  throw new Error('Could not create a FinGuard Pay account (no free UPI ID)');
};

/** Money set aside for this customer's undecided payments, in paise. */
export const reservedPaise = async (userId) => {
  const rows = await TransactionModel.find({ userId, 'pay.settlement': 'RESERVED' }).select('amount').lean();
  return rows.reduce((sum, r) => sum + toPaise(r.amount), 0);
};

/** Today's FinGuard Pay use (payments set aside or sent; refused / stopped ones do not count). */
export const todayUsage = async (userId, now = Date.now()) => {
  const rows = await TransactionModel.find({
    userId,
    'pay.settlement': { $in: ['RESERVED', 'DEBITED'] },
    timestamp: { $gte: startOfAppDay(now) },
  }).select('amount').lean();
  return { count: rows.length, amountPaise: rows.reduce((sum, r) => sum + toPaise(r.amount), 0) };
};

const limitsView = (usage) => ({
  minAmount: PAY_POLICY.minAmount,
  maxAmount: PAY_POLICY.maxAmount,
  dailyAmountLimit: PAY_POLICY.dailyAmountLimit,
  dailyCountLimit: PAY_POLICY.dailyCountLimit,
  usedToday: toRupees(usage.amountPaise),
  paymentsToday: usage.count,
});

/** GET /customer-api/pay/account: the account (created on first use), today's limits and the PIN rules. */
export const getAccount = ({ user, now = Date.now() }) => withUserLock(user._id, async () => {
  const account = await ensureAccount(user);
  await settlePayLocked({ userId: user._id, now });
  const withPin = await BankAccountModel.findById(account._id).select('+pin');
  const usage = await todayUsage(user._id, now);
  return {
    account: accountView(withPin, now),
    limits: limitsView(usage),
    pinRules: { digits: PAY_POLICY.pinDigits, maxAttempts: PAY_POLICY.pinMaxAttempts, lockMinutes: PAY_POLICY.pinLockMinutes },
  };
});

// ── UPI PIN ──────────────────────────────────────────────────────────────────────────────────────────────

const lockedError = (lockedUntil) => new PayError(423, 'PIN_LOCKED',
  `UPI PIN payments are locked after ${PAY_POLICY.pinMaxAttempts} wrong PINs. Try again after ` +
  `${new Date(lockedUntil).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' })}, ` +
  'or reset your PIN with your account password.', { lockedUntil });

/**
 * Check the UPI PIN. MUST run inside withUserLock(userId). A wrong PIN counts; the third locks PIN payments
 * (audited UPI_PIN_LOCKED, customer notified). The right PIN clears the count.
 * @returns {Promise<import('mongoose').Document>} the account (with +pin)
 */
export const verifyPinLocked = async ({ userId, pin, ip, now = Date.now() }) => {
  const account = await BankAccountModel.findOne({ userId }).select('+pin');
  if (!account?.pinSet || !account.pin?.hash) {
    throw new PayError(409, 'PIN_NOT_SET', 'Set your UPI PIN first.');
  }
  if (isLocked(account.pin, now)) throw lockedError(account.pin.lockedUntil);

  const lockExpired = Boolean(account.pin.lockedUntil);           // a lock that has run out starts a fresh count
  const priorFailures = lockExpired ? 0 : (account.pin.failedAttempts ?? 0);

  if (typeof pin === 'string' && PIN_PATTERN.test(pin) && await bcrypt.compare(pin, account.pin.hash)) {
    if (priorFailures > 0 || lockExpired) {
      await BankAccountModel.updateOne({ _id: account._id }, { $set: { 'pin.failedAttempts': 0 }, $unset: { 'pin.lockedUntil': 1 } });
    }
    return account;
  }

  const failures = priorFailures + 1;
  if (failures >= PAY_POLICY.pinMaxAttempts) {
    const lockedUntil = new Date(now + PAY_POLICY.pinLockMinutes * 60 * 1000);
    await BankAccountModel.updateOne({ _id: account._id }, { $set: { 'pin.failedAttempts': failures, 'pin.lockedUntil': lockedUntil } });
    await createAuditLog(userId, 'CUSTOMER', 'UPI_PIN_LOCKED', 'User', String(userId),
      { attempts: failures, lockedUntil, lockMinutes: PAY_POLICY.pinLockMinutes }, ip);
    await bestEffort('PIN lock notification', () => createNotification({
      recipientId: userId, recipientRole: 'CUSTOMER', type: 'PAY_UPDATE',
      title: 'UPI PIN locked',
      message: `A wrong UPI PIN was entered ${failures} times, so PIN payments are locked for ${PAY_POLICY.pinLockMinutes} minutes. ` +
        'If this was not you, reset your UPI PIN and change your password now.',
      relatedEntityId: userId, relatedEntityType: 'USER',
    }));
    throw lockedError(lockedUntil);
  }
  await BankAccountModel.updateOne({ _id: account._id }, { $set: { 'pin.failedAttempts': failures }, $unset: { 'pin.lockedUntil': 1 } });
  const attemptsLeft = PAY_POLICY.pinMaxAttempts - failures;
  throw new PayError(400, 'PIN_INCORRECT',
    `Incorrect UPI PIN. ${attemptsLeft} ${attemptsLeft === 1 ? 'try' : 'tries'} left before PIN payments are locked.`,
    { attemptsLeft });
};

const assertUsablePin = (pin) => {
  if (typeof pin !== 'string' || !PIN_PATTERN.test(pin)) throw new PayError(400, 'PIN_FORMAT', 'The UPI PIN must be exactly 6 digits.');
  if (isWeakPin(pin)) throw new PayError(400, 'PIN_TOO_SIMPLE', 'Choose a PIN that is harder to guess (not 111111 or 123456).');
};

const storePin = async (accountId, pin, now) => {
  const hash = await bcrypt.hash(pin, PAY_POLICY.bcryptRounds);
  await BankAccountModel.updateOne(
    { _id: accountId },
    { $set: { pin: { hash, setAt: new Date(now), failedAttempts: 0 }, pinSet: true } }
  );
};

/**
 * PUT /customer-api/pay/pin: choose the UPI PIN (first time) or change it (the current PIN is required and counts
 * as an attempt). Audited; a change is also notified, so a customer learns at once if someone else changed it.
 */
export const setPin = ({ user, newPin, currentPin, ip, now = Date.now() }) => withUserLock(user._id, async () => {
  const account = await ensureAccount(user);
  assertUsablePin(newPin);
  const changing = Boolean(account.pinSet);
  if (changing) {
    // A missing current PIN is a form mistake, not a guess: it is refused without counting as a wrong PIN.
    if (!currentPin) throw new PayError(400, 'CURRENT_PIN_REQUIRED', 'Enter your current UPI PIN to change it.');
    await verifyPinLocked({ userId: user._id, pin: currentPin, ip, now });
    if (currentPin === newPin) throw new PayError(400, 'PIN_SAME', 'The new UPI PIN must be different from the current one.');
  }
  await storePin(account._id, newPin, now);
  await createAuditLog(user._id, 'CUSTOMER', changing ? 'UPI_PIN_CHANGED' : 'UPI_PIN_SET', 'User', String(user._id), {}, ip);
  if (changing) {
    await bestEffort('PIN change notification', () => createNotification({
      recipientId: user._id, recipientRole: 'CUSTOMER', type: 'PAY_UPDATE',
      title: 'UPI PIN changed',
      message: 'Your UPI PIN was changed. If this was not you, reset your UPI PIN and change your password now.',
      relatedEntityId: user._id, relatedEntityType: 'USER',
    }));
  }
  return { changed: changing };
});

/**
 * POST /customer-api/pay/pin/reset: "forgot my UPI PIN". The login password stands in for the debit-card + OTP
 * check of a real bank. Clears a PIN lock. Audited and notified.
 */
export const resetPin = ({ user, password, newPin, ip, now = Date.now() }) => withUserLock(user._id, async () => {
  const account = await ensureAccount(user);
  assertUsablePin(newPin);
  const withPassword = await UserModel.findById(user._id).select('+password');
  if (!withPassword || typeof password !== 'string' || !await bcrypt.compare(password, withPassword.password)) {
    throw new PayError(400, 'PASSWORD_INCORRECT', 'That is not your account password.');
  }
  const before = await BankAccountModel.findById(account._id).select('+pin').lean();
  const wasLocked = isLocked(before?.pin, now);
  await storePin(account._id, newPin, now);
  await createAuditLog(user._id, 'CUSTOMER', 'UPI_PIN_RESET', 'User', String(user._id), { wasLocked, hadPin: Boolean(before?.pinSet) }, ip);
  await bestEffort('PIN reset notification', () => createNotification({
    recipientId: user._id, recipientRole: 'CUSTOMER', type: 'PAY_UPDATE',
    title: 'UPI PIN reset',
    message: 'Your UPI PIN was reset with your account password. If this was not you, change your password now.',
    relatedEntityId: user._id, relatedEntityType: 'USER',
  }));
  return { reset: true };
});

/** POST /customer-api/pay/balance: the balance, after the UPI PIN (like "Check balance" in a UPI app). */
export const checkBalance = ({ user, pin, ip, now = Date.now() }) => withUserLock(user._id, async () => {
  await ensureAccount(user);
  await settlePayLocked({ userId: user._id, now });
  const account = await verifyPinLocked({ userId: user._id, pin, ip, now });
  const reserved = await reservedPaise(user._id);
  return {
    balance: toRupees(account.balancePaise),
    reserved: toRupees(reserved),
    available: toRupees(Math.max(0, account.balancePaise - reserved)),
  };
});

// ── payees ───────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Who a UPI ID belongs to (the simulated "verify address" step). Read-only.
 * @returns {Promise<{ upiId: string, found: boolean, self?: boolean, kind: 'PERSON'|'MERCHANT', name: string|null,
 *   verifiedMerchant: boolean, category?: string, onFinGuard: boolean, userId?: any }>}
 *   `userId` is internal (the payee customer) and is removed before anything is sent to a browser.
 */
export const lookupPayee = async ({ user, upiId }) => {
  const id = normalizeVpa(upiId);
  const own = await BankAccountModel.findOne({ userId: user._id }).select('upiId').lean();
  if (own?.upiId === id) return { upiId: id, found: true, self: true, kind: 'PERSON', name: null, verifiedMerchant: false, onFinGuard: true };

  const listed = findInDirectory(id);
  if (listed) {
    return { upiId: id, found: true, kind: listed.kind, name: listed.name, verifiedMerchant: Boolean(listed.verifiedMerchant),
      ...(listed.category ? { category: listed.category } : {}), onFinGuard: false };
  }
  const account = await BankAccountModel.findOne({ upiId: id }).select('userId').lean();
  if (account) {
    const owner = await UserModel.findById(account.userId).select('name').lean();
    return { upiId: id, found: true, kind: 'PERSON', name: owner?.name ?? null, verifiedMerchant: false, onFinGuard: true, userId: account.userId };
  }
  return { upiId: id, found: false, kind: 'PERSON', name: null, verifiedMerchant: false, onFinGuard: false };
};

/** A payee as the browser may see it. */
export const publicPayee = ({ userId: _internal, ...rest }) => rest;

/** GET /customer-api/pay/contacts: the demo directory (people, then merchants). */
export const getDirectory = () => directoryEntries();

// ── paying ───────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The FinGuard Pay checks of one payment, BEFORE it is scored. MUST run inside withUserLock(user._id)
 * (processTransaction calls it there). Throws PayError when the payment must not be made; nothing is stored then.
 * @param {{ user: object, payee: object, note?: string, pin: string, amount: number, ip?: string, now?: number }} args
 * @returns {Promise<object>} the `pay` fields of the payment (without `settlement`)
 */
export const preparePayLocked = async ({ user, payee, note = '', pin, amount, ip, now = Date.now() }) => {
  if (payee.self) throw new PayError(400, 'SELF_PAYMENT', 'You cannot pay your own UPI ID.');
  await ensureAccount(user);
  const account = await verifyPinLocked({ userId: user._id, pin, ip, now });

  const amountPaise = toPaise(amount);
  const usage = await todayUsage(user._id, now);
  if (usage.count >= PAY_POLICY.dailyCountLimit) {
    throw new PayError(409, 'DAILY_COUNT_LIMIT',
      `You have reached today's limit of ${PAY_POLICY.dailyCountLimit} UPI payments. You can pay again tomorrow.`,
      { limits: limitsView(usage) });
  }
  if (usage.amountPaise + amountPaise > toPaise(PAY_POLICY.dailyAmountLimit)) {
    const left = Math.max(0, toPaise(PAY_POLICY.dailyAmountLimit) - usage.amountPaise);
    throw new PayError(409, 'DAILY_AMOUNT_LIMIT',
      `This would pass today's UPI limit of ₹${formatRupees(PAY_POLICY.dailyAmountLimit)}. You can still pay up to ₹${formatRupees(toRupees(left))} today.`,
      { limits: limitsView(usage), remainingToday: toRupees(left) });
  }
  const available = account.balancePaise - await reservedPaise(user._id);
  if (amountPaise > available) {
    throw new PayError(409, 'INSUFFICIENT_BALANCE', 'Not enough balance in your account for this payment.');
  }

  const fromName = user.name ?? (await UserModel.findById(user._id).select('name').lean())?.name ?? 'FinGuard customer';
  return {
    kind: payee.kind,
    note: String(note ?? '').trim().slice(0, PAY_POLICY.noteMax),
    upiRef: newUpiRef(),
    accountLast4: account.accountLast4,
    fromUpiId: account.upiId,
    fromName,
    ...(payee.name ? { toName: payee.name } : {}),
    ...(payee.userId ? { toUserId: payee.userId } : {}),
    ...(payee.verifiedMerchant ? { verifiedMerchant: true } : {}),
  };
};

/** The settlement a payment starts with: a blocked one never takes money; anything else is set aside first. */
export const initialSettlement = (status) => (status === 'BLOCKED' ? 'NOT_DEBITED' : 'RESERVED');

/** Take the money of one approved payment. MUST run inside withUserLock(payer). */
const debitLocked = async (txn, now) => {
  const claimed = await TransactionModel.updateOne(
    { _id: txn._id, status: 'APPROVED', 'pay.settlement': 'RESERVED' },
    { $set: { 'pay.settlement': 'DEBITED', 'pay.settledAt': new Date(now) } }
  );
  if (!claimed.modifiedCount) return false;              // settled by someone else meanwhile

  const amountPaise = toPaise(txn.amount);
  let account;
  try {
    account = await BankAccountModel.findOneAndUpdate(
      { userId: txn.userId, balancePaise: { $gte: amountPaise } },
      { $inc: { balancePaise: -amountPaise } },
      { returnDocument: 'after' }
    );
  } catch (err) {
    // put the claim back, so the next settle tries again
    await TransactionModel.updateOne({ _id: txn._id, 'pay.settlement': 'DEBITED' },
      { $set: { 'pay.settlement': 'RESERVED' }, $unset: { 'pay.settledAt': 1 } }).catch(() => {});
    throw err;
  }

  if (!account) {
    // Only possible after an administrator lowered the balance while the money was set aside.
    await TransactionModel.updateOne({ _id: txn._id }, { $set: { 'pay.settlement': 'NOT_DEBITED', 'pay.failure': 'INSUFFICIENT_BALANCE' } });
    await bestEffort('not-sent notification', () => createNotification({
      recipientId: txn.userId, recipientRole: 'CUSTOMER', type: 'PAY_UPDATE',
      title: 'Payment not sent',
      message: `Your payment ${txn.publicId} of ₹${formatRupees(txn.amount)} to ${txn.merchantName} was approved, but your balance was too low, so no money was sent. You can pay again.`,
      relatedEntityId: txn._id, relatedEntityType: 'TRANSACTION',
    }));
    return true;
  }

  await TransactionModel.updateOne({ _id: txn._id }, { $set: { 'pay.balanceAfter': toRupees(account.balancePaise) } });

  if (txn.pay?.toUserId) {
    // Another customer: credit their demo account (an atomic add needs no lock) and tell them.
    const credited = await bestEffort('credit to the payee', () =>
      BankAccountModel.updateOne({ userId: txn.pay.toUserId }, { $inc: { balancePaise: amountPaise } }));
    if (credited?.modifiedCount) {
      const note = txn.pay.note ? ` Note: "${txn.pay.note}".` : '';
      await bestEffort('money-received notification', () => createNotification({
        recipientId: txn.pay.toUserId, recipientRole: 'CUSTOMER', type: 'PAY_UPDATE',
        title: `₹${formatRupees(txn.amount)} received`,
        message: `${txn.pay.fromName} (${txn.pay.fromUpiId}) sent you ₹${formatRupees(txn.amount)}.${note} UPI reference ${txn.pay.upiRef}.`,
        relatedEntityId: txn.pay.toUserId, relatedEntityType: 'USER',
      }));
    }
  }
  return true;
};

/**
 * Bring every FinGuard Pay payment of this customer in line with its status (see the file header). MUST run inside
 * withUserLock(userId). Idempotent. @returns {Promise<number>} how many payments changed
 */
export const settlePayLocked = async ({ userId, now = Date.now() }) => {
  const due = await TransactionModel.find({
    userId,
    'pay.settlement': 'RESERVED',
    status: { $nin: ['PENDING_STEP_UP', 'HELD'] },
  }).select('_id publicId userId amount status merchantName pay').sort({ timestamp: 1 }).lean();

  let changed = 0;
  for (const txn of due) {
    if (txn.status === 'APPROVED') {
      if (await debitLocked(txn, now)) changed += 1;
    } else {
      const released = await TransactionModel.updateOne(
        { _id: txn._id, 'pay.settlement': 'RESERVED', status: { $nin: ['APPROVED', 'PENDING_STEP_UP', 'HELD'] } },
        { $set: { 'pay.settlement': 'NOT_DEBITED', 'pay.settledAt': new Date(now) } }
      );
      changed += released.modifiedCount;
    }
  }
  return changed;
};

/** settlePayLocked for callers outside the customer's lock. */
export const settlePay = ({ userId, now = Date.now() }) => withUserLock(userId, () => settlePayLocked({ userId, now }));

// ── activity ─────────────────────────────────────────────────────────────────────────────────────────────

/** One row of the FinGuard Pay activity list, as the given customer sees it. */
export const activityItem = (txn, viewerId) => {
  if (String(txn.userId) === String(viewerId)) {
    return {
      direction: 'SENT',
      id: txn._id,
      publicId: txn.publicId,
      amount: txn.amount,
      toName: txn.pay?.toName ?? null,
      toUpiId: txn.payee?.vpa ?? null,
      kind: txn.pay?.kind,
      verifiedMerchant: Boolean(txn.pay?.verifiedMerchant),
      note: txn.pay?.note ?? '',
      upiRef: txn.pay?.upiRef,
      status: txn.status,
      settlement: txn.pay?.settlement,
      ...(txn.pay?.failure ? { failure: txn.pay.failure } : {}),
      timestamp: txn.timestamp,
    };
  }
  // Money received: only what any UPI app shows the receiver (who, how much, note, reference) — never the payer's
  // fraud score, device or payment id.
  return {
    direction: 'RECEIVED',
    amount: txn.amount,
    fromName: txn.pay?.fromName ?? null,
    fromUpiId: txn.pay?.fromUpiId ?? null,
    note: txn.pay?.note ?? '',
    upiRef: txn.pay?.upiRef,
    timestamp: txn.pay?.settledAt ?? txn.timestamp,
  };
};

/** The customer's FinGuard Pay payments, sent and received, newest first. */
export const getActivity = async ({ userId, skip = 0, limit = 20, now = Date.now() }) => {
  await settlePay({ userId, now });
  const filter = { $or: [
    { userId, pay: { $exists: true } },
    { 'pay.toUserId': userId, 'pay.settlement': 'DEBITED' },
  ] };
  const [rows, total] = await Promise.all([
    TransactionModel.find(filter)
      .sort({ timestamp: -1, _id: -1 })
      .skip(skip)
      .limit(limit)
      .select('publicId userId amount status timestamp payee pay')
      .lean(),
    TransactionModel.countDocuments(filter),
  ]);
  return { items: rows.map((r) => activityItem(r, userId)), total };
};

/** "Pay again": the customer's most recent payees with a sent payment, newest first (max `limit`). */
export const getRecentPayees = async ({ userId, limit = 8 }) => {
  const rows = await TransactionModel.find({ userId, 'pay.settlement': 'DEBITED', 'payee.vpa': { $exists: true } })
    .sort({ timestamp: -1 })
    .limit(200)
    .select('payee.vpa pay.toName pay.kind pay.verifiedMerchant timestamp')
    .lean();
  const byUpi = new Map();
  for (const r of rows) {
    const upiId = r.payee.vpa;
    const seen = byUpi.get(upiId);
    if (seen) { seen.payments += 1; continue; }
    if (byUpi.size >= limit) continue;
    byUpi.set(upiId, {
      upiId, name: r.pay?.toName ?? null, kind: r.pay?.kind ?? 'PERSON',
      verifiedMerchant: Boolean(r.pay?.verifiedMerchant), lastPaidAt: r.timestamp, payments: 1,
    });
  }
  return [...byUpi.values()];
};

// ── administrators ───────────────────────────────────────────────────────────────────────────────────────

/** GET /admin-api/users/:id/demo-account: a customer's demo account (no PIN details beyond set / locked). */
export const getDemoAccountForAdmin = async (userId, now = Date.now()) => {
  const account = await BankAccountModel.findOne({ userId }).select('+pin').lean();
  if (!account) return { exists: false, startingBalance: PAY_POLICY.startingBalance };
  const reserved = await reservedPaise(userId);
  return {
    exists: true,
    upiId: account.upiId,
    accountLast4: account.accountLast4,
    balance: toRupees(account.balancePaise),
    reserved: toRupees(reserved),
    available: toRupees(Math.max(0, account.balancePaise - reserved)),
    pinSet: Boolean(account.pinSet),
    pinLocked: isLocked(account.pin, now),
    startingBalance: PAY_POLICY.startingBalance,
  };
};

/**
 * POST /admin-api/users/:id/demo-balance: RESET the demo balance to the starting balance, or TOP_UP by an amount.
 * Only for customers. Runs in the customer's lock. Audited; the customer is notified.
 */
export const changeDemoBalance = async ({ admin, target, action, amount, ip }) => withUserLock(target._id, async () => {
  const account = await ensureAccount(target);
  const before = account.balancePaise;
  const resetting = action === 'RESET';
  let updated;
  if (resetting) {
    updated = await BankAccountModel.findOneAndUpdate({ _id: account._id },
      { $set: { balancePaise: toPaise(PAY_POLICY.startingBalance) } }, { returnDocument: 'after' });
  } else {
    const addPaise = toPaise(amount);
    updated = await BankAccountModel.findOneAndUpdate(
      { _id: account._id, balancePaise: { $lte: toPaise(PAY_POLICY.balanceCap) - addPaise } },
      { $inc: { balancePaise: addPaise } }, { returnDocument: 'after' });
    if (!updated) {
      throw new PayError(409, 'BALANCE_CAP',
        `A top-up may not take a demo balance above ₹${formatRupees(PAY_POLICY.balanceCap)}.`);
    }
  }
  const previousBalance = toRupees(before);
  const newBalance = toRupees(updated.balancePaise);
  await createAuditLog(admin._id, 'ADMIN', resetting ? 'DEMO_BALANCE_RESET' : 'DEMO_BALANCE_TOPPED_UP', 'User',
    String(target._id), { targetEmail: target.email, previousBalance, newBalance }, ip);
  await bestEffort('balance-change notification', () => createNotification({
    recipientId: target._id, recipientRole: 'CUSTOMER', type: 'PAY_UPDATE',
    title: resetting ? 'Demo balance reset' : 'Demo money added',
    message: resetting
      ? `An administrator reset your FinGuard Pay demo balance to ₹${formatRupees(newBalance)}.`
      : `An administrator added ₹${formatRupees(toRupees(updated.balancePaise - before))} of demo money to your FinGuard Pay account.`,
    relatedEntityId: target._id, relatedEntityType: 'USER',
  }));
  return { previousBalance, balance: newBalance };
});
