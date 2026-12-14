/**
 * @file services/paymentControlService.js
 * @description TEJAS D4: the customer's "kill switch" — freeze or unfreeze each payment method (UPI, card, net
 *   banking, wallet) instantly. It mirrors the payments "switch off" facility RBI said it is considering.
 *
 *   • A frozen method is stored on the user (User.paymentFreezes: { method, frozenAt }).
 *   • A payment with a frozen method is refused BEFORE it is scored and is never stored
 *     (transactionService.processTransaction → PaymentMethodFrozenError, HTTP 409, code PAYMENT_METHOD_FROZEN);
 *     the refusal is audited (PAYMENT_REFUSED_FROZEN) so it can be counted.
 *   • Freezing also cancels that method's payments still waiting for a security code (TEJAS D3).
 *   • Every change is audited (PAYMENT_METHOD_FROZEN / _UNFROZEN) and the customer gets a notification, like a bank's
 *     "your card was blocked" message: if someone else did it, they learn about it at once.
 *   • Changes run in the customer's lock (utils/userLock.js), the same lock a payment holds, so a payment and a freeze
 *     never interleave. Freezing an already frozen method (or unfreezing an active one) changes nothing.
 *   The admin demo generator never freezes anything; nothing here changes a trust score.
 */
import UserModel from '../models/UserModel.js';
import createAuditLog from '../utils/createAuditLog.js';
import createNotification from '../utils/createNotification.js';
import { withUserLock } from '../utils/userLock.js';
import { PAYMENT_METHODS } from '../utils/enums.js';
import { cancelPendingForMethodLocked } from './stepUpService.js';

/** How a payment method is named in messages. */
export const METHOD_NAMES = Object.freeze({ UPI: 'UPI', CARD: 'Card', NET_BANKING: 'Net banking', WALLET: 'Wallet' });

export class PaymentMethodFrozenError extends Error {
  /** @param {string} method @param {Date|undefined} frozenAt */
  constructor(method, frozenAt) {
    super(`${METHOD_NAMES[method] ?? method} payments are frozen on your account. Unfreeze ${METHOD_NAMES[method] ?? method} in Payment controls on your dashboard to pay with it.`);
    this.name = 'PaymentMethodFrozenError';
    this.status = 409;
    this.data = { code: 'PAYMENT_METHOD_FROZEN', paymentMethod: method, frozenAt: frozenAt ?? null };
  }
}

/**
 * Every payment method with its state, in PAYMENT_METHODS order. Pure.
 * @param {{ paymentFreezes?: Array<{ method: string, frozenAt: Date }> }|null} user
 * @returns {Array<{ method: string, name: string, frozen: boolean, frozenAt: Date|null }>}
 */
export const paymentControlsView = (user) => {
  const byMethod = new Map((user?.paymentFreezes ?? []).map((f) => [f.method, f.frozenAt]));
  return PAYMENT_METHODS.map((method) => ({
    method,
    name: METHOD_NAMES[method],
    frozen: byMethod.has(method),
    frozenAt: byMethod.get(method) ?? null,
  }));
};

/** The freeze of `method` on this user, or null. Pure. */
export const freezeOf = (user, method) => (user?.paymentFreezes ?? []).find((f) => f.method === method) ?? null;

/** The current controls of a customer (fresh from the database). */
export const getPaymentControls = async (userId) => {
  const user = await UserModel.findById(userId).select('paymentFreezes').lean();
  return paymentControlsView(user);
};

/**
 * Inside the customer's lock (processTransaction): refuse a payment whose method is frozen. The refusal is audited
 * (best effort) and thrown as PaymentMethodFrozenError; nothing is stored.
 */
export const assertMethodNotFrozenLocked = async ({ userId, paymentMethod, amount, merchantName, ip }) => {
  const user = await UserModel.findById(userId).select('paymentFreezes').lean();
  const freeze = freezeOf(user, paymentMethod);
  if (!freeze) return;
  await createAuditLog(userId, 'CUSTOMER', 'PAYMENT_REFUSED_FROZEN', 'User', String(userId), {
    paymentMethod, amount, merchantName, frozenAt: freeze.frozenAt,
  }, ip);
  throw new PaymentMethodFrozenError(paymentMethod, freeze.frozenAt);
};

/**
 * Freeze or unfreeze one method of the customer.
 * @param {{ user: { _id: any }, method: string, frozen: boolean, ip?: string, now?: number }} args
 * @returns {Promise<{ controls: object[], changed: boolean, cancelledPayments: number }>}
 */
export const setPaymentFreeze = ({ user, method, frozen, ip, now = Date.now() }) => withUserLock(user._id, async () => {
  const userId = user._id;
  const result = frozen
    ? await UserModel.updateOne(
      { _id: userId, 'paymentFreezes.method': { $ne: method } },
      { $push: { paymentFreezes: { method, frozenAt: new Date(now) } } },
      { runValidators: true },
    )
    : await UserModel.updateOne({ _id: userId, 'paymentFreezes.method': method }, { $pull: { paymentFreezes: { method } } });
  const changed = result.modifiedCount > 0;

  let cancelledPayments = 0;
  if (changed) {
    if (frozen) cancelledPayments = await cancelPendingForMethodLocked({ userId, method, ip });
    const name = METHOD_NAMES[method];
    // The action literals stay inline: a test checks every createAuditLog action against AUDIT_ACTIONS.
    await createAuditLog(userId, 'CUSTOMER', frozen ? 'PAYMENT_METHOD_FROZEN' : 'PAYMENT_METHOD_UNFROZEN', 'User', String(userId), {
      paymentMethod: method, ...(frozen ? { cancelledPayments } : {}),
    }, ip);
    try {
      await createNotification({
        recipientId: userId,
        recipientRole: 'CUSTOMER',
        type: 'PAYMENT_CONTROL',
        title: frozen ? `${name} payments frozen` : `${name} payments allowed again`,
        message: frozen
          ? `${name} payments are now frozen on your account; no ${name} payment can be made until you unfreeze it.` +
            `${cancelledPayments ? ` ${cancelledPayments} payment${cancelledPayments === 1 ? '' : 's'} waiting for a security code ${cancelledPayments === 1 ? 'was' : 'were'} cancelled.` : ''}` +
            ' If you did not do this, change your password now.'
          : `${name} payments are allowed again on your account. If you did not do this, freeze ${name} again and change your password.`,
        relatedEntityId: userId,
        relatedEntityType: 'USER',
      });
    } catch (err) {
      console.error('[paymentControl] notification failed (the change is saved):', err.message);
    }
  }
  return { controls: await getPaymentControls(userId), changed, cancelledPayments };
});
