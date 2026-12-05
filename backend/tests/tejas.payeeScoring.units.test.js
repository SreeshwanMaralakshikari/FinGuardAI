// tests/tejas.payeeScoring.units.test.js — TEJAS D1 step 2: the payee rule (rule engine) and the watchlist hold
// (ML path). Pure functions with a stub ML client: no database needed.
import { describe, expect, it, jest } from '@jest/globals';
import { checkFraud, hardRuleSignals, payeeRuleMax, PAYEE_RULE } from '../services/fraudDetectionService.js';
import { scoreTransaction, applyRuleFloor, GENERIC_ML_REASON } from '../services/scoringService.js';
import { plainScoring } from '../services/transactionService.js';
import { parsePrediction } from '../services/mlClient.js';
import { mlAnswer } from './helpers/fakeMlService.js';
import { SCORE_RULES, ML_SIGNAL_TYPES } from '../utils/enums.js';
import TransactionModel from '../models/TransactionModel.js';
import FraudAlertModel from '../models/FraudAlertModel.js';

const VPA = 'mule.collect01@ybl';
const VPA_PAYEE = { key: `vpa:${VPA}`, vpa: VPA };
const MERCHANT_PAYEE = { key: 'merchant:bookstore' };

// A quiet, known customer paying ₹500 at a usual place, hour and device: every older rule gives 0 points.
const TXN = {
  amount: 500, merchantName: 'BookStore', merchantCategory: 'RETAIL', paymentMethod: 'UPI', deviceId: 'known-device',
  location: { city: 'Mumbai', country: 'IN' }, timestamp: new Date('2026-01-15T06:00:00.000Z'), payee: VPA_PAYEE,
};
const PROFILE = {
  knownDeviceIds: ['known-device'], avgTransactionAmount: 1000, transactionVelocity: { perHour: 0, perDay: 1 },
  usualLocations: ['Mumbai'], usualHours: Array.from({ length: 24 }, (_, i) => i),
};
/** Nothing risky about the payee: paid before, old, few senders, not listed. */
const QUIET = { firstTimePayee: false, payeeAgeDays: 90, sendersLast24h: 1, inflowLast24h: 500, watchlisted: false };
const signals = (o = {}) => ({ ...QUIET, ...o });

const run = ({ transaction = {}, profile = PROFILE, payeeSignals = QUIET, thresholds = null } = {}) => checkFraud({
  transaction: { ...TXN, ...transaction }, behaviorProfile: profile, deviceReputation: null, thresholds, payeeSignals,
});
const payeeRow = (r) => r.breakdown.find((b) => b.rule === 'payee');

describe('payee rule — breakdown shape', () => {
  it('is the seventh rule: label "Payee risk", max 60, 0 points when nothing about the payee is risky', () => {
    const r = run();
    expect(r.breakdown.map((b) => b.rule)).toEqual([...SCORE_RULES]);
    expect(payeeRow(r)).toEqual({ rule: 'payee', label: 'Payee risk', points: 0, max: 60 });
    expect(r).toMatchObject({ fraudScore: 0, riskLevel: 'LOW', reasons: [], signals: [] });
  });

  it('unknown signals (lookup failed → null) and no argument at all both add 0 points', () => {
    const known = signals({ watchlisted: true, firstTimePayee: true, sendersLast24h: 9, payeeAgeDays: 0 });
    expect(payeeRow(run({ payeeSignals: null })).points).toBe(0);
    const omitted = checkFraud({ transaction: { ...TXN, amount: 9000 }, behaviorProfile: PROFILE, deviceReputation: null, thresholds: null });
    expect(payeeRow(omitted).points).toBe(0);
    expect(payeeRow(run({ payeeSignals: known })).points).toBeGreaterThan(0); // the same facts DO score when known
  });

  it('the constants are the documented ones', () => {
    expect(PAYEE_RULE).toEqual({
      watchlistPoints: 50, mulePoints: 25, muleMaxAgeDays: 7, muleMinSenders: 3, firstLargePoints: 10, largeRatio: 3, max: 60,
    });
    expect(Object.isFrozen(PAYEE_RULE)).toBe(true);
  });
});

