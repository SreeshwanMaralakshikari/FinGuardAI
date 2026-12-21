// tests/tejas.pay2.api.test.js — TEJAS Pay-2 in the real pipeline (database): pay by phone number, saved contacts and
// the name check, and the payee warnings in tiers (simulated fraud-risk number list, watchlist, mule pattern, unknown
// name) — MEDIUM warns, HIGH needs the customer's confirmation, VERY_HIGH is refused before the PIN and audited.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import mongoose from 'mongoose';
import { connectTestDB, disconnectTestDB, clearCollections } from './setup.js';
import { seedUser, seedAnalyst, uniqueEmail } from './helpers/seedUser.js';
import { seedConfig } from './helpers/seedConfig.js';
import { seedTransaction } from './helpers/seedTransaction.js';
import { loginAgent } from './helpers/authAgent.js';
import TransactionModel from '../models/TransactionModel.js';
import BankAccountModel from '../models/BankAccountModel.js';
import AuditLogModel from '../models/AuditLogModel.js';
import PayeeWatchlistModel from '../models/PayeeWatchlistModel.js';
import { PAYEE_RISK_TEXT } from '../services/payService.js';

beforeAll(connectTestDB);
afterAll(disconnectTestDB);
beforeEach(async () => {
  await clearCollections();
  await seedConfig({ velocityLimit: { maxPerHour: 100, maxPerDay: 100 } });
});

const PIN = '482915';
const where = { deviceId: 'dev-pay2', location: { city: 'Mumbai', country: 'IN' } };

async function payer(name = 'Ann Payer') {
  const { user, password } = await seedUser({ email: uniqueEmail('pay2'), name });
  const agent = await loginAgent(user.email, password);
  expect((await agent.put('/customer-api/pay/pin').send({ newPin: PIN })).status).toBe(200);
  const { account } = (await agent.get('/customer-api/pay/account')).body.data;
  return { user, agent, upiId: account.upiId, mobile: account.mobile };
}
const pay = (agent, body) => agent.post('/customer-api/pay').send({ pin: PIN, ...where, ...body });
const byUpi = (agent, upiId) => agent.get('/customer-api/pay/lookup').query({ upiId });
const byMobile = (agent, mobile) => agent.get('/customer-api/pay/lookup').query({ mobile });
const payCount = (userId) => TransactionModel.countDocuments({ userId, pay: { $exists: true } });
const watch = (upiId, source, addedBy) => PayeeWatchlistModel.create({
  key: `vpa:${upiId}`, vpa: upiId, label: upiId, source, addedBy, addedAt: new Date(),
});

describe('pay by phone number', () => {
  it('every account has a demo number (57…); an older account gets one on its next use; others find it by number', async () => {
    const ann = await payer('Ann Payer');
    const bea = await payer('Bea Receiver');
    expect(ann.mobile).toMatch(/^57\d{8}$/);
    expect(bea.mobile).not.toBe(ann.mobile);

    await BankAccountModel.updateOne({ userId: ann.user._id }, { $unset: { mobile: 1 } }); // as made before Pay-2
    const again = (await ann.agent.get('/customer-api/pay/account')).body.data.account.mobile;
    expect(again).toMatch(/^57\d{8}$/);

    const typed = `+91 ${again.slice(0, 5)} ${again.slice(5)}`;
    expect((await byMobile(bea.agent, typed)).body.data).toEqual({
      upiId: ann.upiId, found: true, kind: 'PERSON', name: 'Ann Payer', verifiedMerchant: false, onFinGuard: true,
      mobile: again, viaMobile: true, risk: { tier: 'NONE', reasons: [] },
    });
    expect((await byMobile(ann.agent, again)).body.data).toMatchObject({ self: true });
    expect((await byMobile(ann.agent, '5000000001')).body.data).toMatchObject({ found: false, name: null, risk: { tier: 'NONE' } });
    expect((await byMobile(ann.agent, '9876543210')).body.data).toMatchObject({ found: false }); // real-looking numbers are never anyone here
    expect((await byUpi(bea.agent, ann.upiId)).body.data).not.toHaveProperty('mobile'); // a UPI ID never reveals a number
    expect((await byMobile(ann.agent, '12345')).status).toBe(422);
  });

  it('a demo person can be paid by number; the payment remembers it', async () => {
    const ann = await payer();
    const found = (await byMobile(ann.agent, '58110 00001')).body.data;
    expect(found).toMatchObject({ upiId: 'ravi.kumar@fgpay', name: 'Ravi Kumar', viaMobile: true, risk: { tier: 'NONE' } });
    const res = await pay(ann.agent, { upiId: found.upiId, amount: 250, viaMobile: true });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ merchantName: 'Ravi Kumar', pay: { viaMobile: true, settlement: 'DEBITED' } });
  });
});

