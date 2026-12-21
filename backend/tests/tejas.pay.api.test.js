// tests/tejas.pay.api.test.js — TEJAS Pay-1, FinGuard Pay in the real pipeline (database): the demo account, the UPI
// PIN (set / change / lock / reset), paying a merchant and another customer, refusals that store nothing, money set
// aside for a security check or the fraud team and what happens to it, idempotent retries, self-healing settlement,
// the administrator's demo balance, and that the old "Submit a transaction" form is unchanged.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { connectTestDB, disconnectTestDB, clearCollections } from './setup.js';
import { seedUser, seedAnalyst, seedAdmin, uniqueEmail } from './helpers/seedUser.js';
import { seedConfig } from './helpers/seedConfig.js';
import { seedTransaction } from './helpers/seedTransaction.js';
import { loginAgent } from './helpers/authAgent.js';
import TransactionModel from '../models/TransactionModel.js';
import BankAccountModel from '../models/BankAccountModel.js';
import NotificationModel from '../models/NotificationModel.js';
import AuditLogModel from '../models/AuditLogModel.js';
import PayeeWatchlistModel from '../models/PayeeWatchlistModel.js';

beforeAll(connectTestDB);
afterAll(disconnectTestDB);
beforeEach(async () => {
  await clearCollections();
  await seedConfig({ velocityLimit: { maxPerHour: 100, maxPerDay: 100 } }); // several payments per customer, no velocity points
});

const PIN = '482915';
const NEW_PIN = '590317';
const where = { deviceId: 'dev-pay', location: { city: 'Mumbai', country: 'IN' } };

async function customer(name = 'Test User') {
  const { user, password } = await seedUser({ email: uniqueEmail('pay'), name });
  return { user, password, agent: await loginAgent(user.email, password) };
}
const account = (agent) => agent.get('/customer-api/pay/account');
const setPin = (agent, body) => agent.put('/customer-api/pay/pin').send(body);
const balance = (agent, pin = PIN) => agent.post('/customer-api/pay/balance').send({ pin });
const pay = (agent, body, key) => {
  const req = agent.post('/customer-api/pay');
  if (key) req.set('Idempotency-Key', key);
  return req.send({ pin: PIN, ...where, ...body });
};
const activity = (agent) => agent.get('/customer-api/pay/activity');
const payCount = (userId) => TransactionModel.countDocuments({ userId, pay: { $exists: true } });

/** A customer with an account and the PIN set. */
async function payer(name = 'Ann Payer') {
  const c = await customer(name);
  expect((await setPin(c.agent, { newPin: PIN })).status).toBe(200);
  c.upiId = (await account(c.agent)).body.data.account.upiId;
  return c;
}

/** The code from the newest simulated SMS of this payment (TEJAS D3). */
async function codeOf(userId, transactionId) {
  const sms = await NotificationModel.findOne({ recipientId: userId, type: 'STEP_UP_CODE', relatedEntityId: transactionId, title: 'Your security code' })
    .sort({ createdAt: -1, _id: -1 }).lean();
  return /(\d{6}) is your FinGuardAI security code/.exec(sms?.message ?? '')?.[1];
}

async function analyst() {
  const { user, password } = await seedAnalyst({ email: uniqueEmail('an') });
  return { user, agent: await loginAgent(user.email, password) };
}
const watchlist = (upiId, addedBy) => PayeeWatchlistModel.create({
  key: `vpa:${upiId}`, vpa: upiId, label: upiId, source: 'ANALYST_REPORT', addedBy, addedAt: new Date(),
});
/** Open a case on a payment's alert, assign it and close it as DISMISSED (false alarm) or RESOLVED (fraud). */
async function closeCase(an, alertId, outcome) {
  const created = await an.agent.post('/analyst-api/cases').send({ fraudAlertId: alertId });
  expect(created.status).toBe(201);
  const caseId = created.body.data._id;
  expect((await an.agent.patch(`/analyst-api/cases/${caseId}/assign`).send({})).status).toBe(200);
  if (outcome === 'RESOLVED') {
    expect((await an.agent.patch(`/analyst-api/cases/${caseId}/status`).send({ status: 'UNDER_REVIEW' })).status).toBe(200);
  }
  const closed = await an.agent.patch(`/analyst-api/cases/${caseId}/status`).send({ status: outcome, resolutionSummary: 'checked' });
  expect(closed.status).toBe(200);
}
const latestNotice = (userId, type) => NotificationModel.findOne({ recipientId: userId, type }).sort({ createdAt: -1, _id: -1 }).lean();