describe('payee rule — watchlist', () => {
  it('a watchlisted payee alone is 50 points → HIGH → HOLD, alert type PAYEE_RISK', () => {
    const r = run({ payeeSignals: signals({ watchlisted: true }) });
    expect(payeeRow(r).points).toBe(50);
    expect(r).toMatchObject({ fraudScore: 50, riskLevel: 'HIGH', recommendedAction: 'HOLD', signals: ['PAYEE_RISK'] });
    expect(r.reasons).toEqual(['This payee is on the fraud watchlist (linked to reported fraud)']);
  });

  it('applies to merchant payees too (an analyst may list a merchant)', () => {
    const r = run({ transaction: { payee: MERCHANT_PAYEE }, payeeSignals: signals({ watchlisted: true }) });
    expect(r).toMatchObject({ fraudScore: 50, riskLevel: 'HIGH' });
  });

  it('still reaches HIGH when the admin moves the HIGH band above 50 (points and cap follow the band)', () => {
    const thresholds = { scoreThresholds: { mediumMin: 30, highMin: 70, criticalMin: 90 } };
    const r = run({ payeeSignals: signals({ watchlisted: true }), thresholds });
    expect(payeeRow(r)).toMatchObject({ points: 70, max: 70 });
    expect(r).toMatchObject({ fraudScore: 70, riskLevel: 'HIGH', recommendedAction: 'HOLD' });
    expect(payeeRuleMax({ highMin: 50 })).toBe(60);
    expect(payeeRuleMax({ highMin: 99 })).toBe(99);
  });
});

describe('payee rule — possible mule account (UPI IDs only)', () => {
  const MULE = { payeeAgeDays: 0, sendersLast24h: 3 };

  it('a UPI ID at most 7 days old paid by 3+ different customers in 24 h: +25 → MEDIUM (alert, approved)', () => {
    const r = run({ payeeSignals: signals(MULE) });
    expect(payeeRow(r).points).toBe(25);
    expect(r).toMatchObject({ fraudScore: 25, riskLevel: 'MEDIUM', recommendedAction: 'OTP', signals: ['PAYEE_RISK'] });
  });

  it.each([
    ['2 senders', { payeeAgeDays: 0, sendersLast24h: 2 }, 0],
    ['exactly 7 days old', { payeeAgeDays: 7, sendersLast24h: 3 }, 25],
    ['8 days old', { payeeAgeDays: 8, sendersLast24h: 50 }, 0],
  ])('boundary: %s → %i points', (_, o, points) => {
    expect(payeeRow(run({ payeeSignals: signals(o) })).points).toBe(points);
  });

  it('never for a merchant payee (a shop is normally paid by many customers)', () => {
    const r = run({ transaction: { payee: MERCHANT_PAYEE }, payeeSignals: signals({ payeeAgeDays: 0, sendersLast24h: 40 }) });
    expect(payeeRow(r).points).toBe(0);
  });

  it('the reason never reveals how many people paid the payee or how much it received', () => {
    const r = run({ payeeSignals: signals({ payeeAgeDays: 1, sendersLast24h: 17, inflowLast24h: 123456 }) });
    expect(r.reasons).toEqual(['This UPI ID is new and is receiving money from many different people, a pattern seen in mule accounts']);
    expect(r.reasons.join(' ')).not.toMatch(/17|1,23,456|123456/);
  });
});

