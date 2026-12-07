// tests/tejas.challenger.api.test.js — TEJAS D5 step 2b-2 in the real pipeline (database): the v2 payload, the stored
// challenger opinion, what customers and analysts see, and the Model Insights sections for v2 and the watchlist hold.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import jwt from 'jsonwebtoken';
import supertest from 'supertest';
import { connectTestDB, disconnectTestDB, clearCollections } from './setup.js';
import { seedUser, seedAnalyst, seedAdmin, uniqueEmail } from './helpers/seedUser.js';
import { seedTransaction } from './helpers/seedTransaction.js';
import { seedConfig } from './helpers/seedConfig.js';
import { loginAgent } from './helpers/authAgent.js';
import TransactionModel from '../models/TransactionModel.js';
import FraudAlertModel from '../models/FraudAlertModel.js';
import FraudCaseModel from '../models/FraudCaseModel.js';
import { createWithSequentialId } from '../utils/generateSequentialId.js';
import { setMlClientForTests } from '../services/scoringService.js';
import { parsePrediction } from '../services/mlClient.js';
import { mlAnswer } from './helpers/fakeMlService.js';
import { ML_FEATURE_KEYS, ML_PAYEE_FEATURE_KEYS } from '../utils/enums.js';
import app from '../app.js';

beforeAll(connectTestDB);
afterAll(disconnectTestDB);
beforeEach(async () => { await clearCollections(); await seedConfig(); });
afterEach(() => setMlClientForTests(undefined));

const CHALLENGER = {
  modelVersion: 'fg-xgb-2.0.0', fraudProbability: 0.62, fraudScore: 62,
  reasons: ['First payment to this payee', 'The payee is a new account'], reasonFeatures: ['firstTimePayee', 'payeeAgeDays'],
};
const txn = (o = {}) => ({
  amount: 500, merchantName: 'New Friend', merchantCategory: 'GENERAL', paymentMethod: 'UPI',
  location: { city: 'Mumbai', country: 'IN' }, deviceId: 'dev-ch', payeeVpa: 'new.friend77@okaxis', ...o,
});
const pay = (agent, body) => agent.post('/customer-api/transactions').send(body);

/** The ML service answers v1 = `score`, plus the challenger block when the payload had payee keys. */
function useModel(score, challenger = CHALLENGER) {
  const predict = jest.fn(async (features) => parsePrediction({
    ...mlAnswer({ fraudScore: score }),
    ...(challenger && 'firstTimePayee' in features ? { challenger } : {}),
  }));
  setMlClientForTests({ predict, wakeUp: jest.fn(), wakeUpIfIdle: jest.fn(), status: jest.fn() });
  return predict;
}
async function customer(prefix = 'c') {
  const { user, password } = await seedUser({ email: uniqueEmail(prefix) });
  return { user, agent: await loginAgent(user.email, password) };
}
async function analyst() {
  const { user, password } = await seedAnalyst({ email: uniqueEmail('an') });
  return { user, agent: await loginAgent(user.email, password) };
}
const OTHERS = /sendersLast24h|inflowLast24h|payeeAgeDays|challenger|fg-xgb-2/;

describe('submit: v2 payload and the stored challenger', () => {
  it('sends the 20-key payload, stores v2\'s opinion, and v1 alone decides', async () => {
    const predict = useModel(3);
    const c = await customer();
    const res = await pay(c.agent, txn());
    expect(res.status).toBe(201);
    expect(Object.keys(predict.mock.calls[0][0])).toEqual([...ML_FEATURE_KEYS, ...ML_PAYEE_FEATURE_KEYS]);
    expect(predict.mock.calls[0][0]).toMatchObject({ firstTimePayee: 1, payeeAgeDays: 0, sendersLast24h: 0, payeeIsVpa: 1, payeeWatchlisted: 0 });

    // v2 says 62 (HIGH) — the payment is still v1's LOW, approved, without an alert
    expect(res.body.data).toMatchObject({ fraudScore: 3, riskLevel: 'LOW', status: 'APPROVED', fraudAlert: null });
    expect(JSON.stringify(res.body.data)).not.toMatch(OTHERS);
    const stored = await TransactionModel.findById(res.body.data.id).lean();
    expect(stored.scoring.challenger).toEqual({
      modelVersion: 'fg-xgb-2.0.0', mlScore: 62, fraudProbability: 0.62,
      reasons: CHALLENGER.reasons, reasonFeatures: CHALLENGER.reasonFeatures,
    });
  });

  it('an ML service without the challenger (or switched off) → nothing stored, nothing changes', async () => {
    useModel(3, null);
    const c = await customer();
    const res = await pay(c.agent, txn());
    expect(res.body.data).toMatchObject({ fraudScore: 3, status: 'APPROVED' });
    expect((await TransactionModel.findById(res.body.data.id).lean()).scoring).not.toHaveProperty('challenger');
  });

  it('a malformed challenger block is dropped; the payment is still ML-scored', async () => {
    useModel(3, { ...CHALLENGER, fraudScore: 'high' });
    const c = await customer();
    const res = await pay(c.agent, txn());
    expect(res.body.data.scoring).toMatchObject({ engine: 'ML', mlScore: 3 });
    expect((await TransactionModel.findById(res.body.data.id).lean()).scoring).not.toHaveProperty('challenger');
  });
});