// ── the account ───────────────────────────────────────────────────────────────────────────────────────────
describe('the demo account', () => {
  it('is created once, on first use, with ₹50,000 and the customer\'s own UPI ID; the balance and PIN never leave the server', async () => {
    const { user, agent } = await customer('Asha Rao');
    expect(await BankAccountModel.countDocuments({ userId: user._id })).toBe(0);

    const first = await account(agent);
    expect(first.status).toBe(200);
    const { account: acc, limits, pinRules } = first.body.data;
    expect(acc).toMatchObject({ bankName: 'FinGuard Demo Bank', pinSet: false, pinLockedUntil: null, simulated: true });
    expect(acc.upiId).toMatch(/^asha\.rao\d{3}@fgpay$/);
    expect(acc.accountLast4).toMatch(/^\d{4}$/);
    expect(limits).toEqual({ minAmount: 1, maxAmount: 100000, dailyAmountLimit: 100000, dailyCountLimit: 20, usedToday: 0, paymentsToday: 0 });
    expect(pinRules).toEqual({ digits: 6, maxAttempts: 3, lockMinutes: 30 });
    expect(JSON.stringify(first.body)).not.toMatch(/balance|hash/i);

    const second = await account(agent);
    expect(second.body.data.account.upiId).toBe(acc.upiId);
    expect(await BankAccountModel.countDocuments({ userId: user._id })).toBe(1);
    expect((await BankAccountModel.findOne({ userId: user._id })).balancePaise).toBe(5_000_000);
  });

  it('two first requests at once still create one account', async () => {
    const { user, agent } = await customer();
    const [a, b] = await Promise.all([account(agent), account(agent)]);
    expect(a.body.data.account.upiId).toBe(b.body.data.account.upiId);
    expect(await BankAccountModel.countDocuments({ userId: user._id })).toBe(1);
  });

  it('is for customers only', async () => {
    const an = await analyst();
    expect((await an.agent.get('/customer-api/pay/account')).status).toBe(403);
  });
});

