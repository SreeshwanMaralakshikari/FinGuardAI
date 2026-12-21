// tests/tejas.pay.units.test.js — TEJAS Pay-1, FinGuard Pay: the pure parts (no database): money in paise, UPI IDs,
// reference numbers, PIN rules, the demo directory, what the payer / the receiver may see, the validators, and the
// enum / audit-action additions.
import { describe, expect, it } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import validate from '../middleware/validate.js';
import {
  PAY_POLICY, toPaise, toRupees, isWeakPin, PIN_PATTERN, upiHandleFromName, makeUpiId, newUpiRef, startOfAppDay,
  accountView, publicPay, activityItem, initialSettlement, publicPayee, PayError,
  makeMobile, normalizeMobile, formatMobile, nameCheck, PAYEE_RISK_TEXT,
} from '../services/payService.js';
import {
  DEMO_MERCHANTS, DEMO_PEOPLE, findInDirectory, directoryEntries, PAY_PROVIDER, P2P_CATEGORY, RISKY_NUMBERS, riskyNumberTier,
  upiIdForDemoMobile, DEMO_MOBILE_PATTERN,
} from '../utils/payDirectory.js';
import { VPA_PATTERN } from '../utils/payee.js';
import {
  payRules, paySetPinRules, payResetPinRules, payBalanceRules, payLookupRules, demoBalanceRules, paySaveContactRules,
  payRemoveContactRules,
} from '../validators/transactionValidators.js';
import { AUDIT_ACTIONS, NOTIFICATION_TYPES, PAY_KINDS, PAY_SETTLEMENTS, PAYEE_RISK_TIERS, NAME_CHECKS } from '../utils/enums.js';
import { getZonedParts } from '../config/timeZone.js';
import { defaultScoreThresholds } from '../services/fraudDetectionService.js';
import TransactionModel from '../models/TransactionModel.js';
import BankAccountModel from '../models/BankAccountModel.js';

describe('money is kept in paise', () => {
  it('rupees ↔ paise without floating-point drift', () => {
    expect(toPaise(850)).toBe(85_000);
    expect(toPaise(0.1 + 0.2)).toBe(30);
    expect(toPaise(1.005)).toBe(101);
    expect(toRupees(4_915_000)).toBe(49_150);
    let paise = toPaise(PAY_POLICY.startingBalance);
    for (let i = 0; i < 1000; i += 1) paise -= toPaise(0.1);
    expect(toRupees(paise)).toBe(49_900);
  });

  it('the policy numbers match decision 16 and the standard UPI limits', () => {
    expect(PAY_POLICY).toMatchObject({
      startingBalance: 50_000, minAmount: 1, maxAmount: 100_000, dailyAmountLimit: 100_000, dailyCountLimit: 20,
      pinDigits: 6, pinMaxAttempts: 3, pinLockMinutes: 30, noteMax: 50,
    });
    expect(Object.isFrozen(PAY_POLICY)).toBe(true);
  });
});

describe('UPI IDs and reference numbers', () => {
  it('a customer UPI ID comes from the name, ends in 3 digits + @fgpay and is a valid UPI ID', () => {
    expect(upiHandleFromName('Asha  Rao')).toBe('asha.rao');
    expect(upiHandleFromName('Zoë Müller-Smith')).toBe('zoe.muller.smith');
    expect(upiHandleFromName('  ')).toBe('user');
    expect(upiHandleFromName('X')).toBe('user');
    expect(upiHandleFromName('A very very long customer name indeed')).toHaveLength(20);
    expect(upiHandleFromName('Ravi_Kumar!')).toBe('ravi.kumar');
    expect(makeUpiId('Asha Rao', 123)).toBe('asha.rao123@fgpay');
    for (const name of ['Asha Rao', '', 'Ω', 'a.b', '___', 'John O\'Neil', '12345', 'Name ending with dot.']) {
      const id = makeUpiId(name);
      expect(id).toMatch(VPA_PATTERN);
      expect(id).toMatch(/\d{3}@fgpay$/);
    }
  });

  it('reference numbers are 12 digits and never start with 0', () => {
    const refs = Array.from({ length: 300 }, newUpiRef);
    for (const ref of refs) expect(ref).toMatch(/^[1-9]\d{11}$/);
    expect(new Set(refs).size).toBeGreaterThan(295);
  });

  it('"today" starts at midnight India time', () => {
    const now = Date.UTC(2026, 11, 14, 20, 0); // 15 Dec 01:30 IST
    const start = startOfAppDay(now);
    expect(start.toISOString()).toBe('2026-12-14T18:30:00.000Z');
    expect(getZonedParts(start)).toMatchObject({ day: 15, hour: 0, minute: 0 });
    expect(startOfAppDay(Date.UTC(2026, 11, 14, 18, 29)).toISOString()).toBe('2026-12-13T18:30:00.000Z');
  });
});

