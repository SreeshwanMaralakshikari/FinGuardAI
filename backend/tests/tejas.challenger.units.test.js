// tests/tejas.challenger.units.test.js — TEJAS D5 step 2b-2: the backend sends the payee signals (v2 payload),
// stores the challenger model v2's opinion next to v1's, keeps it (and other customers' payee numbers) out of the
// customer's view, and Model Insights compares the two models and the watchlist hold. No database needed.
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { buildMlFeatures, buildPayeeFeatures } from '../services/mlFeatureBuilder.js';
import { createMlClient, parseChallenger, parsePrediction, PAYEE_RETRY_MS } from '../services/mlClient.js';
import { scoreTransaction, challengerOpinion } from '../services/scoringService.js';
import { plainScoring, customerTransactionView, buildTransactionResponse } from '../services/transactionService.js';
import {
  challengerAgreement, challengerOutcomes, watchlistHoldSummary,
} from '../services/modelInsightsService.js';
import { mlAnswer, startFakeMlService, FAKE_ML_KEY } from './helpers/fakeMlService.js';
import { ML_FEATURE_KEYS, ML_PAYEE_FEATURE_KEYS, ML_CHALLENGER_FEATURE_KEYS } from '../utils/enums.js';
import TransactionModel from '../models/TransactionModel.js';

const TXN = {
  amount: 500, merchantName: 'Friend', merchantCategory: 'GENERAL', paymentMethod: 'UPI', deviceId: 'd1',
  location: { city: 'Mumbai', country: 'IN' }, timestamp: new Date('2026-01-15T06:00:00.000Z'),
  payee: { key: 'vpa:new.friend77@okaxis', vpa: 'new.friend77@okaxis' },
};
const SIGNALS = { firstTimePayee: true, payeeAgeDays: 2, sendersLast24h: 4, inflowLast24h: 9000, watchlisted: false };
const build = (payeeSignals, transaction = TXN) => buildMlFeatures({
  transaction, behaviorProfile: null, deviceReputation: null, velocity: { perHour: 0, perDay: 0 }, highRiskMerchants: [],
  payeeSignals,
});
const CHALLENGER = {
  modelVersion: 'fg-xgb-2.0.0', fraudProbability: 0.41, fraudScore: 41,
  reasons: ['First payment to this payee', 'The payee is a new account'], reasonFeatures: ['firstTimePayee', 'payeeAgeDays'],
};
const BANDS = { mediumMin: 25, highMin: 50, criticalMin: 75 };

describe('the v2 contract keys', () => {
  it('are the 15 v1 keys followed by the five payee signals of ml-service/app/features.py', () => {
    expect(ML_PAYEE_FEATURE_KEYS).toEqual(['firstTimePayee', 'payeeAgeDays', 'sendersLast24h', 'payeeIsVpa', 'payeeWatchlisted']);
    expect(ML_CHALLENGER_FEATURE_KEYS).toEqual([...ML_FEATURE_KEYS, ...ML_PAYEE_FEATURE_KEYS]);
  });
});

describe('buildPayeeFeatures / buildMlFeatures', () => {
  it('known signals → the five payee keys (0/1 flags, whole numbers); inflow is never sent', () => {
    expect(buildPayeeFeatures(TXN, SIGNALS)).toEqual({
      firstTimePayee: 1, payeeAgeDays: 2, sendersLast24h: 4, payeeIsVpa: 1, payeeWatchlisted: 0,
    });
    const features = build(SIGNALS);
    expect(Object.keys(features)).toEqual([...ML_FEATURE_KEYS, ...ML_PAYEE_FEATURE_KEYS]);
    expect(features).not.toHaveProperty('inflowLast24h');
  });

  it('unknown signals (lookup failed) → exactly the v1 payload', () => {
    expect(buildPayeeFeatures(TXN, null)).toBeNull();
    expect(Object.keys(build(null))).toEqual([...ML_FEATURE_KEYS]);
    expect(Object.keys(build(undefined))).toEqual([...ML_FEATURE_KEYS]);
  });

  it('a merchant payee is not a UPI ID; odd values are clamped to the contract', () => {
    expect(buildPayeeFeatures({ payee: { key: 'merchant:bookstore' } }, { ...SIGNALS, watchlisted: true }))
      .toMatchObject({ payeeIsVpa: 0, payeeWatchlisted: 1 });
    expect(buildPayeeFeatures(TXN, { firstTimePayee: 'yes', payeeAgeDays: 99_999, sendersLast24h: -3, watchlisted: 1 }))
      .toEqual({ firstTimePayee: 0, payeeAgeDays: 36_500, sendersLast24h: 0, payeeIsVpa: 1, payeeWatchlisted: 0 });
    expect(buildPayeeFeatures(TXN, { payeeAgeDays: 2.9, sendersLast24h: Number.NaN }))
      .toMatchObject({ payeeAgeDays: 2, sendersLast24h: 0 });
  });
});