describe('saved contacts and the name check', () => {
  it('save, rename, list A–Z, remove; the check is shown before paying and stored on the payment', async () => {
    const ann = await payer();
    const save = (upiId, nickname) => ann.agent.put('/customer-api/pay/saved-contacts').send({ upiId, nickname });
    expect((await save('ravi.kumar@fgpay', 'Ravi bhai')).status).toBe(200);
    const list = (await save('Priya.Sharma@FGPAY', 'Mummy')).body.data;
    expect(list.map((c) => c.nickname)).toEqual(['Mummy', 'Ravi bhai']);
    expect((await save('ravi.kumar@fgpay', 'Ravi K')).body.data.map((c) => `${c.nickname}=${c.upiId}`))
      .toEqual(['Mummy=priya.sharma@fgpay', 'Ravi K=ravi.kumar@fgpay']); // renamed, not added twice
    expect((await save(ann.upiId, 'Me')).body.data.code).toBe('SELF_CONTACT');

    expect((await byUpi(ann.agent, 'ravi.kumar@fgpay')).body.data).toMatchObject({ savedAs: 'Ravi K', nameCheck: 'MATCH' });
    expect((await byUpi(ann.agent, 'priya.sharma@fgpay')).body.data).toMatchObject({ savedAs: 'Mummy', nameCheck: 'MISMATCH', name: 'Priya Sharma' });

    const res = await pay(ann.agent, { upiId: 'priya.sharma@fgpay', amount: 300 });
    expect(res.body.data.pay).toMatchObject({ savedAs: 'Mummy', nameCheck: 'MISMATCH' });
    expect((await TransactionModel.findById(res.body.data.id).lean()).pay).toMatchObject({ savedAs: 'Mummy', nameCheck: 'MISMATCH' });

    const removed = await ann.agent.delete(`/customer-api/pay/saved-contacts/${encodeURIComponent('priya.sharma@fgpay')}`);
    expect(removed.body.data.map((c) => c.nickname)).toEqual(['Ravi K']);
    expect((await ann.agent.get('/customer-api/pay/saved-contacts')).body.data).toHaveLength(1);

    const many = Array.from({ length: 50 }, (_, i) => ({ upiId: `friend${i}@fgpay`, nickname: `Friend ${i}`, savedAt: new Date() }));
    await BankAccountModel.updateOne({ userId: ann.user._id }, { $set: { savedContacts: many } });
    const full = await save('anil.reddy@fgpay', 'Anil');
    expect(full.status).toBe(409);
    expect(full.body.data.code).toBe('CONTACTS_FULL');
    expect((await save('friend3@fgpay', 'Best friend')).status).toBe(200); // renaming still works when full
  });
});