describe('payee rule — first payment to a UPI ID with a large amount', () => {
  const FIRST = { firstTimePayee: true };

  it('more than 3× the usual average: +10, and with the amount rule (+15) the payment is MEDIUM', () => {
    const r = run({ transaction: { amount: 3500 }, payeeSignals: signals(FIRST) });
    expect(payeeRow(r).points).toBe(10);
    expect(r.breakdown.find((b) => b.rule === 'amount').points).toBe(15);
    expect(r).toMatchObject({ fraudScore: 25, riskLevel: 'MEDIUM', signals: ['AMOUNT_ANOMALY', 'PAYEE_RISK'] });
    expect(r.reasons).toContain('First payment to this UPI ID, and the amount ₹3,500 is much larger than this customer usually pays');
  });

  it('exactly 3× is not "more than"; a payee paid before never counts', () => {
    expect(payeeRow(run({ transaction: { amount: 3000 }, payeeSignals: signals(FIRST) })).points).toBe(0);
    expect(payeeRow(run({ transaction: { amount: 9000 }, payeeSignals: signals({ firstTimePayee: false }) })).points).toBe(0);
  });

  it('not without a history (every payee is new then) and not for a merchant payee', () => {
    expect(payeeRow(run({ transaction: { amount: 90000 }, profile: null, payeeSignals: signals(FIRST) })).points).toBe(0);
    expect(payeeRow(run({ transaction: { amount: 90000 }, profile: { ...PROFILE, avgTransactionAmount: 0 }, payeeSignals: signals(FIRST) })).points).toBe(0);
    expect(payeeRow(run({ transaction: { amount: 9000, payee: MERCHANT_PAYEE }, payeeSignals: signals(FIRST) })).points).toBe(0);
  });
});

describe('payee rule — cap and totals', () => {
  it('all three together are capped at 60; sum(points) === rawScore still holds', () => {
    const r = run({ transaction: { amount: 9000 }, payeeSignals: signals({ watchlisted: true, firstTimePayee: true, payeeAgeDays: 0, sendersLast24h: 5 }) });
    expect(payeeRow(r)).toMatchObject({ points: 60, max: 60 });
    expect(r.reasons).toHaveLength(4); // amount (3×) + three payee sentences
    expect(r.breakdown.reduce((s, b) => s + b.points, 0)).toBe(r.rawScore);
    expect(r.fraudScore).toBe(Math.min(100, r.rawScore));
  });

  it('random inputs: payee points within 0..max, one PAYEE_RISK signal at most, sum === rawScore', () => {
    let seed = 11;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    for (let i = 0; i < 300; i += 1) {
      const r = run({
        transaction: { amount: Math.round(rnd() * 20000) + 1, payee: rnd() > 0.3 ? VPA_PAYEE : MERCHANT_PAYEE },
        payeeSignals: rnd() > 0.1 ? signals({
          watchlisted: rnd() > 0.8, firstTimePayee: rnd() > 0.5,
          payeeAgeDays: Math.floor(rnd() * 15), sendersLast24h: Math.floor(rnd() * 6),
        }) : null,
      });
      const row = payeeRow(r);
      expect(row.points).toBeGreaterThanOrEqual(0);
      expect(row.points).toBeLessThanOrEqual(row.max);
      expect(r.signals.filter((s) => s === 'PAYEE_RISK').length).toBe(row.points > 0 ? 1 : 0);
      expect(r.breakdown.reduce((s, b) => s + b.points, 0)).toBe(r.rawScore);
    }
  });
});

describe('hardRuleSignals — the watchlisted payee', () => {
  it('is a hold signal without an ML feature; nothing for other payee facts', () => {
    expect(hardRuleSignals({ transaction: TXN, payeeSignals: signals({ watchlisted: true }) })).toEqual([{
      key: 'WATCHLISTED_PAYEE', type: 'PAYEE_RISK', reason: 'This payee is on the fraud watchlist (linked to reported fraud)', feature: null, hold: true,
    }]);
    expect(hardRuleSignals({ transaction: TXN, payeeSignals: signals({ firstTimePayee: true, payeeAgeDays: 0, sendersLast24h: 9 }) })).toEqual([]);
    expect(hardRuleSignals({ transaction: TXN, payeeSignals: null })).toEqual([]);
    expect(hardRuleSignals({ transaction: TXN })).toEqual([]); // older callers
  });
});

