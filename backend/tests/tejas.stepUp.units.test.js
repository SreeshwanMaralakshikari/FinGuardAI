// tests/tejas.stepUp.units.test.js — TEJAS D3 without a database: the code, its keyed hash, what is shown, the raise
// of a failed check, the generator's outcomes, the Model Insights figures, the schema, the validator and the counts.
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { validationResult } from 'express-validator';
import {
  STEP_UP_POLICY, FAILED_REASON, generateCode, hashCode, codeMatches, newChallenge, initialStepUp, isExpired,
  publicStepUp, codeMessage, escalationFields,
} from '../services/stepUpService.js';
import { ACTION_TO_STATUS, buildTransactionResponse, customerTransactionView } from '../services/transactionService.js';
import { simulatedStepUpOutcome } from '../services/simulationService.js';
import { stepUpSummary } from '../services/modelInsightsService.js';
import { stepUpVerifyRules, stepUpRules } from '../validators/transactionValidators.js';
import { countStatuses } from '../utils/statusCounts.js';
import TransactionModel from '../models/TransactionModel.js';
import NotificationModel from '../models/NotificationModel.js';
import {
  TRANSACTION_STATUSES, DECIDED_STATUSES, STEP_UP_OUTCOMES, NOTIFICATION_TYPES, AUDIT_ACTIONS,
} from '../utils/enums.js';

afterEach(() => jest.restoreAllMocks());

const TXN_ID = '665f1c2a9b1e8a0012345678';

describe('policy and lists', () => {
  it('6 digits, 5 minutes, 3 wrong codes, 1 new code', () => {
    expect(STEP_UP_POLICY).toEqual({ codeDigits: 6, ttlMs: 300_000, maxAttempts: 3, maxResends: 1 });
    expect(Object.isFrozen(STEP_UP_POLICY)).toBe(true);
  });
  it('MEDIUM (OTP) waits for the code; the other actions are unchanged', () => {
    expect(ACTION_TO_STATUS).toEqual({ APPROVE: 'APPROVED', OTP: 'PENDING_STEP_UP', HOLD: 'HELD', BLOCK: 'BLOCKED' });
  });
  it('statuses, outcomes, notification type and audit actions are registered', () => {
    expect(TRANSACTION_STATUSES).toEqual(['APPROVED', 'HELD', 'BLOCKED', 'PENDING_STEP_UP', 'CANCELLED']);
    expect(DECIDED_STATUSES).toEqual(['APPROVED', 'HELD', 'BLOCKED']);
    expect(STEP_UP_OUTCOMES).toEqual(['VERIFIED', 'FAILED', 'EXPIRED', 'CANCELLED']);
    expect(NOTIFICATION_TYPES).toContain('STEP_UP_CODE');
    expect(NotificationModel.schema.path('type').enumValues).toContain('STEP_UP_CODE');
    for (const a of ['STEP_UP_VERIFIED', 'STEP_UP_FAILED', 'STEP_UP_EXPIRED', 'STEP_UP_CANCELLED', 'STEP_UP_CODE_RESENT']) {
      expect(AUDIT_ACTIONS).toContain(a);
    }
  });
});