// ── the UPI PIN ───────────────────────────────────────────────────────────────────────────────────────────
describe('the UPI PIN', () => {
  it('is chosen by the customer (no email, no SMS), stored only as a hash; changing it needs the current PIN', async () => {
    const { user, agent } = await customer();
    expect((await setPin(agent, { newPin: '123456' })).body.data).toEqual({ code: 'PIN_TOO_SIMPLE' });
    expect((await setPin(agent, { newPin: '12345' })).status).toBe(422);

    const set = await setPin(agent, { newPin: PIN });
    expect(set.status).toBe(200);
    expect(set.body.data).toEqual({ changed: false });
    expect((await account(agent)).body.data.account.pinSet).toBe(true);
    const stored = await BankAccountModel.findOne({ userId: user._id }).select('+pin').lean();
    expect(stored.pin.hash).toMatch(/^\$2[aby]\$/);
    expect(JSON.stringify(stored)).not.toContain(PIN);
    expect(await AuditLogModel.countDocuments({ action: 'UPI_PIN_SET', actorId: user._id })).toBe(1);
    expect(await NotificationModel.countDocuments({ recipientId: user._id, type: 'PAY_UPDATE' })).toBe(0);

    const missing = await setPin(agent, { newPin: NEW_PIN });
    expect(missing.status).toBe(400);
    expect(missing.body.data.code).toBe('CURRENT_PIN_REQUIRED');
    const wrong = await setPin(agent, { newPin: NEW_PIN, currentPin: '000001' });
    expect(wrong.status).toBe(400);
    expect(wrong.body.data).toEqual({ code: 'PIN_INCORRECT', attemptsLeft: 2 });
    expect((await setPin(agent, { newPin: PIN, currentPin: PIN })).body.data.code).toBe('PIN_SAME');

    const changed = await setPin(agent, { newPin: NEW_PIN, currentPin: PIN });
    expect(changed.status).toBe(200);
    expect(changed.body.data).toEqual({ changed: true });
    expect(await AuditLogModel.countDocuments({ action: 'UPI_PIN_CHANGED', actorId: user._id })).toBe(1);
    expect((await latestNotice(user._id, 'PAY_UPDATE')).title).toBe('UPI PIN changed');
    expect((await balance(agent, NEW_PIN)).status).toBe(200);
    expect((await balance(agent, PIN)).body.data.code).toBe('PIN_INCORRECT');
  });

  it('three wrong PINs lock PIN payments; the right PIN is refused while locked; the password reset unlocks', async () => {
    const { user, password, agent } = await customer();
    await setPin(agent, { newPin: PIN });

    expect((await balance(agent, '000001')).body.data).toEqual({ code: 'PIN_INCORRECT', attemptsLeft: 2 });
    expect((await balance(agent, '000002')).body.data).toEqual({ code: 'PIN_INCORRECT', attemptsLeft: 1 });
    const before = Date.now();
    const locked = await balance(agent, '000003');
    expect(locked.status).toBe(423);
    expect(locked.body.data.code).toBe('PIN_LOCKED');
    const until = new Date(locked.body.data.lockedUntil).getTime();
    expect(until - before).toBeGreaterThan(29 * 60_000);
    expect(until - before).toBeLessThanOrEqual(30 * 60_000 + 5_000);
    expect(await AuditLogModel.countDocuments({ action: 'UPI_PIN_LOCKED', actorId: user._id })).toBe(1);
    expect((await latestNotice(user._id, 'PAY_UPDATE')).title).toBe('UPI PIN locked');
    expect((await account(agent)).body.data.account.pinLockedUntil).toBeTruthy();

    expect((await balance(agent, PIN)).status).toBe(423);                       // even the right PIN
    expect((await pay(agent, { upiId: 'dailymart@fgpay', amount: 100 })).status).toBe(423);
    expect(await payCount(user._id)).toBe(0);                                    // nothing stored

    const badReset = await agent.post('/customer-api/pay/pin/reset').send({ password: 'Wrong@1234', newPin: NEW_PIN });
    expect(badReset.status).toBe(400);
    expect(badReset.body.data.code).toBe('PASSWORD_INCORRECT');
    const reset = await agent.post('/customer-api/pay/pin/reset').send({ password, newPin: NEW_PIN });
    expect(reset.status).toBe(200);
    const audit = await AuditLogModel.findOne({ action: 'UPI_PIN_RESET', actorId: user._id }).lean();
    expect(audit.metadata).toMatchObject({ wasLocked: true, hadPin: true });
    const ok = await balance(agent, NEW_PIN);
    expect(ok.status).toBe(200);
    expect(ok.body.data).toEqual({ balance: 50000, reserved: 0, available: 50000 });
  });

  it('a lock that has run out starts a fresh count', async () => {
    const { user, agent } = await customer();
    await setPin(agent, { newPin: PIN });
    for (const wrongPin of ['000001', '000002', '000003']) await balance(agent, wrongPin);
    await BankAccountModel.updateOne({ userId: user._id }, { $set: { 'pin.lockedUntil': new Date(Date.now() - 1000) } });
    expect((await balance(agent, '000004')).body.data).toEqual({ code: 'PIN_INCORRECT', attemptsLeft: 2 }); // not locked again at once
    expect((await balance(agent, PIN)).status).toBe(200);
    const stored = await BankAccountModel.findOne({ userId: user._id }).select('+pin').lean();
    expect(stored.pin.failedAttempts).toBe(0);
    expect(stored.pin.lockedUntil).toBeUndefined();
  });
});