describe('applyRuleFloor — hold', () => {
  const bands = { mediumMin: 25, highMin: 50 };

  it('raises the ML score to the full rule score, at least the HIGH band', () => {
    expect(applyRuleFloor(3, 50, true, bands, true)).toBe(50);
    expect(applyRuleFloor(3, 100, true, bands, true)).toBe(100);  // no cap below HIGH (rules saw CRITICAL)
    expect(applyRuleFloor(3, 20, true, bands, true)).toBe(50);    // defensive: never below HIGH
    expect(applyRuleFloor(80, 50, true, bands, true)).toBeNull(); // the model is already higher
  });

  it('without hold the alert-only floor is unchanged', () => {
    expect(applyRuleFloor(3, 80, true, bands)).toBe(49);
    expect(applyRuleFloor(3, 80, true, bands, false)).toBe(49);
    expect(applyRuleFloor(3, 20, true, bands)).toBeNull();
  });
});

describe('scoreTransaction — watchlist hold with the ML model on', () => {
  const fakeClient = (answer) => ({ predict: jest.fn(async () => parsePrediction(mlAnswer(answer))), wakeUp: jest.fn(), status: jest.fn() });
  const WATCHED = signals({ watchlisted: true });
  const score = (client, payeeSignals = WATCHED, transaction = TXN) => scoreTransaction({
    transaction, behaviorProfile: PROFILE, deviceReputation: null, thresholds: null, payeeSignals, mlClient: client,
  });

  it('the model says LOW (it knows nothing about payees) → raised to HIGH, held, watchlist reason first', async () => {
    const out = await score(fakeClient({ fraudScore: 2, reasons: [], reasonFeatures: [] }));
    expect(out).toMatchObject({ fraudScore: 50, riskLevel: 'HIGH', recommendedAction: 'HOLD', signals: ['PAYEE_RISK'] });
    expect(out.reasons).toEqual(['This payee is on the fraud watchlist (linked to reported fraud)']);
    expect(out.scoring).toMatchObject({ engine: 'ML', ruleScore: 50, mlScore: 2, ruleFloor: true, watchlistHold: true, signals: ['PAYEE_RISK'] });
  });

  it('the model already rates it CRITICAL → its score stands, the watchlist is still named first', async () => {
    const out = await score(fakeClient({ fraudScore: 90 }));
    expect(out).toMatchObject({ fraudScore: 90, riskLevel: 'CRITICAL' });
    expect(out.scoring.ruleFloor).toBeUndefined();
    expect(out.scoring.watchlistHold).toBeUndefined();
    expect(out.reasons[0]).toBe('This payee is on the fraud watchlist (linked to reported fraud)');
    expect(out.reasons.slice(1)).toEqual(mlAnswer().reasons);
    expect(out.signals[0]).toBe('PAYEE_RISK');
    expect(out.signals).toEqual(expect.arrayContaining(['NEW_DEVICE', 'AMOUNT_ANOMALY']));
  });

  it('no generic "unusual combination" sentence next to the watchlist reason', async () => {
    const out = await score(fakeClient({ fraudScore: 60, reasons: [], reasonFeatures: [] }));
    expect(out.reasons).toEqual(['This payee is on the fraud watchlist (linked to reported fraud)']);
    expect(out.reasons).not.toContain(GENERIC_ML_REASON);
  });

  it('a mule-like or first-time payee is NOT a hold: the model decides (step 2b teaches it payees)', async () => {
    const out = await score(fakeClient({ fraudScore: 2, reasons: [], reasonFeatures: [] }), signals({ payeeAgeDays: 0, sendersLast24h: 6 }));
    expect(out).toMatchObject({ fraudScore: 2, riskLevel: 'LOW' });
    expect(out.scoring).toMatchObject({ ruleScore: 25, mlScore: 2 });
    expect(out.scoring.ruleFloor).toBeUndefined();
    expect(out.scoring.watchlistHold).toBeUndefined();
  });

  it('ML off → the rule result (watchlisted payee HIGH)', async () => {
    const out = await score(null);
    expect(out).toMatchObject({ fraudScore: 50, riskLevel: 'HIGH', scoring: { engine: 'RULES', ruleScore: 50 } });
  });

  it('an ordinary policy floor (casino) is not marked as a watchlist hold', async () => {
    const casino = { ...TXN, merchantCategory: 'CASINO' };
    const out = await score(fakeClient({ fraudScore: 2, reasons: [], reasonFeatures: [] }), QUIET, casino);
    expect(out.scoring).toMatchObject({ ruleFloor: true, ruleScore: 35 });
    expect(out.scoring.watchlistHold).toBeUndefined();
    expect(out.riskLevel).toBe('MEDIUM'); // the alert-only floor: capped below HIGH
  });

  it('plainScoring passes watchlistHold to the API and leaves it out otherwise', () => {
    expect(plainScoring({ engine: 'ML', ruleScore: 50, mlScore: 2, ruleFloor: true, watchlistHold: true }))
      .toEqual({ engine: 'ML', ruleScore: 50, mlScore: 2, ruleFloor: true, watchlistHold: true });
    expect(plainScoring({ engine: 'ML', ruleScore: 35, mlScore: 2, ruleFloor: true })).not.toHaveProperty('watchlistHold');
  });

  it('step 2b: known payee signals go to the service as the v2 payload (15 v1 keys + 5 payee keys); unknown → v1', async () => {
    const client = fakeClient({ fraudScore: 2, reasons: [], reasonFeatures: [] });
    await score(client);
    const [features] = client.predict.mock.calls[0];
    expect(Object.keys(features)).toHaveLength(20);
    expect(features).toMatchObject({ firstTimePayee: 0, payeeAgeDays: 90, sendersLast24h: 1, payeeIsVpa: 1, payeeWatchlisted: 1 });
    await score(client, null);
    expect(Object.keys(client.predict.mock.calls[1][0])).toHaveLength(15);
  });
});