describe('parseChallenger / parsePrediction', () => {
  it('a valid block is kept (only the known fields)', () => {
    expect(parseChallenger({ ...CHALLENGER, extra: 1 })).toEqual(CHALLENGER);
    expect(parsePrediction({ ...mlAnswer(), challenger: CHALLENGER }).challenger).toEqual(CHALLENGER);
  });

  it.each([
    ['missing', undefined],
    ['not an object', 'x'],
    ['an array', [CHALLENGER]],
    ['bad version', { ...CHALLENGER, modelVersion: '' }],
    ['probability > 1', { ...CHALLENGER, fraudProbability: 1.2 }],
    ['score not whole', { ...CHALLENGER, fraudScore: 41.5 }],
    ['score > 100', { ...CHALLENGER, fraudScore: 101 }],
    ['reasons not strings', { ...CHALLENGER, reasons: [1, 2] }],
    ['unknown reason feature', { ...CHALLENGER, reasonFeatures: ['firstTimePayee', 'inflowLast24h'] }],
    ['reason / feature count mismatch', { ...CHALLENGER, reasonFeatures: ['firstTimePayee'] }],
  ])('a %s block is dropped and v1 is still accepted', (_, block) => {
    expect(parseChallenger(block)).toBeNull();
    const out = parsePrediction({ ...mlAnswer({ fraudScore: 12 }), challenger: block });
    expect(out).toMatchObject({ fraudScore: 12, challenger: null });
  });
});

describe('mlClient — v2 payloads and an older ML service', () => {
  let fake;
  beforeAll(async () => { fake = await startFakeMlService(); });
  afterAll(async () => { await fake.close(); });

  const client = (now = () => 1_000_000) => createMlClient({
    url: fake.url, apiKey: FAKE_ML_KEY, timeoutMs: 2000, cooldownMs: 60_000, now,
    logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn() },
  });
  const v2 = () => build(SIGNALS);

  it('sends the payload as built and returns the challenger opinion', async () => {
    fake.requests.length = 0;
    fake.respondWith(() => ({ status: 200, body: { ...mlAnswer({ fraudScore: 7 }), challenger: CHALLENGER } }));
    const out = await client().predict(v2());
    expect(fake.requests[0].body.features).toEqual(v2());
    expect(out).toMatchObject({ fraudScore: 7, challenger: CHALLENGER });
  });

  it('422 on a v2 payload (service from before step 2b): retried at once without payee keys, then v1 only for 30 min', async () => {
    fake.requests.length = 0;
    fake.respondWith((features) => ('firstTimePayee' in features
      ? { status: 422, body: { error: { fields: { firstTimePayee: 'unknown feature' } } } }
      : { status: 200, body: mlAnswer({ fraudScore: 9 }) }));
    let t = 1_000_000;
    const c = client(() => t);
    expect((await c.predict(v2())).fraudScore).toBe(9);
    expect(fake.requests.map((r) => Object.keys(r.body.features).length)).toEqual([20, 15]);
    expect(c.status().coolingDown).toBe(false);                 // a contract mismatch is no outage

    await c.predict(v2());                                       // within 30 min: straight to v1
    expect(fake.requests.map((r) => Object.keys(r.body.features).length)).toEqual([20, 15, 15]);

    t += PAYEE_RETRY_MS + 1;                                     // later: payee keys are tried again
    await c.predict(v2());
    expect(Object.keys(fake.requests.at(-2).body.features)).toHaveLength(20);
  });

  it('a 422 on a v1 payload is still a CONTRACT error (no retry)', async () => {
    fake.requests.length = 0;
    fake.respondWith(() => ({ status: 422, body: {} }));
    await expect(client().predict(build(null))).rejects.toMatchObject({ code: 'CONTRACT' });
    expect(fake.requests).toHaveLength(1);
  });
});

