// tests/tejas.paymentControls.units.test.js — TEJAS D4 without a database: the controls view, the refusal error, the
// Model Insights figures, the validator, the schema and the registered names.
import { describe, expect, it } from '@jest/globals';
import { validationResult } from 'express-validator';
import {
  METHOD_NAMES, PaymentMethodFrozenError, paymentControlsView, freezeOf,
} from '../services/paymentControlService.js';
import { paymentControlSummary } from '../services/modelInsightsService.js';
import { paymentControlRules } from '../validators/transactionValidators.js';
import { paymentControlLimiter } from '../middleware/rateLimiter.js';
import UserModel from '../models/UserModel.js';
import NotificationModel from '../models/NotificationModel.js';
import { AUDIT_ACTIONS, NOTIFICATION_TYPES, PAYMENT_METHODS } from '../utils/enums.js';

describe('names and lists', () => {
  it('every payment method has a readable name', () => {
    expect(Object.keys(METHOD_NAMES)).toEqual([...PAYMENT_METHODS]);
    expect(METHOD_NAMES.NET_BANKING).toBe('Net banking');
  });
  it('audit actions, the notification type and the USER link are registered; the switch has its own limiter', () => {
    for (const a of ['PAYMENT_METHOD_FROZEN', 'PAYMENT_METHOD_UNFROZEN', 'PAYMENT_REFUSED_FROZEN']) expect(AUDIT_ACTIONS).toContain(a);
    expect(NOTIFICATION_TYPES).toContain('PAYMENT_CONTROL');
    expect(NotificationModel.schema.path('type').enumValues).toContain('PAYMENT_CONTROL');
    expect(NotificationModel.schema.path('relatedEntityType').enumValues).toContain('USER');
    expect(typeof paymentControlLimiter).toBe('function');
  });
});

describe('the controls view', () => {
  const at = new Date('2026-12-14T08:00:00Z');
  it('lists every method in order, frozen ones with their time', () => {
    expect(paymentControlsView({ paymentFreezes: [{ method: 'CARD', frozenAt: at }] })).toEqual([
      { method: 'UPI', name: 'UPI', frozen: false, frozenAt: null },
      { method: 'CARD', name: 'Card', frozen: true, frozenAt: at },
      { method: 'NET_BANKING', name: 'Net banking', frozen: false, frozenAt: null },
      { method: 'WALLET', name: 'Wallet', frozen: false, frozenAt: null },
    ]);
  });
  it('a user without freezes (or none at all) has every method active', () => {
    expect(paymentControlsView({}).every((c) => !c.frozen)).toBe(true);
    expect(paymentControlsView(null)).toHaveLength(4);
  });
  it('freezeOf finds one method', () => {
    const user = { paymentFreezes: [{ method: 'UPI', frozenAt: at }] };
    expect(freezeOf(user, 'UPI')).toEqual({ method: 'UPI', frozenAt: at });
    expect(freezeOf(user, 'CARD')).toBeNull();
    expect(freezeOf(undefined, 'UPI')).toBeNull();
  });
});

describe('the refusal', () => {
  it('is a 409 with a code, the method and when it was frozen, and tells how to unfreeze', () => {
    const at = new Date('2026-12-14T08:00:00Z');
    const err = new PaymentMethodFrozenError('NET_BANKING', at);
    expect(err).toBeInstanceOf(Error);
    expect(err.status).toBe(409);
    expect(err.data).toEqual({ code: 'PAYMENT_METHOD_FROZEN', paymentMethod: 'NET_BANKING', frozenAt: at });
    expect(err.message).toBe('Net banking payments are frozen on your account. Unfreeze Net banking in Payment controls on your dashboard to pay with it.');
    expect(new PaymentMethodFrozenError('UPI').data.frozenAt).toBeNull();
  });
});

describe('Model Insights: paymentControlSummary', () => {
  it('counts current freezes by method and the window\'s actions', () => {
    expect(paymentControlSummary(
      [{ method: 'UPI', count: 3 }, { method: 'WALLET', count: 1 }],
      3,
      [{ action: 'PAYMENT_METHOD_FROZEN', count: 5 }, { action: 'PAYMENT_REFUSED_FROZEN', count: 2 }],
    )).toEqual({
      customersWithFreeze: 3,
      frozenNow: { UPI: 3, CARD: 0, NET_BANKING: 0, WALLET: 1 },
      inWindow: { frozen: 5, unfrozen: 0, refused: 2 },
    });
    expect(paymentControlSummary([], 0, [])).toEqual({
      customersWithFreeze: 0, frozenNow: { UPI: 0, CARD: 0, NET_BANKING: 0, WALLET: 0 }, inWindow: { frozen: 0, unfrozen: 0, refused: 0 },
    });
  });
});

describe('validator', () => {
  const run = async (method, body) => {
    const req = { params: { method }, body };
    for (const rule of paymentControlRules) await rule.run(req);
    return validationResult(req).array().map((e) => e.msg);
  };
  it('a known method and a real boolean', async () => {
    expect(await run('UPI', { frozen: true })).toEqual([]);
    expect(await run('WALLET', { frozen: false })).toEqual([]);
    expect(await run('CASH', { frozen: true })).toEqual(['Payment method must be one of UPI, CARD, NET_BANKING, WALLET']);
    for (const frozen of ['true', 'yes', 1, null, undefined]) {
      expect(await run('UPI', { frozen })).toEqual(['frozen must be true or false']);
    }
  });
});

describe('schema', () => {
  const user = (paymentFreezes) => new UserModel({ name: 'Asha', email: 'asha@test.com', password: 'Password123!', role: 'CUSTOMER', paymentFreezes });
  it('starts with no freezes; accepts known methods; refuses unknown ones and a missing time', async () => {
    expect(user(undefined).paymentFreezes.toObject()).toEqual([]);
    await expect(user([{ method: 'UPI', frozenAt: new Date() }]).validate()).resolves.toBeUndefined();
    await expect(user([{ method: 'CASH', frozenAt: new Date() }]).validate()).rejects.toThrow();
    await expect(user([{ method: 'UPI' }]).validate()).rejects.toThrow();
  });
});
