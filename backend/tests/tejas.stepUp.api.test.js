// tests/tejas.stepUp.api.test.js — TEJAS D3, the security check of a MEDIUM payment, in the real pipeline (database):
// the code as a simulated SMS, verify / wrong codes / new code / cancel / time-out, what the customer, the analyst and
// Model Insights see, and that the code itself is never stored or returned.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { connectTestDB, disconnectTestDB, clearCollections } from './setup.js';
import { seedUser, seedAnalyst, seedAdmin, uniqueEmail } from './helpers/seedUser.js';
import { seedConfig } from './helpers/seedConfig.js';
import { loginAgent } from './helpers/authAgent.js';
import TransactionModel from '../models/TransactionModel.js';
import FraudAlertModel from '../models/FraudAlertModel.js';
import NotificationModel from '../models/NotificationModel.js';
import AuditLogModel from '../models/AuditLogModel.js';
import UserModel from '../models/UserModel.js';
import BehaviorProfileModel from '../models/BehaviorProfileModel.js';
import DeviceReputationModel from '../models/DeviceReputationModel.js';
import { expireDueStepUps, FAILED_REASON } from '../services/stepUpService.js';

beforeAll(connectTestDB);
afterAll(disconnectTestDB);
beforeEach(async () => {
  await clearCollections();
  await seedConfig({ velocityLimit: { maxPerHour: 100, maxPerDay: 100 } }); // several payments per customer, no velocity points
});

const casino = (o = {}) => ({
  amount: 500, merchantName: 'Casino Royal', merchantCategory: 'CASINO', paymentMethod: 'UPI',
  location: { city: 'Mumbai', country: 'IN' }, deviceId: 'dev-su', ...o,
}); // 35 points → MEDIUM
const pay = (agent, body = casino()) => agent.post('/customer-api/transactions').send(body);
const url = (id, action = '') => `/customer-api/transactions/${id}/step-up${action ? `/${action}` : ''}`;
const verify = (agent, id, code) => agent.post(url(id, 'verify')).send({ code });

async function customer(prefix = 'su') {
  const { user, password } = await seedUser({ email: uniqueEmail(prefix) });
  return { user, agent: await loginAgent(user.email, password) };
}
/** The code from the newest simulated SMS of this payment (what the customer reads). */
async function codeOf(userId, transactionId) {
  const sms = await NotificationModel.findOne({ recipientId: userId, type: 'STEP_UP_CODE', relatedEntityId: transactionId, title: 'Your security code' })
    .sort({ createdAt: -1, _id: -1 }).lean();
  return /(\d{6}) is your FinGuardAI security code/.exec(sms?.message ?? '')?.[1];
}
const wrongFor = (code) => (code === '000000' ? '111111' : '000000');