describe('scoreTransaction — the challenger decides nothing', () => {
  const fakeClient = (body) => ({ predict: jest.fn(async () => parsePrediction(body)), wakeUp: jest.fn(), status: jest.fn() });
  const score = (client, payeeSignals = SIGNALS) => scoreTransaction({
    transaction: TXN, behaviorProfile: null, deviceReputation: null, thresholds: null, payeeSignals, mlClient: client,
  });

  it('stores v2\'s opinion; score, level, reasons and signals come from v1 exactly as without it', async () => {
    const withV2 = await score(fakeClient({ ...mlAnswer({ fraudScore: 3, reasons: [], reasonFeatures: [] }), challenger: { ...CHALLENGER, fraudScore: 95 } }));
    const without = await score(fakeClient(mlAnswer({ fraudScore: 3, reasons: [], reasonFeatures: [] })));
    expect(withV2.scoring.challenger).toEqual({
      modelVersion: 'fg-xgb-2.0.0', mlScore: 95, fraudProbability: 0.41,
      reasons: CHALLENGER.reasons, reasonFeatures: CHALLENGER.reasonFeatures,
    });
    const { challenger: _v2, ...rest } = withV2.scoring;
    expect(rest).toEqual({ ...without.scoring, mlLatencyMs: rest.mlLatencyMs });
    for (const key of ['fraudScore', 'riskLevel', 'recommendedAction', 'reasons', 'signals']) expect(withV2[key]).toEqual(without[key]);
    expect(withV2).toMatchObject({ fraudScore: 3, riskLevel: 'LOW' });
    expect(without.scoring).not.toHaveProperty('challenger');
  });

  it('rules engine (ML off or failed) → no challenger', async () => {
    expect((await score(null)).scoring).not.toHaveProperty('challenger');
    const failing = { predict: jest.fn(async () => { throw new Error('boom'); }), wakeUp: jest.fn(), status: jest.fn() };
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect((await score(failing)).scoring).not.toHaveProperty('challenger');
    quiet.mockRestore();
  });

  it('challengerOpinion is the stored shape', () => {
    expect(challengerOpinion(CHALLENGER)).toEqual({
      modelVersion: 'fg-xgb-2.0.0', mlScore: 41, fraudProbability: 0.41, reasons: CHALLENGER.reasons, reasonFeatures: CHALLENGER.reasonFeatures,
    });
  });
});

describe('the customer never sees the challenger or other customers\' payee numbers', () => {
  const stored = {
    _id: '64b000000000000000000001', publicId: 'TXN-2026-00001', amount: 500, status: 'APPROVED', riskLevel: 'LOW',
    scoring: { engine: 'ML', ruleScore: 0, mlScore: 3, modelVersion: 'fg-xgb-1.1.0', challenger: challengerOpinion(CHALLENGER) },
    payee: { key: 'vpa:new.friend77@okaxis', vpa: 'new.friend77@okaxis' },
    payeeSignals: { ...SIGNALS },
    idempotencyKey: 'secret-key',
  };

  it('plainScoring (submit response) has no challenger', () => {
    expect(plainScoring(stored.scoring)).not.toHaveProperty('challenger');
    expect(JSON.stringify(buildTransactionResponse(stored, null))).not.toMatch(/challenger|fg-xgb-2|sendersLast24h|inflowLast24h|payeeAgeDays/);
  });

  it('customerTransactionView (detail page) drops the challenger and keeps only the customer\'s own payee view', () => {
    const view = customerTransactionView(stored);
    expect(view.scoring).toEqual({ engine: 'ML', ruleScore: 0, mlScore: 3, modelVersion: 'fg-xgb-1.1.0' });
    expect(view.payeeSignals).toEqual({ firstTimePayee: true, watchlisted: false });
    expect(view).not.toHaveProperty('idempotencyKey');
    expect(view).toMatchObject({ publicId: 'TXN-2026-00001', payee: stored.payee, amount: 500 });
    expect(stored.scoring.challenger).toBeDefined();          // the input is not changed
    expect(stored.payeeSignals.sendersLast24h).toBe(4);
  });

  it('works on a mongoose document and on payments without scoring or payee data', () => {
    const doc = new TransactionModel({
      userId: '64b000000000000000000002', amount: 500, merchantName: 'X', paymentMethod: 'UPI', deviceId: 'd',
      fraudScore: 3, riskLevel: 'LOW', recommendedAction: 'APPROVE', status: 'APPROVED',
      scoring: stored.scoring, payeeSignals: stored.payeeSignals,
    });
    const view = customerTransactionView(doc);
    expect(view.scoring).not.toHaveProperty('challenger');
    expect(view.payeeSignals).toEqual({ firstTimePayee: true, watchlisted: false });
    const old = customerTransactionView({ _id: 'x', amount: 1 });
    expect(old).toEqual({ _id: 'x', amount: 1 });
  });

  it('the stored challenger validates against the schema; unknown reason features are refused', async () => {
    const doc = new TransactionModel({
      userId: '64b000000000000000000002', amount: 500, merchantName: 'X', paymentMethod: 'UPI', deviceId: 'd',
      fraudScore: 3, riskLevel: 'LOW', recommendedAction: 'APPROVE', status: 'APPROVED', scoring: stored.scoring,
    });
    await expect(doc.validate()).resolves.toBeUndefined();
    doc.scoring.challenger.reasonFeatures = ['inflowLast24h'];
    await expect(doc.validate()).rejects.toThrow(/reasonFeatures/);
  });
});

