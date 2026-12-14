// tests/tejas.paymentControls.api.test.js — TEJAS D4, the customer's "kill switch" in the real pipeline (database):
// freeze / unfreeze a payment method, a frozen method's payment is refused before scoring and never stored, freezing
// cancels that method's payments waiting for a security code, audit + notification, analysts see the freezes, Model
// Insights counts them.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { connectTestDB, disconnectTestDB, clearCollections } from './setup.js';
import { seedUser, seedAnalyst, seedAdmin, uniqueEmail } from './helpers/seedUser.js';
import { seedConfig } from './helpers/seedConfig.js';
import { seedTransaction } from './helpers/seedTransaction.js';
import { loginAgent } from './helpers/authAgent.js';
import TransactionModel from '../models/TransactionModel.js';
import NotificationModel from '../models/NotificationModel.js';
import AuditLogModel from '../models/AuditLogModel.js';
import UserModel from '../models/UserModel.js';

beforeAll(connectTestDB);
afterAll(disconnectTestDB);
beforeEach(async () => {
  await clearCollections();
  await seedConfig({ velocityLimit: { maxPerHour: 100, maxPerDay: 100 } });
});

const shop = (o = {}) => ({
  amount: 500, merchantName: 'Book Shop', merchantCategory: 'RETAIL', paymentMethod: 'UPI',
  location: { city: 'Mumbai', country: 'IN' }, deviceId: 'dev-pc', ...o,
}); // LOW
const casino = (o = {}) => shop({ merchantName: 'Casino Royal', merchantCategory: 'CASINO', ...o }); // MEDIUM → waits for a code
const pay = (agent, body = shop(), key) => {
  const req = agent.post('/customer-api/transactions');
  return (key ? req.set('Idempotency-Key', key) : req).send(body);
};
const setFreeze = (agent, method, frozen) => agent.patch(`/customer-api/payment-controls/${method}`).send({ frozen });

async function customer(prefix = 'pc') {
  const { user, password } = await seedUser({ email: uniqueEmail(prefix) });
  return { user, agent: await loginAgent(user.email, password) };
}

describe('payment controls', () => {
  it('every method starts active', async () => {
    const { agent } = await customer();
    const res = await agent.get('/customer-api/payment-controls');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([
      { method: 'UPI', name: 'UPI', frozen: false, frozenAt: null },
      { method: 'CARD', name: 'Card', frozen: false, frozenAt: null },
      { method: 'NET_BANKING', name: 'Net banking', frozen: false, frozenAt: null },
      { method: 'WALLET', name: 'Wallet', frozen: false, frozenAt: null },
    ]);
  });

  it('freeze UPI: stored, audited, the customer is told; freezing again changes nothing', async () => {
    const { user, agent } = await customer();
    const res = await setFreeze(agent, 'UPI', true);
    expect(res.status).toBe(200);
    expect(res.body.message).toBe('UPI payments are frozen.');
    expect(res.body.data).toMatchObject({ changed: true, cancelledPayments: 0 });
    expect(res.body.data.controls[0]).toMatchObject({ method: 'UPI', frozen: true, frozenAt: expect.any(String) });
    expect(res.body.data.controls.slice(1).every((c) => !c.frozen)).toBe(true);
    expect((await UserModel.findById(user._id).lean()).paymentFreezes).toEqual([{ method: 'UPI', frozenAt: expect.any(Date) }]);
    expect(await AuditLogModel.countDocuments({ action: 'PAYMENT_METHOD_FROZEN', actorId: user._id })).toBe(1);
    const notes = await NotificationModel.find({ recipientId: user._id, type: 'PAYMENT_CONTROL' }).lean();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ title: 'UPI payments frozen', relatedEntityType: 'USER' });
    expect(notes[0].message).toMatch(/If you did not do this, change your password now/);

    const again = await setFreeze(agent, 'UPI', true);
    expect(again.body).toMatchObject({ message: 'UPI payments were already frozen.', data: { changed: false } });
    expect(await AuditLogModel.countDocuments({ action: 'PAYMENT_METHOD_FROZEN' })).toBe(1);
    expect(await NotificationModel.countDocuments({ type: 'PAYMENT_CONTROL' })).toBe(1);
    expect((await UserModel.findById(user._id).lean()).paymentFreezes).toHaveLength(1);
  });

  it('a payment with a frozen method is refused before scoring and never stored; other methods still work', async () => {
    const { user, agent } = await customer();
    await setFreeze(agent, 'UPI', true);
    const refused = await pay(agent, shop({ amount: 750 }));
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ success: false, data: { code: 'PAYMENT_METHOD_FROZEN', paymentMethod: 'UPI', frozenAt: expect.any(String) } });
    expect(refused.body.message).toMatch(/^UPI payments are frozen on your account\. Unfreeze UPI in Payment controls/);
    expect(await TransactionModel.countDocuments({ userId: user._id })).toBe(0);
    const audit = await AuditLogModel.findOne({ action: 'PAYMENT_REFUSED_FROZEN' }).lean();
    expect(audit.metadata).toMatchObject({ paymentMethod: 'UPI', amount: 750, merchantName: 'Book Shop' });

    const card = await pay(agent, shop({ paymentMethod: 'CARD' }));
    expect(card.status).toBe(201);
    expect(card.body.data.status).toBe('APPROVED');
  });

  it('unfreeze: UPI payments work again; audited and told', async () => {
    const { user, agent } = await customer();
    await setFreeze(agent, 'UPI', true);
    const res = await setFreeze(agent, 'UPI', false);
    expect(res.body).toMatchObject({ message: 'UPI payments are allowed again.', data: { changed: true } });
    expect((await UserModel.findById(user._id).lean()).paymentFreezes).toEqual([]);
    expect(await AuditLogModel.countDocuments({ action: 'PAYMENT_METHOD_UNFROZEN' })).toBe(1);
    expect(await NotificationModel.countDocuments({ title: 'UPI payments allowed again' })).toBe(1);
    expect((await pay(agent)).status).toBe(201);
    expect((await setFreeze(agent, 'UPI', false)).body.data.changed).toBe(false); // nothing to unfreeze
  });

  it('freezing cancels that method\'s payments waiting for a security code, and only those', async () => {
    const { user, agent } = await customer();
    const upi = (await pay(agent, casino())).body.data;
    const card = (await pay(agent, casino({ paymentMethod: 'CARD', amount: 501 }))).body.data;
    expect([upi.status, card.status]).toEqual(['PENDING_STEP_UP', 'PENDING_STEP_UP']);

    const res = await setFreeze(agent, 'UPI', true);
    expect(res.body.data.cancelledPayments).toBe(1);
    expect(await TransactionModel.findById(upi.id).lean()).toMatchObject({ status: 'CANCELLED', stepUp: { outcome: 'CANCELLED' } });
    expect((await TransactionModel.findById(card.id)).status).toBe('PENDING_STEP_UP');
    const audit = await AuditLogModel.findOne({ action: 'STEP_UP_CANCELLED' }).lean();
    expect(audit.metadata).toMatchObject({ by: 'freeze' });
    expect((await NotificationModel.findOne({ recipientId: user._id, type: 'PAYMENT_CONTROL' }).lean()).message)
      .toMatch(/1 payment waiting for a security code was cancelled/);
    expect((await agent.post(`/customer-api/transactions/${upi.id}/step-up/verify`).send({ code: '123456' })).status).toBe(409);
  });

  it('an earlier payment\'s retry (same Idempotency-Key) still returns the original after a freeze', async () => {
    const { agent } = await customer();
    const first = await pay(agent, shop(), 'retry-key-0001');
    await setFreeze(agent, 'UPI', true);
    const retry = await pay(agent, shop(), 'retry-key-0001');
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ replayed: true, data: { id: first.body.data.id } });
  });

  it('validation: unknown method, non-boolean or missing value → 422; another customer is not affected', async () => {
    const a = await customer('a');
    const b = await customer('b');
    expect((await setFreeze(a.agent, 'CASH', true)).status).toBe(422);
    expect((await setFreeze(a.agent, 'UPI', 'yes')).status).toBe(422);
    expect((await a.agent.patch('/customer-api/payment-controls/UPI').send({})).status).toBe(422);
    await setFreeze(a.agent, 'WALLET', true);
    expect((await b.agent.get('/customer-api/payment-controls')).body.data.every((c) => !c.frozen)).toBe(true);
    expect((await pay(b.agent, shop({ paymentMethod: 'WALLET' }))).status).toBe(201);
  });

  it('only customers: an analyst cannot change payment controls', async () => {
    const { user: an, password } = await seedAnalyst({ email: uniqueEmail('an') });
    const analyst = await loginAgent(an.email, password);
    expect((await setFreeze(analyst, 'UPI', true)).status).toBe(403);
  });
});