describe('UPI PIN rules', () => {
  it('exactly 6 digits', () => {
    for (const ok of ['482915', '000000']) expect(PIN_PATTERN.test(ok)).toBe(true);
    for (const bad of ['12345', '1234567', '12 456', 'abcdef', '４８２９１５']) expect(PIN_PATTERN.test(bad)).toBe(false);
  });

  it('refuses PINs that are easy to guess', () => {
    for (const weak of ['111111', '000000', '123456', '234567', '456789', '987654', '654321']) expect(isWeakPin(weak)).toBe(true);
    for (const fine of ['482915', '112233', '135790', '090807']) expect(isWeakPin(fine)).toBe(false);
  });
});

describe('the demo payee directory', () => {
  it('every entry is a valid @fgpay UPI ID without digits (customer UPI IDs always have digits)', () => {
    expect(PAY_PROVIDER).toBe('fgpay');
    for (const e of [...DEMO_MERCHANTS, ...DEMO_PEOPLE]) {
      expect(e.upiId).toMatch(VPA_PATTERN);
      expect(e.upiId.endsWith('@fgpay')).toBe(true);
      expect(e.upiId).not.toMatch(/\d/);
    }
    const ids = [...DEMO_MERCHANTS, ...DEMO_PEOPLE].map((e) => e.upiId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('merchants are verified with a category; two are high-risk on purpose; people have no category', () => {
    expect(findInDirectory('dailymart@fgpay')).toEqual({
      kind: 'MERCHANT', upiId: 'dailymart@fgpay', name: 'Daily Mart Supermarket', category: 'GROCERY', verifiedMerchant: true,
    });
    expect(findInDirectory('ravi.kumar@fgpay')).toEqual({ kind: 'PERSON', upiId: 'ravi.kumar@fgpay', name: 'Ravi Kumar', mobile: '5811000001' });
    expect(findInDirectory('nobody@fgpay')).toBeNull();
    expect(DEMO_MERCHANTS.map((m) => m.category)).toEqual(expect.arrayContaining(['CASINO', 'CRYPTO_EXCHANGE']));
    const list = directoryEntries();
    // the three scam profiles (numbers on the simulated fraud-risk list) are not offered as contacts
    expect(list).toHaveLength(DEMO_MERCHANTS.length + DEMO_PEOPLE.length - RISKY_NUMBERS.size);
    expect(list.map((e) => e.upiId)).not.toContain('quickloan.help@fgpay');
    expect(list[0].kind).toBe('PERSON');
    expect(list.at(-1).kind).toBe('MERCHANT');
    // a returned entry is a copy: changing it never changes the directory
    findInDirectory('dailymart@fgpay').name = 'Changed';
    expect(findInDirectory('dailymart@fgpay').name).toBe('Daily Mart Supermarket');
  });

  it('a payment to a person is a person-to-person transfer, not a high-risk category', () => {
    expect(P2P_CATEGORY).toBe('P2P_TRANSFER');
  });
});

describe('what each side may see', () => {
  const txn = {
    _id: 'abc', publicId: 'TXN-2026-00001', userId: 'payer', amount: 500, status: 'APPROVED', timestamp: new Date('2026-12-14T10:00:00Z'),
    payee: { key: 'vpa:asha.rao123@fgpay', vpa: 'asha.rao123@fgpay' },
    fraudScore: 12, deviceId: 'dev-1', riskLevel: 'LOW',
    pay: {
      kind: 'PERSON', note: 'dinner', upiRef: '412345678901', accountLast4: '0042', fromUpiId: 'ravi.k555@fgpay', fromName: 'Ravi K',
      toName: 'Asha Rao', toUserId: 'receiver', settlement: 'DEBITED', settledAt: new Date('2026-12-14T10:00:01Z'), balanceAfter: 49_500,
    },
  };

  it('the payer: their own payment, without internal ids', () => {
    const view = publicPay(txn.pay);
    expect(view).toEqual({
      kind: 'PERSON', note: 'dinner', upiRef: '412345678901', accountLast4: '0042', toName: 'Asha Rao', verifiedMerchant: false,
      settlement: 'DEBITED', settledAt: txn.pay.settledAt, balanceAfter: 49_500,
    });
    expect(view).not.toHaveProperty('toUserId');
    expect(publicPay(undefined)).toBeNull();
    expect(publicPay({ kind: 'MERCHANT', upiRef: '1', accountLast4: '0001', settlement: 'NOT_DEBITED', failure: 'INSUFFICIENT_BALANCE' }))
      .toMatchObject({ failure: 'INSUFFICIENT_BALANCE', toName: null, note: '' });
  });

  it('activity: SENT for the payer; RECEIVED for the payee with only what a UPI app shows', () => {
    expect(activityItem(txn, 'payer')).toMatchObject({
      direction: 'SENT', publicId: 'TXN-2026-00001', toName: 'Asha Rao', toUpiId: 'asha.rao123@fgpay', status: 'APPROVED', settlement: 'DEBITED',
    });
    const received = activityItem(txn, 'receiver');
    expect(received).toEqual({
      direction: 'RECEIVED', amount: 500, fromName: 'Ravi K', fromUpiId: 'ravi.k555@fgpay', note: 'dinner', upiRef: '412345678901',
      timestamp: txn.pay.settledAt,
    });
    const text = JSON.stringify(received);
    for (const hidden of ['fraudScore', 'deviceId', 'riskLevel', 'TXN-2026', 'abc', 'payer']) expect(text).not.toContain(hidden);
  });

  it('a lookup result never carries the payee customer\'s internal id, nor their number unless it was typed', () => {
    expect(publicPayee({ upiId: 'x1@fgpay', found: true, name: 'X', userId: 'secret', mobile: '5712345678' })).toEqual({ upiId: 'x1@fgpay', found: true, name: 'X' });
    expect(publicPayee({ upiId: 'x1@fgpay', found: true, name: 'X', mobile: '5712345678', viaMobile: true }))
      .toEqual({ upiId: 'x1@fgpay', found: true, name: 'X', mobile: '5712345678', viaMobile: true });
  });

  it('the account view never shows the PIN hash or the balance', () => {
    const now = Date.UTC(2026, 11, 14, 10, 0);
    const account = { upiId: 'a.b123@fgpay', bankName: 'FinGuard Demo Bank', accountLast4: '0042', pinSet: true, balancePaise: 5_000_000,
      pin: { hash: '$2b$10$secret', lockedUntil: new Date(now + 60_000) } };
    const view = accountView(account, now);
    expect(view).toEqual({ upiId: 'a.b123@fgpay', mobile: null, bankName: 'FinGuard Demo Bank', accountLast4: '0042', pinSet: true,
      pinLockedUntil: new Date(now + 60_000), simulated: true });
    expect(accountView({ ...account, mobile: '5712345678' }, now).mobile).toBe('5712345678');
    expect(accountView({ ...account, pin: { lockedUntil: new Date(now - 1) } }, now).pinLockedUntil).toBeNull();
  });

  it('a blocked payment never takes money; anything else is set aside first', () => {
    expect(initialSettlement('BLOCKED')).toBe('NOT_DEBITED');
    for (const s of ['APPROVED', 'PENDING_STEP_UP', 'HELD']) expect(initialSettlement(s)).toBe('RESERVED');
  });

  it('PayError carries the HTTP status and a code', () => {
    const err = new PayError(423, 'PIN_LOCKED', 'Locked', { lockedUntil: 'x' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toMatchObject({ status: 423, message: 'Locked', data: { code: 'PIN_LOCKED', lockedUntil: 'x' } });
  });
});

describe('models', () => {
  it('Transaction.pay: kinds, settlements, a 12-digit reference and a 4-digit account ending', async () => {
    const base = { userId: '64b000000000000000000001', amount: 10, merchantName: 'M', paymentMethod: 'UPI', deviceId: 'd', fraudScore: 1,
      riskLevel: 'LOW', recommendedAction: 'APPROVE', status: 'APPROVED' };
    const pay = { kind: 'PERSON', upiRef: '412345678901', accountLast4: '0042', fromUpiId: 'a1@fgpay', fromName: 'A', settlement: 'DEBITED' };
    await expect(new TransactionModel({ ...base, pay }).validate()).resolves.toBeUndefined();
    await expect(new TransactionModel({ ...base, pay: { ...pay, upiRef: '12345' } }).validate()).rejects.toThrow();
    await expect(new TransactionModel({ ...base, pay: { ...pay, settlement: 'LOST' } }).validate()).rejects.toThrow();
    await expect(new TransactionModel({ ...base, pay: { ...pay, note: 'x'.repeat(51) } }).validate()).rejects.toThrow();
    await expect(new TransactionModel(base).validate()).resolves.toBeUndefined(); // other payments have no `pay`
    expect(new TransactionModel(base).pay).toBeUndefined();
  });

  it('BankAccount: balance in whole paise, never negative; the PIN is not selected by default', async () => {
    const ok = { userId: '64b000000000000000000001', upiId: 'a1@fgpay', accountLast4: '0042', balancePaise: 5_000_000 };
    await expect(new BankAccountModel(ok).validate()).resolves.toBeUndefined();
    await expect(new BankAccountModel({ ...ok, balancePaise: 10.5 }).validate()).rejects.toThrow();
    await expect(new BankAccountModel({ ...ok, balancePaise: -1 }).validate()).rejects.toThrow();
    await expect(new BankAccountModel({ ...ok, accountLast4: '42' }).validate()).rejects.toThrow();
    expect(BankAccountModel.schema.path('pin').options.select).toBe(false);
    expect(new BankAccountModel(ok).bankName).toBe('FinGuard Demo Bank');
  });

  it('the payee index for money received is partial (only payments to a customer)', () => {
    const index = TransactionModel.schema.indexes().find(([keys]) => keys['pay.toUserId'] === 1);
    expect(index[1].partialFilterExpression).toEqual({ 'pay.toUserId': { $exists: true } });
  });
});

describe('enums and audit actions', () => {
  it('adds the Pay kinds, settlements, notification type and audit actions', () => {
    expect(PAY_KINDS).toEqual(['PERSON', 'MERCHANT']);
    expect(PAY_SETTLEMENTS).toEqual(['RESERVED', 'DEBITED', 'NOT_DEBITED']);
    expect(NOTIFICATION_TYPES).toContain('PAY_UPDATE');
    for (const a of ['UPI_PIN_SET', 'UPI_PIN_CHANGED', 'UPI_PIN_RESET', 'UPI_PIN_LOCKED', 'DEMO_BALANCE_RESET', 'DEMO_BALANCE_TOPPED_UP']) {
      expect(AUDIT_ACTIONS).toContain(a);
    }
  });

  it('the largest single payment stays below the HIGH-value flag only by the amount rule, not by a Pay rule', () => {
    // FinGuard Pay adds no scoring of its own: the fraud engines see an ordinary UPI payment.
    expect(defaultScoreThresholds()).toMatchObject({ mediumMin: 25, highMin: 50, criticalMin: 75 });
  });
});

// ── validators (through express, like the real routes) ──────────────────────────────────────────────────────
const appWith = (method, path, rules) => {
  const app = express();
  app.use(express.json());
  app[method](path, rules, validate, (req, res) => res.json({ body: req.body, query: req.query }));
  return app;
};
const PAY = { upiId: ' DailyMart@FGPAY ', amount: '850.505', note: '  for dinner  ', pin: '482915', deviceId: 'dev-1', location: { city: 'Mumbai' } };

describe('FinGuard Pay validators', () => {
  it('POST /pay: normalises the UPI ID, rounds the amount to paise, trims the note', async () => {
    const res = await request(appWith('post', '/pay', payRules)).post('/pay').send(PAY);
    expect(res.status).toBe(200);
    expect(res.body.body).toMatchObject({ upiId: 'dailymart@fgpay', amount: 850.51, note: 'for dinner', pin: '482915' });
  });

  it('POST /pay: refuses a bad UPI ID, amount, note, PIN, device or city', async () => {
    const app = appWith('post', '/pay', payRules);
    const cases = [
      [{ upiId: 'not-an-id' }, /UPI ID/],
      [{ amount: 0.5 }, /at least ₹1/],
      [{ amount: 100_000.01 }, /at most ₹1,00,000/],
      [{ amount: [5] }, /Amount must be a number/],
      [{ note: 'x'.repeat(51) }, /50 characters/],
      [{ note: { $gt: '' } }, /Note must be text/],
      [{ pin: '12345' }, /6 digits/],
      [{ pin: 482915 }, /6 digits/],
      [{ deviceId: '' }, /Device ID/],
      [{ location: { city: '' } }, /city/i],
      [{ location: undefined }, /Location/],
    ];
    for (const [change, message] of cases) {
      const res = await request(app).post('/pay').send({ ...PAY, ...change });
      expect(res.status).toBe(422);
      expect(JSON.stringify(res.body)).toMatch(message);
    }
    const badKey = await request(app).post('/pay').set('Idempotency-Key', 'short').send(PAY);
    expect(badKey.status).toBe(422);
  });

  it('PIN routes: 6-digit strings only; the reset needs the password', async () => {
    const setApp = appWith('put', '/pin', paySetPinRules);
    expect((await request(setApp).put('/pin').send({ newPin: '482915' })).status).toBe(200);
    expect((await request(setApp).put('/pin').send({ newPin: '482915', currentPin: '1234' })).status).toBe(422);
    expect((await request(setApp).put('/pin').send({ newPin: '48291' })).status).toBe(422);
    const resetApp = appWith('post', '/reset', payResetPinRules);
    expect((await request(resetApp).post('/reset').send({ newPin: '482915' })).status).toBe(422);
    expect((await request(resetApp).post('/reset').send({ password: 'x', newPin: '482915' })).status).toBe(200);
    const balanceApp = appWith('post', '/balance', payBalanceRules);
    expect((await request(balanceApp).post('/balance').send({})).status).toBe(422);
  });

  it('lookup: ?upiId must be a UPI ID (no operators); mixed case passes (the service normalises it itself)', async () => {
    // Express 5's req.query cannot be rewritten by a sanitizer, so payService.lookupPayee calls normalizeVpa itself.
    const app = appWith('get', '/lookup', payLookupRules);
    expect((await request(app).get('/lookup').query({ upiId: 'Ravi.Kumar@FGPAY' })).status).toBe(200);
    expect((await request(app).get('/lookup?upiId[$ne]=x')).status).toBe(422);
    expect((await request(app).get('/lookup')).status).toBe(422);
  });

  it('admin demo balance: RESET needs no amount; TOP_UP needs ₹1 to ₹1,00,000', async () => {
    const app = appWith('post', '/u/:id', demoBalanceRules);
    const id = '64b000000000000000000001';
    expect((await request(app).post(`/u/${id}`).send({ action: 'RESET' })).status).toBe(200);
    expect((await request(app).post(`/u/${id}`).send({ action: 'TOP_UP', amount: 500 })).status).toBe(200);
    expect((await request(app).post(`/u/${id}`).send({ action: 'TOP_UP' })).status).toBe(422);
    expect((await request(app).post(`/u/${id}`).send({ action: 'TOP_UP', amount: 100_001 })).status).toBe(422);
    expect((await request(app).post(`/u/${id}`).send({ action: 'DRAIN' })).status).toBe(422);
    expect((await request(app).post('/u/nope').send({ action: 'RESET' })).status).toBe(422);
  });
});

// ── TEJAS Pay-2 ─────────────────────────────────────────────────────────────────────────────────────────────
describe('Pay-2: phone numbers, the fraud-risk number list and the name check', () => {
  it('demo numbers start with 5 (never a real Indian mobile); customer numbers with 57', () => {
    for (let i = 0; i < 200; i += 1) expect(makeMobile()).toMatch(/^57\d{8}$/);
    for (const p of DEMO_PEOPLE) {
      expect(p.mobile).toMatch(DEMO_MOBILE_PATTERN);
      expect(p.mobile.startsWith('57')).toBe(false); // never clashes with a customer number
      expect(upiIdForDemoMobile(p.mobile)).toBe(p.upiId);
    }
    expect(new Set(DEMO_PEOPLE.map((p) => p.mobile)).size).toBe(DEMO_PEOPLE.length);
    expect(upiIdForDemoMobile('5000000000')).toBeNull();
  });

  it('typed numbers are normalised (+91, spaces, leading 0) and shown in groups', () => {
    expect(normalizeMobile('+91 58110 00001')).toBe('5811000001');
    expect(normalizeMobile('05811000001')).toBe('5811000001');
    expect(normalizeMobile('5811-000-001')).toBe('5811000001');
    expect(normalizeMobile('12345')).toBe('');
    expect(normalizeMobile(undefined)).toBe('');
    expect(formatMobile('5811000001')).toBe('+91 58110 00001');
    expect(formatMobile(null)).toBe('');
  });

  it('the simulated fraud-risk list has the three telecom tiers, each on a scam profile', () => {
    expect([...RISKY_NUMBERS.values()].sort()).toEqual(['HIGH', 'MEDIUM', 'VERY_HIGH']);
    expect(riskyNumberTier('5900000101')).toBe('VERY_HIGH');
    expect(riskyNumberTier('5811000001')).toBeNull();
    expect(riskyNumberTier(null)).toBeNull();
    for (const number of RISKY_NUMBERS.keys()) expect(upiIdForDemoMobile(number)).toBeTruthy();
    expect(PAYEE_RISK_TIERS).toEqual(['NONE', 'MEDIUM', 'HIGH', 'VERY_HIGH']);
    for (const text of Object.values(PAYEE_RISK_TEXT)) expect(text).not.toMatch(/\d+ (senders|people|customers)|₹/); // no one else's numbers
  });

  it('name check: a shared word is a match; a nickname like "Mummy" is a mismatch; no registered name is unknown', () => {
    expect(nameCheck('Ravi', 'Ravi Kumar')).toBe('MATCH');
    expect(nameCheck('ravi bhai', 'RAVI KUMAR')).toBe('MATCH');
    expect(nameCheck('Zoë', 'Zoe Fernandes')).toBe('MATCH');
    expect(nameCheck('Mummy', 'Ravi Traders')).toBe('MISMATCH');
    expect(nameCheck('Landlord', null)).toBe('UNKNOWN');
    expect(nameCheck('', 'Ravi Kumar')).toBeNull();
    expect(NAME_CHECKS).toEqual(['MATCH', 'MISMATCH', 'UNKNOWN']);
  });

  it('the payer sees what they were shown before paying (saved name, name check, warning)', () => {
    const view = publicPay({ kind: 'PERSON', upiRef: '412345678901', accountLast4: '0042', settlement: 'RESERVED', savedAs: 'Mummy',
      nameCheck: 'MISMATCH', viaMobile: true, riskWarning: { tier: 'HIGH', reasons: ['x'], acknowledged: true } });
    expect(view).toMatchObject({ savedAs: 'Mummy', nameCheck: 'MISMATCH', viaMobile: true, riskWarning: { tier: 'HIGH', reasons: ['x'], acknowledged: true } });
    expect(publicPay({ kind: 'PERSON', upiRef: '1', accountLast4: '0001', settlement: 'DEBITED' })).not.toHaveProperty('riskWarning');
  });

  it('models: the warning on a payment; the account number and saved contacts', async () => {
    const base = { userId: '64b000000000000000000001', amount: 10, merchantName: 'M', paymentMethod: 'UPI', deviceId: 'd', fraudScore: 1,
      riskLevel: 'LOW', recommendedAction: 'APPROVE', status: 'APPROVED' };
    const pay = { kind: 'PERSON', upiRef: '412345678901', accountLast4: '0042', fromUpiId: 'a1@fgpay', fromName: 'A', settlement: 'DEBITED' };
    await expect(new TransactionModel({ ...base, pay: { ...pay, riskWarning: { tier: 'HIGH', reasons: ['r'], acknowledged: true }, nameCheck: 'MISMATCH', savedAs: 'Mummy' } }).validate()).resolves.toBeUndefined();
    await expect(new TransactionModel({ ...base, pay: { ...pay, riskWarning: { tier: 'NONE' } } }).validate()).rejects.toThrow();
    await expect(new TransactionModel({ ...base, pay: { ...pay, nameCheck: 'MAYBE' } }).validate()).rejects.toThrow();
    const acc = { userId: '64b000000000000000000001', upiId: 'a1@fgpay', accountLast4: '0042', balancePaise: 1 };
    await expect(new BankAccountModel({ ...acc, mobile: '5712345678' }).validate()).resolves.toBeUndefined();
    await expect(new BankAccountModel({ ...acc, mobile: '9876543210' }).validate()).rejects.toThrow(); // a real-looking number is never given
    const contacts = Array.from({ length: 51 }, (_, i) => ({ upiId: `c${i}@fgpay`, nickname: `C${i}`, savedAt: new Date() }));
    await expect(new BankAccountModel({ ...acc, savedContacts: contacts }).validate()).rejects.toThrow(/50/);
    await expect(new BankAccountModel({ ...acc, savedContacts: [{ upiId: 'c@fgpay', nickname: 'x'.repeat(41), savedAt: new Date() }] }).validate()).rejects.toThrow();
    const index = BankAccountModel.schema.indexes().find(([keys]) => keys.mobile === 1);
    expect(index[1]).toMatchObject({ unique: true, partialFilterExpression: { mobile: { $exists: true } } });
    expect(AUDIT_ACTIONS).toContain('PAYMENT_REFUSED_RISKY_PAYEE');
  });
});

describe('Pay-2 validators', () => {
  it('lookup takes exactly one of ?upiId and ?mobile; a mobile is 10 digits (+91 / spaces allowed)', async () => {
    const app = appWith('get', '/lookup', payLookupRules);
    expect((await request(app).get('/lookup').query({ mobile: '+91 58110 00001' })).status).toBe(200);
    expect((await request(app).get('/lookup').query({ mobile: '12345' })).status).toBe(422);
    expect((await request(app).get('/lookup').query({ mobile: '4811000001' })).status).toBe(422);
    expect((await request(app).get('/lookup').query({ upiId: 'a1@fgpay', mobile: '5811000001' })).status).toBe(422);
    expect((await request(app).get('/lookup?mobile[$ne]=1')).status).toBe(422);
  });

  it('saved contacts: a UPI ID and a 1–40 character name', async () => {
    const save = appWith('put', '/c', paySaveContactRules);
    expect((await request(save).put('/c').send({ upiId: 'Ravi.Kumar@FGPAY', nickname: ' Ravi bhai ' })).body.body).toEqual({ upiId: 'ravi.kumar@fgpay', nickname: 'Ravi bhai' });
    expect((await request(save).put('/c').send({ upiId: 'ravi.kumar@fgpay', nickname: '   ' })).status).toBe(422);
    expect((await request(save).put('/c').send({ upiId: 'ravi.kumar@fgpay', nickname: 'x'.repeat(41) })).status).toBe(422);
    expect((await request(save).put('/c').send({ upiId: 'nope', nickname: 'X' })).status).toBe(422);
    const remove = appWith('delete', '/c/:upiId', payRemoveContactRules);
    expect((await request(remove).delete('/c/ravi.kumar%40fgpay')).status).toBe(200);
    expect((await request(remove).delete('/c/not-an-id')).status).toBe(422);
  });

  it('POST /pay: acknowledgeRisk and viaMobile are true/false only', async () => {
    const app = appWith('post', '/pay', payRules);
    expect((await request(app).post('/pay').send({ ...PAY, acknowledgeRisk: true, viaMobile: true })).status).toBe(200);
    expect((await request(app).post('/pay').send({ ...PAY, acknowledgeRisk: 'yes' })).status).toBe(422);
    expect((await request(app).post('/pay').send({ ...PAY, viaMobile: 1 })).status).toBe(422);
  });
});