describe('payee warnings in tiers', () => {
  it('fraud-risk number list: MEDIUM warns, HIGH needs confirmation, VERY_HIGH is refused and audited', async () => {
    const ann = await payer();
    const medium = (await byMobile(ann.agent, '5900000303')).body.data;
    expect(medium).toMatchObject({ upiId: 'prize.claims@fgpay', risk: { tier: 'MEDIUM', reasons: [PAYEE_RISK_TEXT.NUMBER_MEDIUM] } });
    const paidMedium = await pay(ann.agent, { upiId: medium.upiId, amount: 100, viaMobile: true });
    expect(paidMedium.status).toBe(201);
    expect(paidMedium.body.data.pay.riskWarning).toEqual({ tier: 'MEDIUM', reasons: [PAYEE_RISK_TEXT.NUMBER_MEDIUM], acknowledged: false });

    const high = (await byUpi(ann.agent, 'kyc.update.desk@fgpay')).body.data; // the number is linked, so the list applies by UPI ID too
    expect(high.risk.tier).toBe('HIGH');
    const unconfirmed = await pay(ann.agent, { upiId: 'kyc.update.desk@fgpay', amount: 100 });
    expect(unconfirmed.status).toBe(409);
    expect(unconfirmed.body.data).toMatchObject({ code: 'RISK_NOT_ACKNOWLEDGED', risk: { tier: 'HIGH' } });
    const confirmed = await pay(ann.agent, { upiId: 'kyc.update.desk@fgpay', amount: 100, acknowledgeRisk: true });
    expect(confirmed.status).toBe(201);
    expect(confirmed.body.data.pay.riskWarning).toMatchObject({ tier: 'HIGH', acknowledged: true });

    const before = await payCount(ann.user._id);
    const veryHigh = (await byMobile(ann.agent, '5900000101')).body.data;
    expect(veryHigh).toMatchObject({ upiId: 'quickloan.help@fgpay', risk: { tier: 'VERY_HIGH' } });
    const refused = await pay(ann.agent, { upiId: veryHigh.upiId, amount: 5000, acknowledgeRisk: true, viaMobile: true });
    expect(refused.status).toBe(409);
    expect(refused.body.data).toMatchObject({ code: 'PAYEE_RISK_BLOCKED', risk: { tier: 'VERY_HIGH' } });
    expect(refused.body.message).toMatch(/No money was taken/);
    expect(await payCount(ann.user._id)).toBe(before);
    const audit = await AuditLogModel.findOne({ action: 'PAYMENT_REFUSED_RISKY_PAYEE', actorId: ann.user._id }).lean();
    expect(audit.metadata).toMatchObject({ upiId: 'quickloan.help@fgpay', amount: 5000, tier: 'VERY_HIGH' });
  });

  it('watchlist: an analyst report is HIGH (confirmed → held); confirmed fraud is VERY_HIGH, refused before the PIN', async () => {
    const ann = await payer();
    const { user: analyst, password } = await seedAnalyst({ email: uniqueEmail('an') });
    await watch('anil.reddy@fgpay', 'ANALYST_REPORT', analyst._id);
    await watch('meena.iyer@fgpay', 'CONFIRMED_FRAUD', analyst._id);

    expect((await byUpi(ann.agent, 'anil.reddy@fgpay')).body.data.risk).toEqual({ tier: 'HIGH', reasons: [PAYEE_RISK_TEXT.WATCHLISTED] });
    await ann.agent.put('/customer-api/pay/saved-contacts').send({ upiId: 'anil.reddy@fgpay', nickname: 'Uncle' });
    const held = await pay(ann.agent, { upiId: 'anil.reddy@fgpay', amount: 1000, acknowledgeRisk: true });
    expect(held.body.data).toMatchObject({ status: 'HELD', pay: { settlement: 'RESERVED', riskWarning: { tier: 'HIGH', acknowledged: true }, savedAs: 'Uncle', nameCheck: 'MISMATCH' } });

    // the fraud team sees what the customer was shown, and that they went on
    const an = await loginAgent(analyst.email, password);
    const detail = await an.get(`/analyst-api/flagged-transactions/${held.body.data.id}`);
    expect(detail.body.data.transaction.pay).toMatchObject({ riskWarning: { tier: 'HIGH', acknowledged: true }, savedAs: 'Uncle', nameCheck: 'MISMATCH' });

    expect((await byUpi(ann.agent, 'meena.iyer@fgpay')).body.data.risk.tier).toBe('VERY_HIGH');
    const refused = await pay(ann.agent, { upiId: 'meena.iyer@fgpay', amount: 100, pin: '000001', acknowledgeRisk: true });
    expect(refused.body.data.code).toBe('PAYEE_RISK_BLOCKED'); // not PIN_INCORRECT: refused before the PIN is checked
    expect((await BankAccountModel.findOne({ userId: ann.user._id }).select('+pin').lean()).pin.failedAttempts ?? 0).toBe(0);
  });

  it('the mule pattern makes a new UPI ID HIGH (most serious reason first); names of other customers never appear', async () => {
    const ann = await payer();
    const others = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];
    for (const userId of others) {
      await seedTransaction({ userId, amount: 4000, timestamp: new Date(), payee: { key: 'vpa:newmule@okaxis', vpa: 'newmule@okaxis' } });
    }
    const { risk } = (await byUpi(ann.agent, 'newmule@okaxis')).body.data;
    expect(risk).toEqual({ tier: 'HIGH', reasons: [PAYEE_RISK_TEXT.MULE, PAYEE_RISK_TEXT.UNKNOWN_NAME] });
    expect(JSON.stringify(risk)).not.toMatch(/4,?000|3 (senders|people)/);

    for (const userId of others) { // the same pattern on a verified merchant is normal shop traffic: no warning
      await seedTransaction({ userId, amount: 400, timestamp: new Date(), payee: { key: 'vpa:dailymart@fgpay', vpa: 'dailymart@fgpay' } });
    }
    expect((await byUpi(ann.agent, 'dailymart@fgpay')).body.data.risk).toEqual({ tier: 'NONE', reasons: [] });
  });
});