describe('a MEDIUM payment waits for its security code', () => {
  it('is stored as PENDING_STEP_UP; the code arrives as a simulated SMS and is never stored or returned in plain text', async () => {
    const { user, agent } = await customer();
    const before = Date.now();
    const res = await pay(agent);
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ riskLevel: 'MEDIUM', status: 'PENDING_STEP_UP', recommendedAction: 'OTP' });
    const { id, stepUp } = res.body.data;
    expect(stepUp).toMatchObject({ method: 'IN_APP_CODE', attemptsLeft: 3, resendsLeft: 1 });
    const expiresIn = new Date(stepUp.expiresAt).getTime() - before;
    expect(expiresIn).toBeGreaterThan(4.5 * 60_000);
    expect(expiresIn).toBeLessThanOrEqual(5 * 60_000 + 5_000);

    const code = await codeOf(user._id, id);
    expect(code).toMatch(/^\d{6}$/);
    expect(JSON.stringify(res.body)).not.toContain(code);

    const view = await agent.get(url(id));
    expect(view.status).toBe(200);
    expect(view.body.data).toMatchObject({ status: 'PENDING_STEP_UP', stepUp: { attemptsLeft: 3 } });
    expect(view.body.data.simulatedSms.message).toMatch(/^Simulated SMS: \d{6} is your FinGuardAI security code/);
    expect(view.body.data.transaction).not.toHaveProperty('stepUpSecret');

    const stored = await TransactionModel.findById(id).select('+stepUpSecret').lean();
    expect(stored.stepUpSecret.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored.stepUpSecret.salt).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify(stored)).not.toContain(code);
    expect(await TransactionModel.findById(id).lean()).not.toHaveProperty('stepUpSecret'); // not selected by default

    const detail = await agent.get(`/customer-api/transactions/${id}`);
    expect(detail.body.data.transaction).not.toHaveProperty('stepUpSecret');
    expect(detail.body.data.transaction.stepUp).toMatchObject({ method: 'IN_APP_CODE', attemptsLeft: 3 });
    const list = await agent.get('/customer-api/transactions');
    expect(list.body.data[0]).toMatchObject({ status: 'PENDING_STEP_UP', stepUp: { expiresAt: expect.any(String) } });
    expect((await UserModel.findById(user._id)).trustScore).toBe(50); // a waiting payment is not counted: (0 + 1) / (0 + 2)
  });

  it('the right code approves it: alert acknowledged, audited, counted in the trust score, still not "usual" behaviour', async () => {
    const { user, agent } = await customer();
    const { id, fraudAlert } = (await pay(agent)).body.data;
    const res = await verify(agent, id, ` ${await codeOf(user._id, id)} `); // spaces around the code are ignored
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'APPROVED', stepUp: { outcome: 'VERIFIED' } });
    expect(res.body.data.transaction.status).toBe('APPROVED');

    expect((await FraudAlertModel.findById(fraudAlert.id)).status).toBe('ACKNOWLEDGED');
    expect(await AuditLogModel.countDocuments({ action: 'STEP_UP_VERIFIED', entityId: res.body.data.transaction.publicId })).toBe(1);
    expect(await TransactionModel.findById(id).select('+stepUpSecret').lean()).not.toHaveProperty('stepUpSecret');
    expect((await UserModel.findById(user._id)).trustScore).toBe(67); // (1 + 1) / (1 + 2)
    expect(await BehaviorProfileModel.countDocuments({ userId: user._id })).toBe(0); // L-01: MEDIUM never trains
    expect((await verify(agent, id, '123456')).status).toBe(409);       // nothing left to verify
  });

  it('three wrong codes: 2 left, 1 left, then BLOCKED, raised to HIGH and sent to the analysts', async () => {
    const { user, agent } = await customer();
    const { id, fraudAlert } = (await pay(agent)).body.data;
    const wrong = wrongFor(await codeOf(user._id, id));

    const first = await verify(agent, id, wrong);
    expect(first.status).toBe(400);
    expect(first.body).toMatchObject({ success: false, data: { status: 'PENDING_STEP_UP', stepUp: { attemptsLeft: 2 } } });
    expect(first.body.message).toMatch(/2 attempts left/);
    expect((await verify(agent, id, wrong)).body.message).toMatch(/1 attempt left/);
    const last = await verify(agent, id, wrong);
    expect(last.status).toBe(400);
    expect(last.body.data).toMatchObject({ status: 'BLOCKED', stepUp: { outcome: 'FAILED', attemptsLeft: 0, escalated: true, scoreBefore: 35 } });

    const stored = await TransactionModel.findById(id).lean();
    expect(stored).toMatchObject({ status: 'BLOCKED', riskLevel: 'HIGH', fraudScore: 50, estimatedLoss: 350 });
    expect(stored.reasons[0]).toBe(FAILED_REASON);
    expect(await FraudAlertModel.findById(fraudAlert.id).lean()).toMatchObject({ riskLevel: 'HIGH', fraudScore: 50, status: 'OPEN' });
    expect((await DeviceReputationModel.findOne({ deviceId: 'dev-su' })).fraudTransactionCount).toBe(1);
    expect(await NotificationModel.countDocuments({ recipientId: user._id, title: 'Payment blocked' })).toBe(1);
    expect((await verify(agent, id, await codeOf(user._id, id))).status).toBe(409); // too late for the right code

    // the analysts see it like any flagged payment and can open a case; the customer may still say "not me"
    const { user: an, password } = await seedAnalyst({ email: uniqueEmail('an') });
    const analyst = await loginAgent(an.email, password);
    const flagged = await analyst.get(`/analyst-api/flagged-transactions/${id}`);
    expect(flagged.status).toBe(200);
    expect(flagged.body.data.transaction.stepUp).toMatchObject({ outcome: 'FAILED', escalated: true, attempts: 3 });
    expect(JSON.stringify(flagged.body)).not.toMatch(/stepUpSecret|codeHash/);
    expect((await analyst.post('/analyst-api/cases').send({ fraudAlertId: fraudAlert.id })).status).toBe(201);
    expect((await agent.post(`/customer-api/transactions/${id}/response`).send({ answer: 'DISPUTED' })).status).toBe(200);
  });

  it('a new code: once per payment, the old code stops working, wrong codes keep counting', async () => {
    const { user, agent } = await customer();
    const { id } = (await pay(agent)).body.data;
    const oldCode = await codeOf(user._id, id);
    expect((await verify(agent, id, wrongFor(oldCode))).body.data.stepUp.attemptsLeft).toBe(2);

    const resent = await agent.post(url(id, 'resend'));
    expect(resent.status).toBe(200);
    expect(resent.body.data.stepUp).toMatchObject({ resendsLeft: 0, attemptsLeft: 2 });
    const newCode = await codeOf(user._id, id);
    expect(await NotificationModel.countDocuments({ recipientId: user._id, title: 'Your security code' })).toBe(2);
    expect((await agent.post(url(id, 'resend'))).status).toBe(429);

    if (newCode !== oldCode) { // 1 in a million they are equal
      const stale = await verify(agent, id, oldCode);
      expect(stale.status).toBe(400);
      expect(stale.body.data.stepUp.attemptsLeft).toBe(1);
    }
    expect((await verify(agent, id, newCode)).body.data.status).toBe('APPROVED');
    expect(await AuditLogModel.countDocuments({ action: 'STEP_UP_CODE_RESENT' })).toBe(1);
  });

  it('cancel: CANCELLED, no money sent, no penalty, not asked "Was this you?"', async () => {
    const { user, agent } = await customer();
    const { id, fraudAlert } = (await pay(agent)).body.data;
    const res = await agent.post(url(id, 'cancel'));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'CANCELLED', stepUp: { outcome: 'CANCELLED' } });
    expect((await FraudAlertModel.findById(fraudAlert.id)).status).toBe('ACKNOWLEDGED');
    expect((await UserModel.findById(user._id)).trustScore).toBe(50); // a cancelled payment is never counted
    expect((await agent.post(`/customer-api/transactions/${id}/response`).send({ answer: 'CONFIRMED' })).status).toBe(409);
    expect((await agent.post(url(id, 'cancel'))).status).toBe(409);
    expect(await AuditLogModel.countDocuments({ action: 'STEP_UP_CANCELLED' })).toBe(1);
  });
});