describe('the code and its hash', () => {
  it('is always 6 digits (leading zeros kept) and random', () => {
    const codes = Array.from({ length: 3000 }, generateCode);
    expect(codes.every((c) => /^\d{6}$/.test(c))).toBe(true);
    expect(new Set(codes).size).toBeGreaterThan(2900);
    expect(codes.some((c) => c.startsWith('0'))).toBe(true); // about 10 % start with 0
  });

  it('the hash is keyed: it depends on the payment, the salt, the code and the server secret', () => {
    const base = { transactionId: TXN_ID, salt: 'aa', code: '123456' };
    const h = hashCode(base);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(hashCode(base)).toBe(h);
    expect(hashCode({ ...base, transactionId: 'other' })).not.toBe(h);
    expect(hashCode({ ...base, salt: 'ab' })).not.toBe(h);
    expect(hashCode({ ...base, code: '123457' })).not.toBe(h);
    const saved = process.env.JWT_SECRET;
    try {
      process.env.JWT_SECRET = `${saved}-rotated`;
      expect(hashCode(base)).not.toBe(h);
    } finally {
      process.env.JWT_SECRET = saved;
    }
  });

  it('a new challenge: code delivered, only hash + salt kept, valid for 5 minutes', () => {
    const now = Date.UTC(2026, 11, 7, 8, 0, 0);
    const c = newChallenge(TXN_ID, now);
    expect(c.code).toMatch(/^\d{6}$/);
    expect(c.secret.salt).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify(c.secret)).not.toContain(c.code);
    expect(c.issuedAt.getTime()).toBe(now);
    expect(c.expiresAt.getTime() - now).toBe(300_000);
    expect(codeMatches({ transactionId: TXN_ID, secret: c.secret, code: c.code })).toBe(true);
    expect(initialStepUp(c)).toEqual({ method: 'IN_APP_CODE', issuedAt: c.issuedAt, expiresAt: c.expiresAt, attempts: 0, resends: 0 });
  });

  it('codeMatches refuses a wrong code, another payment, a missing secret and non-text', () => {
    const c = newChallenge(TXN_ID);
    const wrong = c.code === '000000' ? '000001' : '000000';
    expect(codeMatches({ transactionId: TXN_ID, secret: c.secret, code: wrong })).toBe(false);
    expect(codeMatches({ transactionId: 'another', secret: c.secret, code: c.code })).toBe(false);
    expect(codeMatches({ transactionId: TXN_ID, secret: null, code: c.code })).toBe(false);
    expect(codeMatches({ transactionId: TXN_ID, secret: { salt: c.secret.salt }, code: c.code })).toBe(false);
    expect(codeMatches({ transactionId: TXN_ID, secret: c.secret, code: Number(c.code) })).toBe(false);
    expect(codeMatches({ transactionId: TXN_ID, secret: { ...c.secret, codeHash: 'abcd' }, code: c.code })).toBe(false); // length differs
  });

  it('isExpired: at and after expiresAt', () => {
    const stepUp = { expiresAt: new Date(1000) };
    expect(isExpired(stepUp, 999)).toBe(false);
    expect(isExpired(stepUp, 1000)).toBe(true);
    expect(isExpired({}, 5000)).toBe(false);
    expect(isExpired(null, 5000)).toBe(false);
  });

  it('the simulated SMS names the code, amount, payee and validity, warns, and never shows a score', () => {
    const text = codeMessage({ code: '048213', amount: 2500, merchantName: 'Casino Royal' });
    expect(text).toMatch(/^Simulated SMS: 048213 is your FinGuardAI security code for ₹2,500(\.00)? to Casino Royal\./);
    expect(text).toMatch(/valid for 5 minutes/);
    expect(text).toMatch(/Never share it/);
    expect(text).not.toMatch(/score/i);
  });
});

describe('what is shown', () => {
  it('publicStepUp: attempts and new codes left, the outcome, the raise; never a hash', () => {
    expect(publicStepUp(undefined)).toBeNull();
    expect(publicStepUp({})).toBeNull();
    const issuedAt = new Date(0);
    const expiresAt = new Date(300_000);
    expect(publicStepUp({ method: 'IN_APP_CODE', issuedAt, expiresAt, attempts: 1, resends: 0, codeHash: 'x', salt: 'y' }))
      .toEqual({ method: 'IN_APP_CODE', issuedAt, expiresAt, attemptsLeft: 2, resendsLeft: 1 });
    expect(publicStepUp({ method: 'IN_APP_CODE', issuedAt, expiresAt, attempts: 3, resends: 1, outcome: 'FAILED', resolvedAt: expiresAt, escalated: true, scoreBefore: 35 }))
      .toEqual({ method: 'IN_APP_CODE', issuedAt, expiresAt, attemptsLeft: 0, resendsLeft: 0, outcome: 'FAILED', resolvedAt: expiresAt, escalated: true, scoreBefore: 35 });
    expect(publicStepUp({ method: 'IN_APP_CODE', issuedAt, expiresAt, attempts: 9, resends: 9 })).toMatchObject({ attemptsLeft: 0, resendsLeft: 0 });
  });

  const pending = () => ({
    _id: TXN_ID, publicId: 'TXN-2026-00001', amount: 500, merchantName: 'Casino Royal', merchantCategory: 'CASINO', paymentMethod: 'UPI',
    fraudScore: 35, riskLevel: 'MEDIUM', reasons: ['High-risk merchant category detected: CASINO'], recommendedAction: 'OTP',
    estimatedLoss: 150, status: 'PENDING_STEP_UP', timestamp: new Date(0), scoreBreakdown: [],
    stepUp: { method: 'IN_APP_CODE', issuedAt: new Date(0), expiresAt: new Date(300_000), attempts: 0, resends: 0 },
    stepUpSecret: { codeHash: 'f'.repeat(64), salt: 'a'.repeat(32) },
    idempotencyKey: 'key-12345678',
  });

  it('the submit response carries the public check only', () => {
    const out = buildTransactionResponse(pending(), { _id: 'al1' });
    expect(out.stepUp).toEqual({ method: 'IN_APP_CODE', issuedAt: new Date(0), expiresAt: new Date(300_000), attemptsLeft: 3, resendsLeft: 1 });
    expect(JSON.stringify(out)).not.toMatch(/stepUpSecret|codeHash|ffffffff/);
  });

  it('the customer view drops the secret (even if it was loaded) and maps the check', () => {
    const out = customerTransactionView(pending());
    expect(out).not.toHaveProperty('stepUpSecret');
    expect(out).not.toHaveProperty('idempotencyKey');
    expect(out.stepUp).toMatchObject({ attemptsLeft: 3, resendsLeft: 1 });
    const legacy = customerTransactionView({ ...pending(), stepUp: undefined, stepUpSecret: undefined });
    expect(legacy).not.toHaveProperty('stepUpSecret');
  });
});

