/**
 * @file routes/PayAPI.js
 * @description TEJAS Pay-1: FinGuard Pay, the app-style UPI payments of the customer screens (all SIMULATED: demo
 *   bank account, UPI PIN, limits, reference numbers; no real money). Mounted by routes/CustomerAPI.js at
 *   /customer-api/pay, so every route here is for logged-in CUSTOMERS only (that router's RBAC runs first).
 *   The logic is in services/payService.js; a payment itself goes through transactionService.processTransaction.
 *
 *   GET  /customer-api/pay/account        → { account, limits, pinRules }   (creates the demo account on first use)
 *   PUT  /customer-api/pay/pin            { newPin, currentPin? }          → set (first time) or change the UPI PIN
 *   POST /customer-api/pay/pin/reset      { password, newPin }             → "forgot PIN" (account password)
 *   POST /customer-api/pay/balance        { pin }                          → { balance, reserved, available }
 *   GET  /customer-api/pay/lookup?upiId=  → who the UPI ID belongs to (registered name, merchant or person)
 *   GET  /customer-api/pay/contacts       → the demo directory (people, then merchants)
 *   GET  /customer-api/pay/recent         → "Pay again": recent payees
 *   GET  /customer-api/pay/activity       → sent and received FinGuard Pay payments (paginated)
 *   POST /customer-api/pay                { upiId, amount, note?, pin, deviceId, location } (+ Idempotency-Key)
 *        → 201 the payment (same shape as POST /customer-api/transactions, plus `pay`); 200 + replayed on a retry
 *   Refusals carry data.code: PIN_NOT_SET, PIN_INCORRECT (attemptsLeft), PIN_LOCKED (lockedUntil), PIN_FORMAT,
 *   PIN_TOO_SIMPLE, PIN_SAME, PASSWORD_INCORRECT, SELF_PAYMENT, DAILY_COUNT_LIMIT, DAILY_AMOUNT_LIMIT,
 *   INSUFFICIENT_BALANCE, and PAYMENT_METHOD_FROZEN (TEJAS D4, UPI frozen).
 */
import express from 'express';
import validate from '../middleware/validate.js';
import asyncHandler from '../middleware/asyncHandler.js';
import { transactionLimiter, payPinLimiter, payLookupLimiter } from '../middleware/rateLimiter.js';
import {
  payLookupRules, paySetPinRules, payResetPinRules, payBalanceRules, payRules,
} from '../validators/transactionValidators.js';
import { parsePagination, buildPagination } from '../utils/pagination.js';
import { P2P_CATEGORY } from '../utils/payDirectory.js';
import {
  getAccount, setPin, resetPin, checkBalance, lookupPayee, publicPayee, getDirectory, getRecentPayees, getActivity,
  PayError,
} from '../services/payService.js';
import { processTransaction, buildTransactionResponse } from '../services/transactionService.js';
import { PaymentMethodFrozenError } from '../services/paymentControlService.js';
import { expireDueStepUps } from '../services/stepUpService.js';

const router = express.Router();

/** A refused FinGuard Pay request (or a frozen UPI): its status, message and code. Anything else is rethrown. */
const sendRefusal = (res, err) => {
  if (err instanceof PayError || err instanceof PaymentMethodFrozenError) {
    return res.status(err.status).json({ success: false, message: err.message, data: err.data });
  }
  throw err;
};

router.get(
  '/account',
  asyncHandler(async (req, res) => {
    res.status(200).json({ success: true, data: await getAccount({ user: req.user }) });
  })
);

router.put(
  '/pin',
  payPinLimiter,
  paySetPinRules,
  validate,
  asyncHandler(async (req, res) => {
    try {
      const { changed } = await setPin({ user: req.user, newPin: req.body.newPin, currentPin: req.body.currentPin, ip: req.ip });
      res.status(200).json({ success: true, message: changed ? 'Your UPI PIN was changed.' : 'Your UPI PIN is set.', data: { changed } });
    } catch (err) {
      sendRefusal(res, err);
    }
  })
);

router.post(
  '/pin/reset',
  payPinLimiter,
  payResetPinRules,
  validate,
  asyncHandler(async (req, res) => {
    try {
      await resetPin({ user: req.user, password: req.body.password, newPin: req.body.newPin, ip: req.ip });
      res.status(200).json({ success: true, message: 'Your new UPI PIN is set.', data: { reset: true } });
    } catch (err) {
      sendRefusal(res, err);
    }
  })
);

router.post(
  '/balance',
  payPinLimiter,
  payBalanceRules,
  validate,
  asyncHandler(async (req, res) => {
    try {
      res.status(200).json({ success: true, data: await checkBalance({ user: req.user, pin: req.body.pin, ip: req.ip }) });
    } catch (err) {
      sendRefusal(res, err);
    }
  })
);

router.get(
  '/lookup',
  payLookupLimiter,
  payLookupRules,
  validate,
  asyncHandler(async (req, res) => {
    res.status(200).json({ success: true, data: publicPayee(await lookupPayee({ user: req.user, upiId: req.query.upiId })) });
  })
);

router.get(
  '/contacts',
  (req, res) => {
    res.status(200).json({ success: true, data: getDirectory() });
  }
);

router.get(
  '/recent',
  asyncHandler(async (req, res) => {
    res.status(200).json({ success: true, data: await getRecentPayees({ userId: req.user._id }) });
  })
);

router.get(
  '/activity',
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query, 20);
    await expireDueStepUps({ userId: req.user._id }); // a timed-out security check never shows as waiting
    const { items, total } = await getActivity({ userId: req.user._id, skip, limit: Number(limit) });
    res.status(200).json({ success: true, data: items, pagination: buildPagination(page, limit, total) });
  })
);

router.post(
  '/',
  transactionLimiter,
  payRules,
  validate,
  asyncHandler(async (req, res) => {
    const { upiId, amount, note, pin, deviceId, location } = req.body;
    const payee = await lookupPayee({ user: req.user, upiId });
    if (payee.self) {
      return res.status(400).json({ success: false, message: 'You cannot pay your own UPI ID.', data: { code: 'SELF_PAYMENT' } });
    }

    let result;
    try {
      result = await processTransaction({
        user: req.user,
        payload: {
          amount,
          merchantName: payee.name ?? payee.upiId,                  // the registered name (or the UPI ID when unknown)
          merchantCategory: payee.category ?? P2P_CATEGORY,          // a person: person-to-person transfer
          paymentMethod: 'UPI',
          payeeVpa: payee.upiId,
          deviceId,
          location,
          idempotencyKey: req.get('Idempotency-Key') || undefined,
        },
        context: { ip: req.ip },
        pay: { payee, note, pin },
      });
    } catch (err) {
      return sendRefusal(res, err);
    }
    const { transaction, alert, replayed } = result;
    res.status(replayed ? 200 : 201).json({
      success: true,
      message: 'Payment submitted.',
      data: buildTransactionResponse(transaction, alert),
      ...(replayed ? { replayed: true } : {}),
    });
  })
);

export default router;