describe('schemas accept the new values', () => {
  it('breakdown rule "payee", alert type PAYEE_RISK, ML signal PAYEE_RISK', () => {
    expect(TransactionModel.schema.path('scoreBreakdown').schema.path('rule').enumValues).toEqual([...SCORE_RULES]);
    expect(FraudAlertModel.schema.path('alertType').enumValues).toContain('PAYEE_RISK');
    expect(ML_SIGNAL_TYPES).toContain('PAYEE_RISK');
  });

  it('a stored seven-row breakdown and a PAYEE_RISK alert validate (no database needed)', async () => {
    const r = run({ payeeSignals: signals({ watchlisted: true }) });
    const txn = new TransactionModel({
      userId: '64b000000000000000000001', amount: 500, merchantName: 'BookStore', paymentMethod: 'UPI', deviceId: 'd',
      fraudScore: r.fraudScore, riskLevel: r.riskLevel, recommendedAction: r.recommendedAction, status: 'HELD',
      scoreBreakdown: r.breakdown, payee: VPA_PAYEE,
      scoring: { engine: 'ML', ruleScore: 50, mlScore: 2, ruleFloor: true, signals: ['PAYEE_RISK'] },
    });
    await expect(txn.validate()).resolves.toBeUndefined();
    txn.scoring.signals = ['NOT_A_SIGNAL'];
    await expect(txn.validate()).rejects.toThrow(/signals/); // the enum really is checked
    const alert = new FraudAlertModel({
      transactionId: '64b000000000000000000002', userId: '64b000000000000000000001', alertType: 'PAYEE_RISK',
      riskLevel: 'HIGH', fraudScore: 50, reasons: r.reasons, status: 'OPEN',
    });
    await expect(alert.validate()).resolves.toBeUndefined();
  });
});