describe('a failed check is raised to HIGH', () => {
  const txn = { fraudScore: 35, amount: 500, reasons: ['High-risk merchant category detected: CASINO'] };

  it('to the HIGH band with its loss, the reason first, the old score kept', () => {
    expect(escalationFields({ transaction: txn, thresholds: null })).toEqual({
      fraudScore: 50, riskLevel: 'HIGH', estimatedLoss: 350,
      reasons: [FAILED_REASON, 'High-risk merchant category detected: CASINO'],
      'stepUp.escalated': true, 'stepUp.scoreBefore': 35,
    });
    expect(FAILED_REASON).toBe('The security code was entered wrongly 3 times');
  });

  it('follows the admin\'s bands and never lowers a score; the reason is not repeated', () => {
    const bands = { scoreThresholds: { mediumMin: 20, highMin: 60, criticalMin: 85 } };
    expect(escalationFields({ transaction: txn, thresholds: bands })).toMatchObject({ fraudScore: 60, riskLevel: 'HIGH' });
    const again = escalationFields({ transaction: { ...txn, fraudScore: 70, reasons: [FAILED_REASON, 'x'] }, thresholds: bands });
    expect(again).toMatchObject({ fraudScore: 70, riskLevel: 'HIGH', reasons: [FAILED_REASON, 'x'], 'stepUp.scoreBefore': 70 });
  });
});

describe('the demo generator\'s outcomes', () => {
  it('the customer passes; a takeover abroad fails; a new phone with a bigger amount and a burst never answer', () => {
    expect(simulatedStepUpOutcome({ scenario: 'normal' })).toBe('VERIFIED');
    expect(simulatedStepUpOutcome({ scenario: 'largeAmount', variant: 3 })).toBe('VERIFIED');
    expect(simulatedStepUpOutcome({ scenario: 'highRiskMerchant', variant: 1 })).toBe('VERIFIED');
    expect(simulatedStepUpOutcome({ scenario: 'unusualCity', variant: 2 })).toBe('FAILED');
    expect(simulatedStepUpOutcome({ scenario: 'newDevice', variant: 0 })).toBe('VERIFIED');
    expect(simulatedStepUpOutcome({ scenario: 'newDevice', variant: 1 })).toBe('EXPIRED');
    expect(simulatedStepUpOutcome({ scenario: 'burst', variant: 0 })).toBe('EXPIRED');
  });
});

