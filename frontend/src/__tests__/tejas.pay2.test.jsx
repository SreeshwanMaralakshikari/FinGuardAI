// TEJAS Pay-2 (frontend): pay by mobile number, saved contacts with the name check, and the payee warnings in tiers
// (MEDIUM caution, HIGH needs "I understand", VERY_HIGH not allowed), the server's 409 answers, the own UPI number on
// the home screen, and what the customer was shown on the payment details (customer and analyst).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, fireEvent, within, waitFor } from '@testing-library/react';
import { renderApp, ok, page, fail, signedIn } from '../tests/utils.jsx';
import { API_PATHS } from '../utils/constants.js';
import { normalizeMobile, formatMobile, payCheckLines, refusalRisk, RISK_TIER_TEXT } from '../utils/pay.js';
import PayHome from '../pages/customer/pay/PayHome.jsx';
import PaySend from '../pages/customer/pay/PaySend.jsx';
import TransactionHistory from '../pages/customer/TransactionHistory.jsx';
import FlaggedTransactions from '../pages/analyst/FlaggedTransactions.jsx';

vi.mock('../api/axios.js', () => ({ default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock('react-hot-toast', () => ({ default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
import api from '../api/axios.js';

beforeEach(() => { vi.clearAllMocks(); localStorage.clear(); });

const AT = '2026-12-21T08:00:00.000Z';
const P = API_PATHS.PAY;
const NONE = { tier: 'NONE', reasons: [] };
const UNKNOWN = { tier: 'MEDIUM', reasons: ['The bank-registered name of this UPI ID could not be confirmed.'] };
const ACCOUNT = { account: { upiId: 'ann.payer123@fgpay', mobile: '5712345678', bankName: 'FinGuard Demo Bank', accountLast4: '0042', pinSet: true, pinLockedUntil: null },
  limits: { minAmount: 1, maxAmount: 100000, dailyAmountLimit: 100000, dailyCountLimit: 20, usedToday: 0, paymentsToday: 0 },
  pinRules: { digits: 6, maxAttempts: 3, lockMinutes: 30 } };
const RAVI = { upiId: 'ravi.kumar@fgpay', found: true, kind: 'PERSON', name: 'Ravi Kumar', verifiedMerchant: false, onFinGuard: false, risk: NONE };
const KYC_HIGH = { tier: 'HIGH', reasons: ['This mobile number is on the fraud-risk list as HIGH risk (simulated telecom fraud-risk list).'] };
const LOAN_VERY_HIGH = { tier: 'VERY_HIGH', reasons: ['This mobile number is on the fraud-risk list as VERY HIGH risk (simulated telecom fraud-risk list).'] };
const paid = (o = {}) => ({
  id: 't1', publicId: 'TXN-2026-00042', amount: 500, status: 'APPROVED', riskLevel: 'LOW', merchantName: 'Ravi Kumar', timestamp: AT, reasons: [], stepUp: null,
  pay: { kind: 'PERSON', upiRef: '412345678901', accountLast4: '0042', toName: 'Ravi Kumar', settlement: 'DEBITED', balanceAfter: 49500 }, ...o,
});

/** api.get by path; LOOKUP answers from `lookups` by upiId or mobile. */
function routes({ lookups = {}, saved = [] } = {}) {
  api.get.mockImplementation(async (url, config) => {
    if (url === P.ACCOUNT) return ok(ACCOUNT);
    if (url === P.CONTACTS) return ok([{ kind: 'PERSON', upiId: 'ravi.kumar@fgpay', name: 'Ravi Kumar' }]);
    if (url === P.RECENT) return ok([]);
    if (url === P.SAVED_CONTACTS) return ok(typeof saved === 'function' ? saved() : saved);
    if (url === P.LOOKUP) {
      const { upiId, mobile } = config.params;
      const hit = lookups[upiId ?? mobile];
      if (hit) return ok(hit);
      return ok({ upiId, found: false, kind: 'PERSON', name: null, verifiedMerchant: false, onFinGuard: false, risk: UNKNOWN });
    }
    return page([]);
  });
}
const enterPin = () => fireEvent.change(screen.getByLabelText('Enter your 6-digit UPI PIN'), { target: { value: '482915' } });
async function byMobile(number) {
  fireEvent.click(await screen.findByRole('button', { name: 'Mobile number' }));
  fireEvent.change(screen.getByLabelText('Mobile number'), { target: { value: number } });
  fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
}
async function byUpi(upiId) {
  fireEvent.change(await screen.findByLabelText('UPI ID of the person or shop'), { target: { value: upiId } });
  fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
}
const amount = async (value) => fireEvent.change(await screen.findByLabelText('Amount (₹)'), { target: { value } });

describe('Pay-2 helpers', () => {
  it('reads and shows mobile numbers like the server', () => {
    expect(normalizeMobile('+91 58110 00001')).toBe('5811000001');
    expect(normalizeMobile('05811000001')).toBe('5811000001');
    expect(normalizeMobile('919876543210')).toBe('9876543210');
    expect(normalizeMobile('4811000001')).toBe(''); // Indian mobile numbers start with 5–9
    expect(normalizeMobile('12345')).toBe('');
    expect(formatMobile('5811000001')).toBe('+91 58110 00001');
    expect(formatMobile(null)).toBe('');
  });

  it('describes what the customer saw before paying; reads the warning of a refusal', () => {
    expect(payCheckLines(null)).toEqual([]);
    expect(payCheckLines({ kind: 'PERSON' })).toEqual([]);
    expect(payCheckLines({ riskWarning: { tier: 'HIGH', acknowledged: true }, savedAs: 'Uncle', nameCheck: 'MISMATCH', viaMobile: true })).toEqual([
      'High-risk warning shown before paying; the customer confirmed and went on',
      'Saved contact "Uncle" (does not match the registered name)',
      'Paid by mobile number',
    ]);
    expect(payCheckLines({ riskWarning: { tier: 'MEDIUM' }, savedAs: 'Ravi', nameCheck: 'MATCH' }))
      .toEqual(['Caution shown before paying (medium risk)', 'Saved contact "Ravi" (matches the registered name)']);
    expect(refusalRisk(fail(409, 'x', { data: { code: 'PAYEE_RISK_BLOCKED', risk: LOAN_VERY_HIGH } }))).toEqual(LOAN_VERY_HIGH);
    expect(refusalRisk(new Error('x'))).toBeNull();
    expect(Object.keys(RISK_TIER_TEXT)).toEqual(['MEDIUM', 'HIGH', 'VERY_HIGH']);
  });
});

describe('Pay home', () => {
  it('shows the own UPI number and a "Pay phone number" action', async () => {
    routes();
    renderApp(<PayHome />, { auth: signedIn() });
    expect(await screen.findByTestId('own-mobile')).toHaveTextContent('+91 57123 45678');
    expect(screen.getByRole('link', { name: 'Pay phone number' })).toHaveAttribute('href', '/customer/pay/send?by=mobile');
  });
});

describe('pay by mobile number', () => {
  it('finds the person by number, shows the number, and sends viaMobile', async () => {
    routes({ lookups: { 5811000001: { ...RAVI, mobile: '5811000001', viaMobile: true } } });
    api.post.mockResolvedValue(ok(paid({ pay: { ...paid().pay, viaMobile: true } })));
    renderApp(<PaySend />, { auth: signedIn(), route: '/customer/pay/send?by=mobile' });
    fireEvent.change(await screen.findByLabelText('Mobile number'), { target: { value: '+91 58110 00001' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    expect(await screen.findByTestId('payee-mobile')).toHaveTextContent('+91 58110 00001');
    expect(api.get).toHaveBeenCalledWith(P.LOOKUP, { params: { mobile: '5811000001' } });
    expect(screen.queryByTestId('risk-banner')).toBeNull();
    await amount('500');
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByTestId('pay-summary')).toHaveTextContent('+91 58110 00001');
    enterPin();
    fireEvent.click(screen.getByRole('button', { name: 'Pay ₹500.00' }));
    await waitFor(() => expect(api.post).toHaveBeenCalled());
    expect(api.post.mock.calls[0][1]).toMatchObject({ upiId: 'ravi.kumar@fgpay', amount: 500, viaMobile: true });
    expect(api.post.mock.calls[0][1]).not.toHaveProperty('acknowledgeRisk');
  });

  it('a bad number, an unused number and the own number are explained, not looked up wrongly', async () => {
    routes({ lookups: {
      5000000001: { mobile: '5000000001', found: false, kind: 'PERSON', name: null, viaMobile: true, risk: NONE },
      5712345678: { mobile: '5712345678', found: true, self: true, viaMobile: true, risk: NONE },
    } });
    renderApp(<PaySend />, { auth: signedIn() });
    await byMobile('12345');
    expect(await screen.findByText(/Enter a 10-digit mobile number/)).toBeInTheDocument();
    expect(api.get).not.toHaveBeenCalledWith(P.LOOKUP, expect.anything());
    fireEvent.change(screen.getByLabelText('Mobile number'), { target: { value: '50000 00001' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    expect(await screen.findByText('No FinGuard Pay account uses +91 50000 00001. Check the number, or pay by UPI ID.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Mobile number'), { target: { value: '5712345678' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    expect(await screen.findByText('That is your own number. Enter the number of the person you want to pay.')).toBeInTheDocument();
    expect(screen.queryByTestId('payee-card')).toBeNull();
  });
});

describe('payee warnings', () => {
  it('MEDIUM: an amber caution, payment allowed, the caution repeated on the PIN step', async () => {
    routes();
    api.post.mockResolvedValue(ok(paid({ merchantName: 'stranger@okaxis' })));
    renderApp(<PaySend />, { auth: signedIn() });
    await byUpi('stranger@okaxis');
    const banner = await screen.findByTestId('risk-banner');
    expect(banner).toHaveAttribute('data-tier', 'MEDIUM');
    expect(banner).toHaveTextContent('Be careful');
    expect(banner).toHaveTextContent(UNKNOWN.reasons[0]);
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByTestId('payee-card')).toHaveTextContent('Name not available');
    await amount('200');
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByTestId('pay-summary')).toHaveTextContent(`Caution: ${UNKNOWN.reasons[0]}`);
    enterPin();
    fireEvent.click(screen.getByRole('button', { name: 'Pay ₹200.00' }));
    await waitFor(() => expect(api.post).toHaveBeenCalled());
    expect(api.post.mock.calls[0][1]).not.toHaveProperty('acknowledgeRisk');
    expect(api.post.mock.calls[0][1]).not.toHaveProperty('viaMobile');
  });

  it('HIGH: Continue needs "I understand"; the payment says acknowledgeRisk', async () => {
    routes({ lookups: { 5900000202: { upiId: 'kyc.update.desk@fgpay', found: true, kind: 'PERSON', name: 'KYC Update Desk', mobile: '5900000202', viaMobile: true, risk: KYC_HIGH } } });
    api.post.mockResolvedValue(ok(paid({ merchantName: 'KYC Update Desk', pay: { ...paid().pay, toName: 'KYC Update Desk', riskWarning: { ...KYC_HIGH, acknowledged: true } } })));
    renderApp(<PaySend />, { auth: signedIn() });
    await byMobile('5900000202');
    const banner = await screen.findByTestId('risk-banner');
    expect(banner).toHaveAttribute('data-tier', 'HIGH');
    expect(within(banner).getByText('High risk')).toBeInTheDocument();
    expect(within(banner).getByText(KYC_HIGH.reasons[0])).toBeInTheDocument();
    await amount('100');
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText(/tick "I understand the risk and still want to pay" to go on/)).toBeInTheDocument();
    expect(screen.queryByTestId('pay-summary')).toBeNull();

    fireEvent.click(screen.getByRole('checkbox', { name: 'I understand the risk and still want to pay' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByTestId('pay-summary')).toHaveTextContent('You confirmed the high-risk warning about this payee.');
    enterPin();
    fireEvent.click(screen.getByRole('button', { name: 'Pay ₹100.00' }));
    await waitFor(() => expect(api.post).toHaveBeenCalled());
    expect(api.post.mock.calls[0][1]).toMatchObject({ upiId: 'kyc.update.desk@fgpay', acknowledgeRisk: true, viaMobile: true });
  });

  it('VERY_HIGH: payment not allowed, no amount or Continue, no "Save contact"', async () => {
    routes({ lookups: { 'quickloan.help@fgpay': { upiId: 'quickloan.help@fgpay', found: true, kind: 'PERSON', name: 'Quick Loan Helpdesk', risk: LOAN_VERY_HIGH } } });
    renderApp(<PaySend />, { auth: signedIn() });
    await byUpi('quickloan.help@fgpay');
    const banner = await screen.findByTestId('risk-banner');
    expect(banner).toHaveTextContent('Payment not allowed');
    expect(banner).toHaveTextContent('1930');
    expect(screen.queryByLabelText('Amount (₹)')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save contact' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Pay someone else' }));
    expect(await screen.findByLabelText('UPI ID of the person or shop')).toBeInTheDocument();
  });

  it('the server knows more (409): back to the warning, which now shows its tier', async () => {
    routes({ lookups: { 'ravi.kumar@fgpay': RAVI } }); // the screen saw no warning (added to the watchlist meanwhile)
    api.post.mockRejectedValueOnce(fail(409, 'Read the warning about this payee and confirm before paying.',
      { data: { code: 'RISK_NOT_ACKNOWLEDGED', risk: { tier: 'HIGH', reasons: ['This UPI ID is on the fraud watchlist (linked to reported fraud). Payments to it are held for review.'] } } }));
    renderApp(<PaySend />, { auth: signedIn() });
    await byUpi('ravi.kumar@fgpay');
    await amount('1000');
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    enterPin();
    fireEvent.click(await screen.findByRole('button', { name: 'Pay ₹1,000.00' }));
    expect(await screen.findByTestId('risk-banner')).toHaveAttribute('data-tier', 'HIGH');
    expect(screen.getByText('Read the warning about this payee and confirm before paying.')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'I understand the risk and still want to pay' })).not.toBeChecked();
  });

  it('PAYEE_RISK_BLOCKED from the server: payment not allowed, with the server\'s words', async () => {
    routes({ lookups: { 'ravi.kumar@fgpay': RAVI } });
    api.post.mockRejectedValueOnce(fail(409, 'For your safety, FinGuard Pay does not allow payments to this UPI ID or number. No money was taken.',
      { data: { code: 'PAYEE_RISK_BLOCKED', risk: { tier: 'VERY_HIGH', reasons: ['Our fraud team confirmed fraud with this UPI ID.'] } } }));
    renderApp(<PaySend />, { auth: signedIn() });
    await byUpi('ravi.kumar@fgpay');
    await amount('1000');
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    enterPin();
    fireEvent.click(await screen.findByRole('button', { name: 'Pay ₹1,000.00' }));
    expect(await screen.findByText(/No money was taken/)).toBeInTheDocument();
    expect(screen.getByTestId('risk-banner')).toHaveTextContent('Our fraud team confirmed fraud with this UPI ID.');
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
  });
});

describe('saved contacts and the name check', () => {
  it('save a payee under your own name; the card then shows it; a mismatch is called out', async () => {
    let list = [];
    let savedAs = null;
    routes({
      saved: () => list,
      lookups: { get 'priya.sharma@fgpay'() {
        return { upiId: 'priya.sharma@fgpay', found: true, kind: 'PERSON', name: 'Priya Sharma', onFinGuard: false, verifiedMerchant: false, risk: NONE,
          ...(savedAs ? { savedAs, nameCheck: 'MISMATCH' } : {}) };
      } },
    });
    api.put.mockImplementation(async (url, body) => {
      savedAs = body.nickname;
      list = [{ upiId: body.upiId, nickname: body.nickname, savedAt: AT }];
      return ok(list);
    });
    renderApp(<PaySend />, { auth: signedIn() });
    await byUpi('priya.sharma@fgpay');
    fireEvent.click(await screen.findByRole('button', { name: 'Save contact' }));
    const name = screen.getByLabelText('Name in your contacts');
    expect(name).toHaveValue('Priya Sharma');
    fireEvent.change(name, { target: { value: '  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Enter a name for this contact.')).toBeInTheDocument();
    expect(api.put).not.toHaveBeenCalled();
    fireEvent.change(name, { target: { value: 'Mummy' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.put).toHaveBeenCalledWith(P.SAVED_CONTACTS, { upiId: 'priya.sharma@fgpay', nickname: 'Mummy' }));
    expect(await screen.findByTestId('name-mismatch')).toHaveTextContent('You saved this contact as "Mummy", but the bank-registered name is Priya Sharma.');
    expect(screen.getByTestId('payee-card')).toHaveTextContent('Saved in your contacts as Mummy');
    expect(screen.getByRole('button', { name: 'Rename contact' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Change payee' }));
    const mine = await screen.findByTestId('saved-contacts');
    expect(within(mine).getByText('Mummy')).toBeInTheDocument();
  });

  it('My contacts: tap to pay (looked up), remove with the cross', async () => {
    let list = [{ upiId: 'ravi.kumar@fgpay', nickname: 'Ravi bhai', savedAt: AT }];
    routes({ saved: () => list, lookups: { 'ravi.kumar@fgpay': { ...RAVI, savedAs: 'Ravi bhai', nameCheck: 'MATCH' } } });
    api.delete.mockImplementation(async () => { list = []; return ok(list); });
    const first = renderApp(<PaySend />, { auth: signedIn() });
    const mine = await screen.findByTestId('saved-contacts');
    fireEvent.click(within(mine).getByRole('button', { name: (n) => n.includes('Ravi bhai') && !n.startsWith('Remove') }));
    expect(await screen.findByTestId('payee-card')).toHaveTextContent('Saved in your contacts as Ravi bhai');
    expect(screen.queryByTestId('name-mismatch')).toBeNull();
    first.unmount();

    renderApp(<PaySend />, { auth: signedIn() });
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Ravi bhai from my contacts' }));
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith(`${P.SAVED_CONTACTS}/ravi.kumar%40fgpay`));
    await waitFor(() => expect(screen.queryByTestId('saved-contacts')).toBeNull());
  });
});

describe('payment details show what the customer was shown', () => {
  const pay = { kind: 'PERSON', upiRef: '412345678901', settlement: 'RESERVED', accountLast4: '0042', savedAs: 'Uncle', nameCheck: 'MISMATCH', viaMobile: true,
    riskWarning: { tier: 'HIGH', reasons: ['x'], acknowledged: true } };

  it('customer', async () => {
    const t = { _id: 't1', publicId: 'TXN-7', amount: 1000, merchantName: 'Anil Reddy', merchantCategory: 'P2P_TRANSFER', paymentMethod: 'UPI',
      location: { city: 'Mumbai' }, deviceId: 'web-1', status: 'HELD', riskLevel: 'HIGH', fraudScore: 60, recommendedAction: 'HOLD', estimatedLoss: 0,
      timestamp: AT, reasons: [], scoreBreakdown: [], pay };
    api.get.mockImplementation(async (url) => (url === '/customer-api/transactions/t1' ? ok({ transaction: t, deviceReputation: null }) : page([t])));
    renderApp(<TransactionHistory />, { auth: signedIn(), route: '/customer/transactions?open=t1' });
    const dialog = await screen.findByRole('dialog', { name: 'Transaction details' });
    expect(await within(dialog).findByTestId('pay-checks')).toHaveTextContent(
      'High-risk warning shown before paying; the customer confirmed and went on · Saved contact "Uncle" (does not match the registered name) · Paid by mobile number');
  });

  it('analyst', async () => {
    const tx = { _id: 't1', publicId: 'TXN-1', userId: { name: 'Asha' }, merchantName: 'Anil Reddy', amount: 1000, fraudScore: 60, riskLevel: 'HIGH', status: 'HELD', timestamp: AT };
    api.get.mockImplementation(async (url) => (url === '/analyst-api/flagged-transactions' ? page([tx], 1, 1, 20)
      : ok({ transaction: { ...tx, deviceId: 'd', location: {}, scoreBreakdown: [], pay }, deviceReputation: null, fraudAlert: { _id: 'fa1', status: 'OPEN' }, existingCase: null })));
    renderApp(<FlaggedTransactions />, { auth: signedIn({ role: 'ANALYST' }) });
    fireEvent.click(await screen.findByRole('button', { name: 'Investigate TXN-1' }));
    const checks = await screen.findByTestId('pay-checks');
    expect(within(checks).getAllByRole('listitem')).toHaveLength(3);
    expect(checks).toHaveTextContent('High-risk warning shown before paying; the customer confirmed and went on');
  });
});