describe('Model Insights — challenger and watchlist hold (pure parts)', () => {
  it('challengerAgreement: bands of v2 (rows) vs v1 (columns), real and demo apart', () => {
    const out = challengerAgreement([
      { v1: 3, v2: 4, isSimulated: undefined, count: 10 },   // LOW / LOW
      { v1: 10, v2: 60, isSimulated: null, count: 2 },       // v2 HIGH, v1 LOW
      { v1: 80, v2: 30, isSimulated: undefined, count: 1 },  // v2 MEDIUM, v1 CRITICAL
      { v1: 5, v2: 90, isSimulated: true, count: 4 },        // demo
    ], BANDS);
    expect(out.real).toMatchObject({ payments: 13, agree: 10, v2Higher: 2, v1Higher: 1 });
    expect(out.real.matrix.HIGH.LOW).toBe(2);
    expect(out.real.meanAbsDifference).toBe(Math.round(((1 * 10 + 50 * 2 + 50) / 13) * 10) / 10);
    expect(out.demo).toMatchObject({ payments: 4, v2Higher: 4, meanAbsDifference: 85 });
    expect(challengerAgreement([], BANDS).real).toMatchObject({ payments: 0, meanAbsDifference: null });
  });

  it('challengerOutcomes: who would have flagged the confirmed fraud and the false alarms (own score ≥ HIGH)', () => {
    const tx = (v1, v2, isSimulated) => ({ isSimulated, scoring: { mlScore: v1, challenger: { mlScore: v2 } } });
    const out = challengerOutcomes([
      { status: 'RESOLVED', tx: tx(80, 90) },
      { status: 'RESOLVED', tx: tx(20, 70) },
      { status: 'DISMISSED', tx: tx(60, 10) },
      { status: 'DISMISSED', tx: tx(60, 55, true) },
      { status: 'RESOLVED', tx: { scoring: { mlScore: 80 } } },     // no challenger: not counted
      { status: 'RESOLVED', tx: undefined },
    ], BANDS);
    expect(out.real).toEqual({
      cases: 3,
      confirmedFraud: { total: 2, v1Flagged: 1, v2Flagged: 2 },
      falseAlarm: { total: 1, v1Flagged: 1, v2Flagged: 0 },
    });
    expect(out.demo.falseAlarm).toEqual({ total: 1, v1Flagged: 1, v2Flagged: 1 });
  });

  it('watchlistHoldSummary: decisions and closed cases of payments to a watchlisted payee', () => {
    const out = watchlistHoldSummary(
      [
        { isSimulated: undefined, status: 'HELD', hold: true, count: 3 },
        { isSimulated: undefined, status: 'BLOCKED', hold: undefined, count: 1 },
        { isSimulated: undefined, status: 'APPROVED', hold: undefined, count: 2 },
        { isSimulated: true, status: 'HELD', hold: true, count: 5 },
      ],
      [
        { status: 'RESOLVED', tx: { payeeSignals: { watchlisted: true } } },
        { status: 'DISMISSED', tx: { payeeSignals: { watchlisted: true } } },
        { status: 'DISMISSED', tx: { payeeSignals: { watchlisted: true } } },
        { status: 'RESOLVED', tx: { payeeSignals: { watchlisted: false } } },
        { status: 'RESOLVED', tx: { isSimulated: true, payeeSignals: { watchlisted: true } } },
      ],
    );
    expect(out.real).toEqual({ payments: 6, raisedByHold: 3, held: 3, blocked: 1, approved: 2, confirmedFraud: 1, falseAlarm: 2 });
    expect(out.demo).toEqual({ payments: 5, raisedByHold: 5, held: 5, blocked: 0, approved: 0, confirmedFraud: 1, falseAlarm: 0 });
  });
});