// ── paying ────────────────────────────────────────────────────────────────────────────────────────────────
describe('paying', () => {
  it('a verified merchant: approved, money taken, 12-digit reference — an ordinary UPI payment for the fraud engines', async () => {
    const { user, agent } = await payer();
    const res = await pay(agent, { upiId: 'DailyMart@FGPAY', amount: 850, note: 'groceries' });
    expect(res.status).toBe(201);
    const data = res.body.data;
    expect(data).toMatchObject({
      status: 'APPROVED', riskLevel: 'LOW', paymentMethod: 'UPI', amount: 850,
      merchantName: 'Daily Mart Supermarket', merchantCategory: 'GROCERY', payee: { vpa: 'dailymart@fgpay' },
    });
    expect(data.pay).toMatchObject({
      kind: 'MERCHANT', verifiedMerchant: true, note: 'groceries', toName: 'Daily Mart Supermarket',
      settlement: 'DEBITED', balanceAfter: 49150,
    });
    expect(data.pay.upiRef).toMatch(/^[1-9]\d{11}$/);
    expect(data.pay.accountLast4).toMatch(/^\d{4}$/);
    for (const hidden of ['toUserId', 'fromUpiId', 'fromName']) expect(data.pay).not.toHaveProperty(hidden);

    expect((await balance(agent)).body.data).toEqual({ balance: 49150, reserved: 0, available: 49150 });
    expect((await account(agent)).body.data.limits).toMatchObject({ usedToday: 850, paymentsToday: 1 });
    expect(await AuditLogModel.countDocuments({ action: 'TRANSACTION_SUBMITTED', actorId: user._id })).toBe(1);

    const detail = await agent.get(`/customer-api/transactions/${data.id}`);
    expect(detail.body.data.transaction.pay).toMatchObject({ settlement: 'DEBITED', upiRef: data.pay.upiRef });
    expect(detail.body.data.transaction.pay).not.toHaveProperty('toUserId');
    expect((await agent.get('/customer-api/pay/recent')).body.data).toEqual([expect.objectContaining({
      upiId: 'dailymart@fgpay', name: 'Daily Mart Supermarket', kind: 'MERCHANT', verifiedMerchant: true, payments: 1,
    })]);
    const list = await activity(agent);
    expect(list.body.data).toEqual([expect.objectContaining({ direction: 'SENT', toName: 'Daily Mart Supermarket', settlement: 'DEBITED' })]);
    expect(list.body.pagination).toMatchObject({ page: 1, total: 1 });
  });

  it('another customer: their account is credited, they are told, and they see it as RECEIVED (nothing else)', async () => {
    const ann = await payer('Ann Payer');
    const bea = await payer('Bea Receiver');

    const lookup = await ann.agent.get('/customer-api/pay/lookup').query({ upiId: bea.upiId.toUpperCase() });
    expect(lookup.body.data).toEqual({ upiId: bea.upiId, found: true, kind: 'PERSON', name: 'Bea Receiver', verifiedMerchant: false, onFinGuard: true,
      risk: { tier: 'NONE', reasons: [] } }); // Pay-2: no warning; Bea's phone number is not revealed

    const res = await pay(ann.agent, { upiId: bea.upiId, amount: 500, note: 'rent share' });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ status: 'APPROVED', merchantName: 'Bea Receiver', merchantCategory: 'P2P_TRANSFER' });
    expect(res.body.data.pay).toMatchObject({ kind: 'PERSON', settlement: 'DEBITED', balanceAfter: 49500 });

    expect((await balance(bea.agent)).body.data.balance).toBe(50500);
    const notice = await latestNotice(bea.user._id, 'PAY_UPDATE');
    expect(notice.title).toBe('₹500 received');
    expect(notice.message).toContain(ann.upiId);
    expect(notice.message).toContain('rent share');

    const received = (await activity(bea.agent)).body.data;
    expect(received).toEqual([{
      direction: 'RECEIVED', amount: 500, fromName: 'Ann Payer', fromUpiId: ann.upiId, note: 'rent share',
      upiRef: res.body.data.pay.upiRef, timestamp: expect.any(String),
    }]);
    expect(JSON.stringify(received)).not.toMatch(/fraudScore|riskLevel|TXN-|deviceId/);
    expect((await activity(ann.agent)).body.data[0]).toMatchObject({ direction: 'SENT', toName: 'Bea Receiver', toUpiId: bea.upiId });
  });

  it('refusals store nothing: no PIN yet, own UPI ID, wrong PIN, frozen UPI, not enough balance, daily limits', async () => {
    const { user, agent } = await customer();
    await account(agent);
    const noPin = await pay(agent, { upiId: 'dailymart@fgpay', amount: 100 });
    expect(noPin.status).toBe(409);
    expect(noPin.body.data.code).toBe('PIN_NOT_SET');
    await setPin(agent, { newPin: PIN });
    const own = (await account(agent)).body.data.account.upiId;

    expect((await pay(agent, { upiId: own, amount: 100 })).body.data.code).toBe('SELF_PAYMENT');
    expect((await pay(agent, { upiId: 'dailymart@fgpay', amount: 100, pin: '000001' })).body.data).toEqual({ code: 'PIN_INCORRECT', attemptsLeft: 2 });

    expect((await agent.patch('/customer-api/payment-controls/UPI').send({ frozen: true })).status).toBe(200);
    expect((await pay(agent, { upiId: 'dailymart@fgpay', amount: 100 })).body.data.code).toBe('PAYMENT_METHOD_FROZEN');
    await agent.patch('/customer-api/payment-controls/UPI').send({ frozen: false });

    await BankAccountModel.updateOne({ userId: user._id }, { $set: { balancePaise: 50_000 } }); // ₹500
    const short = await pay(agent, { upiId: 'dailymart@fgpay', amount: 600 });
    expect(short.status).toBe(409);
    expect(short.body.data.code).toBe('INSUFFICIENT_BALANCE');
    expect(short.body.message).not.toMatch(/500/); // the balance itself is not revealed without the PIN
    expect(await payCount(user._id)).toBe(0);

    // today's limits: ₹99,500 already used in 2 payments → ₹500 left
    await BankAccountModel.updateOne({ userId: user._id }, { $set: { balancePaise: 50_000_000 } });
    const sent = (amount) => ({ userId: user._id, amount, timestamp: new Date(),
      pay: { kind: 'MERCHANT', upiRef: '412345678901', accountLast4: '0042', fromUpiId: own, fromName: 'Test User', settlement: 'DEBITED' } });
    await seedTransaction(sent(50_000));
    await seedTransaction(sent(49_500));
    const over = await pay(agent, { upiId: 'dailymart@fgpay', amount: 600 });
    expect(over.status).toBe(409);
    expect(over.body.data).toMatchObject({ code: 'DAILY_AMOUNT_LIMIT', remainingToday: 500 });
    // a payment refused or stopped earlier does not count
    await seedTransaction({ ...sent(10_000), pay: { ...sent(0).pay, settlement: 'NOT_DEBITED' } });
    expect((await pay(agent, { upiId: 'dailymart@fgpay', amount: 500 })).status).toBe(201);

    await TransactionModel.deleteMany({ userId: user._id });
    for (let i = 0; i < 20; i += 1) await seedTransaction(sent(10));
    const count = await pay(agent, { upiId: 'dailymart@fgpay', amount: 10 });
    expect(count.status).toBe(409);
    expect(count.body.data.code).toBe('DAILY_COUNT_LIMIT');
    expect(await payCount(user._id)).toBe(20);
  });

  it('an idempotent retry returns the first payment and takes the money once', async () => {
    const { user, agent } = await payer();
    const first = await pay(agent, { upiId: 'freshbites@fgpay', amount: 300 }, 'pay-key-0001');
    const again = await pay(agent, { upiId: 'freshbites@fgpay', amount: 999 }, 'pay-key-0001');
    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    expect(again.body.replayed).toBe(true);
    expect(again.body.data.id).toBe(first.body.data.id);
    expect(await payCount(user._id)).toBe(1);
    expect((await balance(agent)).body.data.balance).toBe(49700);
  });

  it('two payments at once can never spend the same rupee', async () => {
    const { user, agent } = await payer();
    await BankAccountModel.updateOne({ userId: user._id }, { $set: { balancePaise: 100_000 } }); // ₹1,000
    const results = await Promise.all([
      pay(agent, { upiId: 'booknook@fgpay', amount: 700 }),
      pay(agent, { upiId: 'booknook@fgpay', amount: 700 }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await balance(agent)).body.data.balance).toBe(300);
  });
});