describe('time-out', () => {
  const expire = (id) => TransactionModel.updateOne({ _id: id }, { $set: { 'stepUp.expiresAt': new Date(Date.now() - 1000) } });

  it('the minute sweep ends a timed-out check: CANCELLED (EXPIRED), told to the customer, alert left open', async () => {
    const a = await customer('a');
    const b = await customer('b');
    const due = (await pay(a.agent)).body.data;
    const fresh = (await pay(b.agent)).body.data;
    await expire(due.id);
    expect(await expireDueStepUps()).toBe(1);
    expect(await TransactionModel.findById(due.id).lean()).toMatchObject({ status: 'CANCELLED', stepUp: { outcome: 'EXPIRED' } });
    expect((await TransactionModel.findById(fresh.id)).status).toBe('PENDING_STEP_UP');
    expect(await NotificationModel.countDocuments({ recipientId: a.user._id, title: 'Payment not completed' })).toBe(1);
    expect((await FraudAlertModel.findById(due.fraudAlert.id)).status).toBe('OPEN');
    expect(await AuditLogModel.countDocuments({ action: 'STEP_UP_EXPIRED' })).toBe(1);
    expect(await expireDueStepUps()).toBe(0); // nothing twice
  });

  it('reads end it on demand: the list shows CANCELLED and a late code is refused as timed out', async () => {
    const { user, agent } = await customer();
    const { id } = (await pay(agent)).body.data;
    const code = await codeOf(user._id, id);
    await expire(id);
    expect((await agent.get('/customer-api/transactions')).body.data[0].status).toBe('CANCELLED');
    const late = await verify(agent, id, code);
    expect(late.status).toBe(409);
    expect(late.body.message).toMatch(/timed out/);
    expect(late.body.data).toMatchObject({ status: 'CANCELLED', stepUp: { outcome: 'EXPIRED' } });
  });
});