describe('what analysts and admins see', () => {
  it('analysts see the customer\'s frozen methods on a flagged payment', async () => {
    const { user, agent } = await customer();
    const flagged = await seedTransaction({ userId: user._id, fraudScore: 80, riskLevel: 'CRITICAL', recommendedAction: 'BLOCK', status: 'BLOCKED' });
    await setFreeze(agent, 'CARD', true);
    const { user: an, password } = await seedAnalyst({ email: uniqueEmail('an') });
    const analyst = await loginAgent(an.email, password);
    const res = await analyst.get(`/analyst-api/flagged-transactions/${flagged._id}`);
    expect(res.status).toBe(200);
    expect(res.body.data.transaction.userId.paymentFreezes).toEqual([{ method: 'CARD', frozenAt: expect.any(String) }]);
    const list = await analyst.get('/analyst-api/flagged-transactions');
    expect(list.body.data[0].userId.paymentFreezes).toHaveLength(1);
  });

  it('Model Insights counts real customers\' freezes and the refused payments', async () => {
    const a = await customer('a');
    const b = await customer('b');
    await setFreeze(a.agent, 'UPI', true);
    await setFreeze(a.agent, 'CARD', true);
    await setFreeze(b.agent, 'UPI', true);
    await setFreeze(b.agent, 'UPI', false);
    await pay(a.agent);                                                    // refused
    await UserModel.create({ name: 'Sim', email: uniqueEmail('sim'), password: 'Password123!', role: 'CUSTOMER', isSimulated: true,
      paymentFreezes: [{ method: 'WALLET', frozenAt: new Date() }] });     // demo customers are not counted

    const { user: admin, password } = await seedAdmin({ email: uniqueEmail('ad') });
    const res = await (await loginAgent(admin.email, password)).get('/admin-api/model-insights');
    expect(res.status).toBe(200);
    expect(res.body.data.paymentControls).toEqual({
      customersWithFreeze: 1,
      frozenNow: { UPI: 1, CARD: 1, NET_BANKING: 0, WALLET: 0 },
      inWindow: { frozen: 3, unfrozen: 1, refused: 1 },
    });
  });
});