// ── money set aside ───────────────────────────────────────────────────────────────────────────────────────
describe('money set aside until the payment is decided', () => {
  it('MEDIUM (security code): set aside; the right code sends it; a cancelled one gives it back', async () => {
    const { user, agent } = await payer();
    const res = await pay(agent, { upiId: 'luckystar@fgpay', amount: 500 }); // CASINO → 35 → MEDIUM
    expect(res.body.data).toMatchObject({ riskLevel: 'MEDIUM', status: 'PENDING_STEP_UP' });
    expect(res.body.data.pay).toMatchObject({ settlement: 'RESERVED' });
    expect(res.body.data.pay).not.toHaveProperty('balanceAfter');
    expect((await balance(agent)).body.data).toEqual({ balance: 50000, reserved: 500, available: 49500 });
    expect((await account(agent)).body.data.limits).toMatchObject({ usedToday: 500, paymentsToday: 1 });

    const id = res.body.data.id;
    const verified = await agent.post(`/customer-api/transactions/${id}/step-up/verify`).send({ code: await codeOf(user._id, id) });
    expect(verified.status).toBe(200);
    const paid = await TransactionModel.findById(id).lean();
    expect(paid.status).toBe('APPROVED');
    expect(paid.pay).toMatchObject({ settlement: 'DEBITED', balanceAfter: 49500 });
    expect((await balance(agent)).body.data).toEqual({ balance: 49500, reserved: 0, available: 49500 });

    const second = await pay(agent, { upiId: 'luckystar@fgpay', amount: 300 });
    expect(second.body.data.pay.settlement).toBe('RESERVED');
    expect((await agent.post(`/customer-api/transactions/${second.body.data.id}/step-up/cancel`).send({})).status).toBe(200);
    expect((await TransactionModel.findById(second.body.data.id).lean()).pay.settlement).toBe('NOT_DEBITED');
    expect((await balance(agent)).body.data).toEqual({ balance: 49500, reserved: 0, available: 49500 });
    expect((await account(agent)).body.data.limits).toMatchObject({ usedToday: 500, paymentsToday: 1 }); // cancelled does not count
  });

  it('HELD (watchlisted payee): set aside until the fraud team decides; cleared → sent; fraud confirmed → given back', async () => {
    const { user, agent } = await payer();
    const an = await analyst();
    await watchlist('ravi.kumar@fgpay', an.user._id);

    const first = await pay(agent, { upiId: 'ravi.kumar@fgpay', amount: 1000, acknowledgeRisk: true }); // Pay-2: HIGH warning confirmed
    expect(first.body.data).toMatchObject({ status: 'HELD', pay: { kind: 'PERSON', settlement: 'RESERVED' } });
    expect((await balance(agent)).body.data).toEqual({ balance: 50000, reserved: 1000, available: 49000 });
    await closeCase(an, first.body.data.fraudAlert.id, 'DISMISSED');
    expect((await TransactionModel.findById(first.body.data.id).lean())).toMatchObject({ status: 'APPROVED', pay: { settlement: 'DEBITED', balanceAfter: 49000 } });
    expect((await latestNotice(user._id, 'FRAUD_ALERT')).message).toMatch(/The money has been sent\./);

    const second = await pay(agent, { upiId: 'ravi.kumar@fgpay', amount: 1000, acknowledgeRisk: true }); // same amount: only the watchlist scores
    expect(second.body.data.status).toBe('HELD');
    await closeCase(an, second.body.data.fraudAlert.id, 'RESOLVED');
    expect((await TransactionModel.findById(second.body.data.id).lean())).toMatchObject({ status: 'BLOCKED', pay: { settlement: 'NOT_DEBITED' } });
    expect((await latestNotice(user._id, 'FRAUD_ALERT')).message).toMatch(/available to you again/);
    expect((await balance(agent)).body.data).toEqual({ balance: 49000, reserved: 0, available: 49000 });
  });

  it('BLOCKED when made: nothing is taken, and clearing it later does not send money', async () => {
    const { user, agent } = await payer();
    const an = await analyst();
    await watchlist('luckystar@fgpay', an.user._id); // watchlist 50 + casino 35 → CRITICAL

    const res = await pay(agent, { upiId: 'luckystar@fgpay', amount: 500, acknowledgeRisk: true });
    expect(res.body.data).toMatchObject({ status: 'BLOCKED', pay: { settlement: 'NOT_DEBITED' } });
    expect(res.body.data.pay.settledAt).toBeTruthy();
    await closeCase(an, res.body.data.fraudAlert.id, 'DISMISSED');
    expect((await TransactionModel.findById(res.body.data.id).lean())).toMatchObject({ status: 'APPROVED', pay: { settlement: 'NOT_DEBITED' } });
    expect((await latestNotice(user._id, 'FRAUD_ALERT')).message).toMatch(/no money was taken/);
    expect((await balance(agent)).body.data).toEqual({ balance: 50000, reserved: 0, available: 50000 });
  });

  it('settlement heals itself: an approved payment left "set aside" (e.g. a crash) is paid on the next account read', async () => {
    const { user, agent } = await payer();
    const res = await pay(agent, { upiId: 'dailymart@fgpay', amount: 850 });
    // undo the debit as if the server had stopped right after storing the payment
    await TransactionModel.updateOne({ _id: res.body.data.id }, { $set: { 'pay.settlement': 'RESERVED' }, $unset: { 'pay.balanceAfter': 1, 'pay.settledAt': 1 } });
    await BankAccountModel.updateOne({ userId: user._id }, { $inc: { balancePaise: 85_000 } });

    await account(agent);
    expect((await TransactionModel.findById(res.body.data.id).lean()).pay).toMatchObject({ settlement: 'DEBITED', balanceAfter: 49150 });
    await account(agent); // idempotent: nothing is taken twice
    expect((await balance(agent)).body.data.balance).toBe(49150);
  });
});