describe('rules around the check', () => {
  it('acknowledge is refused while the payment waits for its code (409)', async () => {
    const { agent } = await customer();
    const { fraudAlert } = (await pay(agent)).body.data;
    const res = await agent.patch(`/customer-api/fraud-alerts/${fraudAlert.id}/acknowledge`);
    expect(res.status).toBe(409);
    expect((await FraudAlertModel.findById(fraudAlert.id)).status).toBe('OPEN');
  });

  it('only the owner: another customer gets 404; a bad id is 422; a code that is not 6 digits is 422', async () => {
    const owner = await customer('o');
    const other = await customer('x');
    const { id } = (await pay(owner.agent)).body.data;
    expect((await other.agent.get(url(id))).status).toBe(404);
    expect((await verify(other.agent, id, '123456')).status).toBe(404);
    expect((await other.agent.post(url(id, 'cancel'))).status).toBe(404);
    expect((await owner.agent.get(url('not-an-id'))).status).toBe(422);
    for (const code of ['12345', '1234567', 'abcdef', '']) expect((await verify(owner.agent, id, code)).status).toBe(422);
    expect((await TransactionModel.findById(id)).stepUp.attempts).toBe(0); // malformed codes are not guesses
  });

  it('a payment that never needed a check has none: stepUp is null and verify is a 409', async () => {
    const { agent } = await customer();
    const low = (await pay(agent, casino({ merchantName: 'Book Shop', merchantCategory: 'RETAIL' }))).body.data;
    expect(low).toMatchObject({ status: 'APPROVED', stepUp: null });
    expect((await verify(agent, low.id, '123456')).status).toBe(409);
  });

  it('two right codes at the same moment: exactly one wins', async () => {
    const { user, agent } = await customer();
    const { id } = (await pay(agent)).body.data;
    const code = await codeOf(user._id, id);
    const results = await Promise.all([verify(agent, id, code), verify(agent, id, code)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await AuditLogModel.countDocuments({ action: 'STEP_UP_VERIFIED' })).toBe(1);
  });
});

describe('Model Insights: how the checks ended', () => {
  it('counts real checks by outcome, demo ones apart, and how the failed ones were judged', async () => {
    const { user, agent } = await customer();
    const ids = [];
    for (let i = 0; i < 4; i += 1) ids.push((await pay(agent, casino({ amount: 500 + i }))).body.data.id);
    await verify(agent, ids[0], await codeOf(user._id, ids[0]));               // verified
    const wrong = wrongFor(await codeOf(user._id, ids[1]));
    for (let i = 0; i < 3; i += 1) await verify(agent, ids[1], wrong);          // failed
    await agent.post(url(ids[2], 'cancel'));                                   // cancelled; ids[3] is still waiting

    const { user: admin, password } = await seedAdmin({ email: uniqueEmail('ad') });
    const adminAgent = await loginAgent(admin.email, password);
    const res = await adminAgent.get('/admin-api/model-insights');
    expect(res.status).toBe(200);
    expect(res.body.data.stepUp.real).toMatchObject({ checks: 4, waiting: 1, verified: 1, failed: 1, expired: 0, cancelled: 1 });
    expect(res.body.data.stepUp.demo).toMatchObject({ checks: 0 });
  });
});