describe('Model Insights: stepUpSummary', () => {
  it('counts real and demo checks by outcome, and the closed cases of failed checks', () => {
    const rows = [
      { isSimulated: undefined, outcome: 'VERIFIED', count: 5 },
      { isSimulated: undefined, outcome: 'FAILED', count: 2 },
      { isSimulated: undefined, outcome: undefined, count: 1 },
      { isSimulated: undefined, outcome: 'CANCELLED', count: 1 },
      { isSimulated: true, outcome: 'EXPIRED', count: 4 },
      { isSimulated: true, outcome: 'VERIFIED', count: 6 },
    ];
    const cases = [
      { status: 'RESOLVED', tx: { stepUp: { escalated: true } } },
      { status: 'DISMISSED', tx: { stepUp: { escalated: true } } },
      { status: 'RESOLVED', tx: { stepUp: { escalated: true }, isSimulated: true } },
      { status: 'RESOLVED', tx: { riskLevel: 'HIGH' } },   // not a failed check
      { status: 'RESOLVED', tx: undefined },                // payment deleted
    ];
    expect(stepUpSummary(rows, cases)).toEqual({
      real: { checks: 9, waiting: 1, verified: 5, failed: 2, expired: 0, cancelled: 1, failedConfirmedFraud: 1, failedFalseAlarm: 1 },
      demo: { checks: 10, waiting: 0, verified: 6, failed: 0, expired: 4, cancelled: 0, failedConfirmedFraud: 1, failedFalseAlarm: 0 },
    });
    expect(stepUpSummary([], [])).toEqual({
      real: { checks: 0, waiting: 0, verified: 0, failed: 0, expired: 0, cancelled: 0, failedConfirmedFraud: 0, failedFalseAlarm: 0 },
      demo: { checks: 0, waiting: 0, verified: 0, failed: 0, expired: 0, cancelled: 0, failedConfirmedFraud: 0, failedFalseAlarm: 0 },
    });
  });
});

describe('schema', () => {
  const doc = (o = {}) => new TransactionModel({
    userId: TXN_ID, amount: 500, merchantName: 'M', paymentMethod: 'UPI', deviceId: 'd', fraudScore: 35, riskLevel: 'MEDIUM',
    recommendedAction: 'OTP', status: 'PENDING_STEP_UP',
    stepUp: { method: 'IN_APP_CODE', issuedAt: new Date(), expiresAt: new Date() },
    stepUpSecret: { codeHash: 'f'.repeat(64), salt: 'a'.repeat(32) }, ...o,
  });

  it('accepts a waiting payment and both new statuses; refuses unknown outcomes and methods', async () => {
    await expect(doc().validate()).resolves.toBeUndefined();
    await expect(doc({ status: 'CANCELLED' }).validate()).resolves.toBeUndefined();
    await expect(doc({ stepUp: { method: 'IN_APP_CODE', issuedAt: new Date(), expiresAt: new Date(), outcome: 'MAYBE' } }).validate()).rejects.toThrow();
    await expect(doc({ stepUp: { method: 'SMS', issuedAt: new Date(), expiresAt: new Date() } }).validate()).rejects.toThrow();
    await expect(doc({ status: 'WAITING' }).validate()).rejects.toThrow(/Status must be one of APPROVED, HELD, BLOCKED, PENDING_STEP_UP, CANCELLED/);
  });

  it('the secret is never selected unless asked for', () => {
    expect(TransactionModel.schema.path('stepUpSecret').options.select).toBe(false);
    const q = TransactionModel.findOne({});
    q._applyPaths();
    expect(q._fields).toMatchObject({ stepUpSecret: 0 });
  });
});

describe('validators', () => {
  const run = async (rules, req) => {
    for (const rule of rules) await rule.run(req);
    return validationResult(req).array().map((e) => e.msg);
  };
  const req = (code, id = TXN_ID) => ({ params: { id }, body: { code } });

  it('a code is exactly 6 digits; spaces around it are trimmed', async () => {
    const ok = req(' 012345 ');
    expect(await run(stepUpVerifyRules, ok)).toEqual([]);
    expect(ok.body.code).toBe('012345');
    for (const code of ['12345', '1234567', '12a456', '', 123456, undefined]) {
      expect(await run(stepUpVerifyRules, req(code))).toEqual(['Enter the 6-digit code']);
    }
  });
  it('the payment id must be an ObjectId', async () => {
    expect(await run(stepUpRules, { params: { id: 'nope' }, body: {} })).toEqual(['A valid transaction id is required']);
  });
});

describe('trust score and device reputation count decided payments only', () => {
  it('countStatuses matches APPROVED / HELD / BLOCKED only', async () => {
    const spy = jest.spyOn(TransactionModel, 'aggregate').mockResolvedValue([{ total: 3, approved: 2, held: 1 }]);
    expect(await countStatuses({ userId: TXN_ID })).toEqual({ total: 3, approved: 2, held: 1 });
    expect(spy.mock.calls[0][0][0].$match).toMatchObject({ status: { $in: ['APPROVED', 'HELD', 'BLOCKED'] } });
    await countStatuses({ deviceId: 'd1' });
    expect(spy.mock.calls[1][0][0].$match).toEqual({ deviceId: 'd1', status: { $in: ['APPROVED', 'HELD', 'BLOCKED'] } });
  });
});