// ── the directory and lookups ─────────────────────────────────────────────────────────────────────────────
describe('contacts and lookups', () => {
  it('lists the demo directory; a lookup says who a UPI ID belongs to (never an internal id)', async () => {
    const { agent } = await payer();
    const contacts = (await agent.get('/customer-api/pay/contacts')).body.data;
    expect(contacts.map((c) => c.upiId)).toEqual(expect.arrayContaining(['ravi.kumar@fgpay', 'dailymart@fgpay']));

    const lookup = (upiId) => agent.get('/customer-api/pay/lookup').query({ upiId });
    expect((await lookup('dailymart@fgpay')).body.data).toEqual({
      upiId: 'dailymart@fgpay', found: true, kind: 'MERCHANT', name: 'Daily Mart Supermarket', verifiedMerchant: true, category: 'GROCERY', onFinGuard: false,
      risk: { tier: 'NONE', reasons: [] },
    });
    expect((await lookup('stranger@okaxis')).body.data).toEqual({
      upiId: 'stranger@okaxis', found: false, kind: 'PERSON', name: null, verifiedMerchant: false, onFinGuard: false,
      risk: { tier: 'MEDIUM', reasons: ['The bank-registered name of this UPI ID could not be confirmed.'] }, // Pay-2
    });
    const own = (await account(agent)).body.data.account.upiId;
    expect((await lookup(own)).body.data).toMatchObject({ self: true });
    expect((await lookup('not an id')).status).toBe(422);
  });

  it('an unknown UPI ID can still be paid (no name), and the fraud engines see it as an unknown payee', async () => {
    const { agent } = await payer();
    const res = await pay(agent, { upiId: 'stranger@okaxis', amount: 200 });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ merchantName: 'stranger@okaxis', merchantCategory: 'P2P_TRANSFER', payee: { vpa: 'stranger@okaxis' } });
    expect(res.body.data.pay).toMatchObject({ kind: 'PERSON', toName: null,
      riskWarning: { tier: 'MEDIUM', reasons: ['The bank-registered name of this UPI ID could not be confirmed.'], acknowledged: false } });
  });
});