describe('what customers and analysts see', () => {
  it('customer detail: no challenger, only the customer\'s own payee view (fixes the step 1 detail route)', async () => {
    useModel(3);
    const c = await customer();
    const id = (await pay(c.agent, txn())).body.data.id;
    const res = await c.agent.get(`/customer-api/transactions/${id}`);
    expect(res.status).toBe(200);
    const t = res.body.data.transaction;
    expect(t.payeeSignals).toEqual({ firstTimePayee: true, watchlisted: false });
    expect(t.scoring).toMatchObject({ engine: 'ML', mlScore: 3 });
    expect(t).not.toHaveProperty('idempotencyKey');
    expect(JSON.stringify(res.body)).not.toMatch(OTHERS);
    expect(t).toMatchObject({ publicId: expect.stringMatching(/^TXN-/), payee: { vpa: 'new.friend77@okaxis' }, amount: 500 });
  });

  it('customer fraud-alert detail and acknowledge embed only the payment fields the alerts page shows', async () => {
    useModel(30);                                                      // MEDIUM: an OPEN alert
    const c = await customer();
    const submitted = await pay(c.agent, txn());
    expect(submitted.body.data).toMatchObject({ riskLevel: 'MEDIUM', status: 'PENDING_STEP_UP' });
    const alertId = submitted.body.data.fraudAlert.id;
    // TEJAS D3: a payment waiting for its code cannot be acknowledged; treat this one as an older, approved MEDIUM payment
    await TransactionModel.updateOne({ _id: submitted.body.data.id }, { $set: { status: 'APPROVED' } });

    const detail = await c.agent.get(`/customer-api/fraud-alerts/${alertId}`);
    expect(detail.status).toBe(200);
    const embedded = detail.body.data.transactionId;
    expect(embedded).toMatchObject({ publicId: expect.any(String), amount: 500, merchantName: 'New Friend', status: 'APPROVED' });
    for (const hidden of ['payeeSignals', 'scoring', 'deviceId', 'ipAddress', 'scoreBreakdown']) expect(embedded).not.toHaveProperty(hidden);

    const ack = await c.agent.patch(`/customer-api/fraud-alerts/${alertId}/acknowledge`).send({});
    expect(ack.status).toBe(200);
    expect(ack.body.data.transactionId).not.toHaveProperty('payeeSignals');
    expect(ack.body.data.transactionId).not.toHaveProperty('scoring');
    expect(ack.body.data.transactionId.merchantName).toBe('New Friend');
  });

  it('the analyst sees the challenger on the flagged payment', async () => {
    useModel(88);                                                      // v1 CRITICAL → blocked, flagged
    const c = await customer();
    const id = (await pay(c.agent, txn())).body.data.id;
    const { agent } = await analyst();
    const res = await agent.get(`/analyst-api/flagged-transactions/${id}`);
    expect(res.status).toBe(200);
    expect(res.body.data.transaction.scoring.challenger).toMatchObject({ modelVersion: 'fg-xgb-2.0.0', mlScore: 62 });
    expect(res.body.data.transaction.payeeSignals).toHaveProperty('sendersLast24h'); // analysts keep the full signals
  });
});

describe('GET /admin-api/model-insights — challenger and watchlist hold', () => {
  const as = (user) => {
    const token = jwt.sign({ id: user._id, iatMs: Date.now() }, process.env.JWT_SECRET, { expiresIn: '1h' });
    return { get: (url) => supertest(app).get(url).set('Cookie', `token=${token}`) };
  };
  const ch = (mlScore) => ({ modelVersion: 'fg-xgb-2.0.0', mlScore, fraudProbability: mlScore / 100, reasons: [], reasonFeatures: [] });

  it('compares v1 and v2 on real and demo payments apart, and reports the watchlist hold', async () => {
    const { user } = await seedUser();
    const { user: admin } = await seedAdmin();
    const { user: an } = await seedAnalyst({ email: uniqueEmail('an') });
    const seed = (o) => seedTransaction({ userId: user._id, ...o });

    await seed({ fraudScore: 3, scoring: { engine: 'ML', ruleScore: 0, mlScore: 3, challenger: ch(4) } });         // agree LOW
    const fraud = await seed({
      fraudScore: 80, riskLevel: 'CRITICAL', status: 'BLOCKED', recommendedAction: 'BLOCK',
      scoring: { engine: 'ML', ruleScore: 30, mlScore: 80, challenger: ch(91) },
    });                                                                                                           // agree CRITICAL
    const missed = await seed({ fraudScore: 10, scoring: { engine: 'ML', ruleScore: 0, mlScore: 10, challenger: ch(66) } }); // v2 HIGH
    await seed({ fraudScore: 5, isSimulated: true, scoring: { engine: 'ML', ruleScore: 0, mlScore: 5, challenger: ch(70) } }); // demo
    await seed({ fraudScore: 7, scoring: { engine: 'ML', ruleScore: 0, mlScore: 7 } });                         // no challenger
    // a watchlisted payee: held by the hold, then dismissed (an honest UPI ID wrongly listed)
    const held = await seed({
      fraudScore: 50, riskLevel: 'HIGH', status: 'HELD', recommendedAction: 'HOLD',
      payeeSignals: { firstTimePayee: false, payeeAgeDays: 30, sendersLast24h: 1, inflowLast24h: 500, watchlisted: true },
      scoring: { engine: 'ML', ruleScore: 50, mlScore: 2, ruleFloor: true, watchlistHold: true, challenger: ch(3) },
    });

    const close = async (t, status) => {
      const alert = await FraudAlertModel.create({ transactionId: t._id, userId: user._id, alertType: 'COMPOSITE', riskLevel: 'HIGH', fraudScore: t.fraudScore, reasons: ['x'], status: 'REVIEWED' });
      await createWithSequentialId(FraudCaseModel, 'publicId', 'CASE', {
        fraudAlertId: alert._id, transactionId: t._id, userId: user._id, assignedAnalystId: an._id, status, resolvedAt: new Date(),
      });
    };
    await close(fraud, 'RESOLVED');
    await close(held, 'DISMISSED');

    const res = await as(admin).get('/admin-api/model-insights');
    expect(res.status).toBe(200);
    const { challenger, watchlistHold } = res.body.data;
    expect(challenger.modelVersions).toEqual([{ modelVersion: 'fg-xgb-2.0.0', payments: 5 }]);
    expect(challenger.agreement.real).toMatchObject({ payments: 4, agree: 3, v2Higher: 1, v1Higher: 0 });
    expect(challenger.agreement.real.matrix.HIGH.LOW).toBe(1);
    expect(challenger.agreement.demo).toMatchObject({ payments: 1, v2Higher: 1 });
    expect(challenger.disagreements[0]).toMatchObject({ publicId: missed.publicId, v1Score: 10, v2Score: 66, v1Band: 'LOW', v2Band: 'HIGH', demo: false });
    expect(challenger.disagreements.at(-1)).toMatchObject({ demo: true, v2Score: 70 });   // demo after real
    expect(challenger.outcomes.real).toEqual({
      cases: 2,
      confirmedFraud: { total: 1, v1Flagged: 1, v2Flagged: 1 },
      falseAlarm: { total: 1, v1Flagged: 0, v2Flagged: 0 },
    });
    expect(watchlistHold.real).toEqual({ payments: 1, raisedByHold: 1, held: 1, blocked: 0, approved: 0, confirmedFraud: 0, falseAlarm: 1 });
    expect(watchlistHold.demo.payments).toBe(0);
  });

  it('an empty window has empty sections', async () => {
    const { user: admin } = await seedAdmin();
    const d = (await as(admin).get('/admin-api/model-insights?days=7')).body.data;
    expect(d.challenger).toMatchObject({ modelVersions: [], disagreements: [], agreement: { real: { payments: 0 }, demo: { payments: 0 } } });
    expect(d.watchlistHold.real).toMatchObject({ payments: 0, raisedByHold: 0 });
  });
});