// ── administrators ────────────────────────────────────────────────────────────────────────────────────────
describe('administrators and the demo balance', () => {
  async function admin() {
    const { user, password } = await seedAdmin({ email: uniqueEmail('adm') });
    return { user, agent: await loginAgent(user.email, password) };
  }

  it('see, reset and top up a customer\'s demo balance (audited, customer notified); customers only', async () => {
    const adm = await admin();
    const c = await customer();
    const view = (id = c.user._id) => adm.agent.get(`/admin-api/users/${id}/demo-account`);
    expect((await view()).body.data).toEqual({ exists: false, startingBalance: 50000 });

    await setPin(c.agent, { newPin: PIN });
    await pay(c.agent, { upiId: 'dailymart@fgpay', amount: 850 });
    expect((await view()).body.data).toMatchObject({ exists: true, balance: 49150, reserved: 0, available: 49150, pinSet: true, pinLocked: false });
    expect(JSON.stringify((await view()).body)).not.toMatch(/hash/);

    const topUp = await adm.agent.post(`/admin-api/users/${c.user._id}/demo-balance`).send({ action: 'TOP_UP', amount: 1000 });
    expect(topUp.status).toBe(200);
    expect(topUp.body.data).toEqual({ previousBalance: 49150, balance: 50150 });
    expect(await AuditLogModel.countDocuments({ action: 'DEMO_BALANCE_TOPPED_UP' })).toBe(1);
    expect((await latestNotice(c.user._id, 'PAY_UPDATE')).title).toBe('Demo money added');

    const reset = await adm.agent.post(`/admin-api/users/${c.user._id}/demo-balance`).send({ action: 'RESET' });
    expect(reset.body.data).toEqual({ previousBalance: 50150, balance: 50000 });
    expect(await AuditLogModel.countDocuments({ action: 'DEMO_BALANCE_RESET' })).toBe(1);

    await BankAccountModel.updateOne({ userId: c.user._id }, { $set: { balancePaise: 99_999_900 } });
    const cap = await adm.agent.post(`/admin-api/users/${c.user._id}/demo-balance`).send({ action: 'TOP_UP', amount: 5 });
    expect(cap.status).toBe(409);
    expect(cap.body.data.code).toBe('BALANCE_CAP');

    const an = await analyst();
    expect((await view(an.user._id)).status).toBe(400);
    expect((await view('64b000000000000000000001')).status).toBe(404);
    expect((await c.agent.get(`/admin-api/users/${c.user._id}/demo-account`)).status).toBe(403);
  });
});

// ── nothing else changed ──────────────────────────────────────────────────────────────────────────────────
describe('the "Submit a transaction" form is unchanged', () => {
  it('has no `pay` part and creates no demo account', async () => {
    const { user, agent } = await customer();
    const res = await agent.post('/customer-api/transactions').send({
      amount: 500, merchantName: 'BookStore', merchantCategory: 'RETAIL', paymentMethod: 'UPI', ...where,
    });
    expect(res.status).toBe(201);
    expect(res.body.data).not.toHaveProperty('pay');
    expect(await BankAccountModel.countDocuments({ userId: user._id })).toBe(0);
    expect((await activity(agent)).body.data).toEqual([]);
  });
});
