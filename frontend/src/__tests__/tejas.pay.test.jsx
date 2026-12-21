// TEJAS Pay-1b (frontend): FinGuard Pay, the app-style UPI screens — helpers, Pay home (account, PIN prompt, balance
// after the PIN, Pay again, limits, city, sound, activity), the payment flow (verify a UPI ID, amount, PIN, results,
// refusals, retries with the same Idempotency-Key, the security code), history, the UPI PIN page, the bottom menu,
// notifications, the payment details for customers and analysts, and the admin "Demo money" dialog.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen, fireEvent, within, waitFor } from '@testing-library/react';
import { Routes, Route, useLocation } from 'react-router-dom';
import { renderApp, ok, page, fail, signedIn } from '../tests/utils.jsx';
import { API_PATHS } from '../utils/constants.js';
import { NOTIFICATION_COLORS } from '../utils/common.js';
import { CUSTOMER_NAV, CUSTOMER_BOTTOM_NAV } from '../utils/navigation.js';
import {
  parseAmount, payOutcome, formatUpiRef, isWeakPin, newPinProblem, getPayCity, setPayCity, DEFAULT_PAY_CITY,
  isPaySoundOn, setPaySoundOn, primePaySound, playPaidFeedback, refusalCode, normalizeUpiId, UPI_ID_PATTERN,
} from '../utils/pay.js';
import PayHome from '../pages/customer/pay/PayHome.jsx';
import PaySend from '../pages/customer/pay/PaySend.jsx';
import PayHistory from '../pages/customer/pay/PayHistory.jsx';
import PayPin from '../pages/customer/pay/PayPin.jsx';
import BottomNav from '../components/shared/BottomNav.jsx';
import NotificationPanel from '../components/shared/NotificationPanel.jsx';
import TransactionHistory from '../pages/customer/TransactionHistory.jsx';
import FlaggedTransactions from '../pages/analyst/FlaggedTransactions.jsx';
import UserManagement from '../pages/admin/UserManagement.jsx';

vi.mock('../api/axios.js', () => ({ default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock('react-hot-toast', () => ({ default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
import api from '../api/axios.js';

beforeEach(() => { vi.clearAllMocks(); localStorage.clear(); });
afterEach(() => { vi.unstubAllGlobals(); });

const AT = '2026-12-14T08:00:00.000Z';
const P = API_PATHS.PAY;
const ACCOUNT = (o = {}) => ({
  account: { upiId: 'test.user123@fgpay', bankName: 'FinGuard Demo Bank', accountLast4: '0042', pinSet: true, pinLockedUntil: null, simulated: true, ...o },
  limits: { minAmount: 1, maxAmount: 100000, dailyAmountLimit: 100000, dailyCountLimit: 20, usedToday: 850, paymentsToday: 1 },
  pinRules: { digits: 6, maxAttempts: 3, lockMinutes: 30 },
});
const CONTACTS = [
  { kind: 'PERSON', upiId: 'ravi.kumar@fgpay', name: 'Ravi Kumar' },
  { kind: 'MERCHANT', upiId: 'dailymart@fgpay', name: 'Daily Mart Supermarket', category: 'GROCERY', verifiedMerchant: true },
];
const DAILY = { upiId: 'dailymart@fgpay', found: true, kind: 'MERCHANT', name: 'Daily Mart Supermarket', verifiedMerchant: true, category: 'GROCERY', onFinGuard: false };
const paid = (o = {}) => ({
  id: 't1', publicId: 'TXN-2026-00042', amount: 850, status: 'APPROVED', riskLevel: 'LOW', merchantName: 'Daily Mart Supermarket',
  payee: { vpa: 'dailymart@fgpay' }, timestamp: AT, reasons: [], stepUp: null,
  pay: { kind: 'MERCHANT', note: 'groceries', upiRef: '412345678901', accountLast4: '0042', toName: 'Daily Mart Supermarket', verifiedMerchant: true, settlement: 'DEBITED', balanceAfter: 49150 },
  ...o,
});

/** api.get answers by path (anything else: an empty page). */
function routeGet(map) {
  api.get.mockImplementation(async (url, config) => (url in map
    ? (typeof map[url] === 'function' ? map[url](config) : map[url])
    : page([])));
}
const sendScreens = () => routeGet({ [P.ACCOUNT]: ok(ACCOUNT()), [P.CONTACTS]: ok(CONTACTS), [P.RECENT]: ok([]), [P.LOOKUP]: ok(DAILY) });

function Where() { const l = useLocation(); return <p data-testid="where">{`${l.pathname}${l.search}`}</p>; }

// ── helpers ───────────────────────────────────────────────────────────────────────────────────────────────
describe('FinGuard Pay helpers', () => {
  it('amounts: ₹1 to ₹1,00,000, at most 2 decimals, commas allowed', () => {
    expect(parseAmount('850')).toEqual({ amount: 850, error: '' });
    expect(parseAmount('1,000.50')).toEqual({ amount: 1000.5, error: '' });
    expect(parseAmount('')).toMatchObject({ amount: null, error: 'Enter an amount.' });
    expect(parseAmount('0.5').error).toMatch(/smallest/);
    expect(parseAmount('100000.01').error).toMatch(/at most ₹1,00,000/);
    expect(parseAmount('12.345').error).toMatch(/2 decimals/);
    expect(parseAmount('abc').error).toMatch(/2 decimals/);
  });

  it('what a payment means for the customer', () => {
    expect(payOutcome(paid())).toBe('PAID');
    expect(payOutcome({ status: 'APPROVED', pay: { settlement: 'RESERVED' } })).toBe('PAID');
    expect(payOutcome({ status: 'APPROVED', pay: { settlement: 'NOT_DEBITED', failure: 'INSUFFICIENT_BALANCE' } })).toBe('NOT_SENT');
    expect(payOutcome({ status: 'PENDING_STEP_UP' })).toBe('CHECK');
    expect(payOutcome({ status: 'HELD' })).toBe('HELD');
    expect(payOutcome({ status: 'BLOCKED' })).toBe('DECLINED');
    expect(payOutcome({ status: 'CANCELLED' })).toBe('CANCELLED');
  });

  it('reference numbers, UPI IDs and PIN rules (same as the server)', () => {
    expect(formatUpiRef('412345678901')).toBe('4123 4567 8901');
    expect(normalizeUpiId('  Ravi.Kumar@FGPAY ')).toBe('ravi.kumar@fgpay');
    expect(UPI_ID_PATTERN.test('ravi.kumar@fgpay')).toBe(true);
    expect(UPI_ID_PATTERN.test('not an id')).toBe(false);
    for (const weak of ['111111', '123456', '987654']) expect(isWeakPin(weak)).toBe(true);
    expect(isWeakPin('482915')).toBe(false);
    expect(newPinProblem('12345', '12345')).toMatch(/exactly 6 digits/);
    expect(newPinProblem('123456', '123456')).toMatch(/harder to guess/);
    expect(newPinProblem('482915', '482916')).toMatch(/not the same/);
    expect(newPinProblem('482915', '482915')).toBe('');
    expect(refusalCode(fail(400, 'x', { data: { code: 'PIN_INCORRECT' } }))).toBe('PIN_INCORRECT');
    expect(refusalCode(new Error('x'))).toBe('');
  });

  it('the "paying from" city and the sound setting are remembered in this browser', () => {
    expect(getPayCity()).toBe(DEFAULT_PAY_CITY);
    expect(setPayCity('  Pune ')).toBe('Pune');
    expect(getPayCity()).toBe('Pune');
    expect(setPayCity('   ')).toBe(DEFAULT_PAY_CITY); // blank never replaces the city
    expect(getPayCity()).toBe('Pune');
    expect(isPaySoundOn()).toBe(true);
    setPaySoundOn(false);
    expect(isPaySoundOn()).toBe(false);
  });

  it('plays a short chime and vibrates after a payment; silent and safe without Web Audio', () => {
    const vibrate = vi.fn();
    vi.stubGlobal('navigator', { ...navigator, vibrate });
    playPaidFeedback(); // no audio context yet: vibration only, no error
    expect(vibrate).toHaveBeenCalledWith([60, 40, 60]);

    const osc = { connect: vi.fn(() => ({ connect: vi.fn() })), start: vi.fn(), stop: vi.fn(), frequency: {} };
    const gain = { gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() }, connect: vi.fn() };
    const Ctx = vi.fn(function Ctx() {
      return { state: 'suspended', resume: vi.fn(), currentTime: 0, destination: {}, createOscillator: () => ({ ...osc }), createGain: () => gain };
    });
    vi.stubGlobal('AudioContext', Ctx);
    primePaySound();
    playPaidFeedback();
    expect(Ctx).toHaveBeenCalledTimes(1);
    expect(gain.gain.exponentialRampToValueAtTime).toHaveBeenCalled();
  });
});

// ── Pay home ──────────────────────────────────────────────────────────────────────────────────────────────
describe('Pay home', () => {
  it('first visit: the account and own UPI ID, and a prompt to create the UPI PIN (no balance without it)', async () => {
    routeGet({ [P.ACCOUNT]: ok(ACCOUNT({ pinSet: false })), [P.RECENT]: ok([]), [P.ACTIVITY]: page([]) });
    renderApp(<PayHome />, { auth: signedIn() });
    expect(await screen.findByTestId('own-upi-id')).toHaveTextContent('test.user123@fgpay');
    expect(screen.getByText(/FinGuard Demo Bank ••0042/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Create UPI PIN' })).toHaveAttribute('href', '/customer/pay/pin');
    expect(screen.getByText(/never sent by SMS or email/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Check balance' })).toBeNull();
    expect(screen.getByText('People and shops you pay will appear here.')).toBeInTheDocument();
    expect(screen.getByText('No FinGuard Pay payments yet.')).toBeInTheDocument();
    expect(screen.getByText(/FinGuard Pay is a simulation/)).toBeInTheDocument();
  });

  it('shows today\'s limits, Pay again, recent activity (sent and received) and the quick actions', async () => {
    routeGet({
      [P.ACCOUNT]: ok(ACCOUNT()),
      [P.RECENT]: ok([{ upiId: 'dailymart@fgpay', name: 'Daily Mart Supermarket', kind: 'MERCHANT', verifiedMerchant: true, payments: 2, lastPaidAt: AT }]),
      [P.ACTIVITY]: page([
        { direction: 'SENT', id: 't1', publicId: 'TXN-1', amount: 850, toName: 'Daily Mart Supermarket', kind: 'MERCHANT', status: 'APPROVED', settlement: 'DEBITED', upiRef: '1', timestamp: AT },
        { direction: 'SENT', id: 't2', publicId: 'TXN-2', amount: 1000, toName: 'Ravi Kumar', kind: 'PERSON', status: 'HELD', settlement: 'RESERVED', upiRef: '2', timestamp: AT },
        { direction: 'RECEIVED', amount: 500, fromName: 'Bea Receiver', fromUpiId: 'bea101@fgpay', note: 'rent', upiRef: '3', timestamp: AT },
      ]),
    });
    renderApp(<PayHome />, { auth: signedIn() });
    expect(await screen.findByTestId('pay-limits')).toHaveTextContent('₹850.00 of ₹1,00,000.00 used · 1 of 20 payments');
    expect(within(await screen.findByTestId('pay-again')).getByRole('link', { name: /Pay Daily Mart Supermarket again/ }))
      .toHaveAttribute('href', '/customer/pay/send?to=dailymart%40fgpay');
    const sent = screen.getAllByTestId('activity-sent');
    expect(sent[0]).toHaveTextContent('Paid to Daily Mart Supermarket');
    expect(sent[0]).toHaveTextContent('−₹850.00');
    expect(within(sent[0]).getByRole('link')).toHaveAttribute('href', '/customer/transactions?open=t1');
    expect(sent[1]).toHaveTextContent('To Ravi Kumar');
    expect(sent[1]).toHaveTextContent('Held for review · money set aside');
    expect(screen.getByTestId('activity-received')).toHaveTextContent('Received from Bea Receiver');
    expect(screen.getByTestId('activity-received')).toHaveTextContent('+₹500.00');
    const actions = within(screen.getByRole('navigation', { name: 'FinGuard Pay actions' }));
    expect(actions.getByRole('link', { name: 'Pay UPI ID' })).toHaveAttribute('href', '/customer/pay/send');
    expect(actions.getByRole('link', { name: 'Pay contacts' })).toHaveAttribute('href', '/customer/pay/send?view=contacts');
  });

  it('Check balance asks for the UPI PIN first; a wrong PIN says so', async () => {
    routeGet({ [P.ACCOUNT]: ok(ACCOUNT()), [P.RECENT]: ok([]), [P.ACTIVITY]: page([]) });
    api.post
      .mockRejectedValueOnce(fail(400, 'Incorrect UPI PIN. 2 tries left before PIN payments are locked.', { data: { code: 'PIN_INCORRECT', attemptsLeft: 2 } }))
      .mockResolvedValueOnce(ok({ balance: 49150, reserved: 1000, available: 48150 }));
    renderApp(<PayHome />, { auth: signedIn() });
    fireEvent.click(await screen.findByRole('button', { name: 'Check balance' }));
    const dialog = screen.getByRole('dialog', { name: 'Check balance' });
    expect(within(dialog).getByRole('button', { name: 'Show balance' })).toBeDisabled();
    for (const d of ['4', '8', '2', '9', '1', '6']) fireEvent.click(within(dialog).getByRole('button', { name: d }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Show balance' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Incorrect UPI PIN. 2 tries left');
    expect(within(dialog).getByLabelText('Enter your 6-digit UPI PIN')).toHaveValue(''); // cleared after each try

    fireEvent.change(within(dialog).getByLabelText('Enter your 6-digit UPI PIN'), { target: { value: '48a2915' } }); // digits only
    expect(within(dialog).getByLabelText('Enter your 6-digit UPI PIN')).toHaveValue('482915');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Show balance' }));
    const shown = await within(dialog).findByTestId('balance-result');
    expect(shown).toHaveTextContent('₹49,150.00');
    expect(shown).toHaveTextContent('Set aside for payments being checked₹1,000.00');
    expect(shown).toHaveTextContent('You can spend now₹48,150.00');
    expect(api.post).toHaveBeenLastCalledWith(P.BALANCE, { pin: '482915' });
  });

  it('a locked PIN is explained with the reset link; city and sound can be changed', async () => {
    routeGet({ [P.ACCOUNT]: ok(ACCOUNT({ pinLockedUntil: AT })), [P.RECENT]: ok([]), [P.ACTIVITY]: page([]) });
    renderApp(<PayHome />, { auth: signedIn() });
    expect(await screen.findByText(/UPI PIN payments are locked after 3 wrong PINs/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Reset your UPI PIN' })).toHaveAttribute('href', '/customer/pay/pin');

    expect(screen.getByTestId('pay-city')).toHaveTextContent('Mumbai');
    fireEvent.click(screen.getByRole('button', { name: 'Change city' }));
    fireEvent.change(screen.getByLabelText('City you are paying from'), { target: { value: 'Hyderabad' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByTestId('pay-city')).toHaveTextContent('Hyderabad');
    expect(getPayCity()).toBe('Hyderabad');

    const sound = screen.getByRole('button', { name: /Payment sound on/ });
    expect(sound).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(sound);
    expect(screen.getByRole('button', { name: /Payment sound off/ })).toHaveAttribute('aria-pressed', 'false');
    expect(isPaySoundOn()).toBe(false);
  });

  it('copies the UPI ID, or says how to copy it when the browser refuses', async () => {
    routeGet({ [P.ACCOUNT]: ok(ACCOUNT()), [P.RECENT]: ok([]), [P.ACTIVITY]: page([]) });
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('denied'));
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    renderApp(<PayHome />, { auth: signedIn() });
    fireEvent.click(await screen.findByRole('button', { name: 'Copy UPI ID' }));
    expect(await screen.findByText('UPI ID copied.')).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith('test.user123@fgpay');
    fireEvent.click(screen.getByRole('button', { name: 'Copy UPI ID' }));
    expect(await screen.findByText(/Copy did not work here/)).toBeInTheDocument();
  });

  it('a failed account load shows Retry', async () => {
    let calls = 0;
    routeGet({ [P.ACCOUNT]: () => { calls += 1; return calls === 1 ? Promise.reject(fail(500, 'Server error.')) : ok(ACCOUNT()); }, [P.RECENT]: ok([]), [P.ACTIVITY]: page([]) });
    renderApp(<PayHome />, { auth: signedIn() });
    expect(await screen.findByText('Your account: Server error.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByTestId('own-upi-id')).toBeInTheDocument();
  });
});

// ── paying ────────────────────────────────────────────────────────────────────────────────────────────────
const enterPin = (pin = '482915') => fireEvent.change(screen.getByLabelText('Enter your 6-digit UPI PIN'), { target: { value: pin } });

async function toPinStep({ amount = '850', note = 'groceries' } = {}) {
  fireEvent.change(await screen.findByLabelText('UPI ID of the person or shop'), { target: { value: 'DailyMart@FGPAY' } });
  fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
  expect(await screen.findByTestId('payee-card')).toHaveTextContent('Daily Mart Supermarket');
  fireEvent.change(screen.getByLabelText('Amount (₹)'), { target: { value: amount } });
  if (note) fireEvent.change(screen.getByLabelText('Note (optional)'), { target: { value: note } });
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  await screen.findByTestId('pay-summary');
}

describe('paying', () => {
  it('verify a UPI ID → amount → UPI PIN → paid: reference, account, balance left; the request is exact', async () => {
    sendScreens();
    api.post.mockResolvedValue(ok(paid(), { message: 'Payment submitted.' }));
    setPayCity('Pune');
    renderApp(<PaySend />, { auth: signedIn() });
    await toPinStep();
    expect(api.get).toHaveBeenCalledWith(P.LOOKUP, { params: { upiId: 'dailymart@fgpay' } });
    const summary = screen.getByTestId('pay-summary');
    expect(summary).toHaveTextContent('₹850.00');
    expect(summary).toHaveTextContent('to Daily Mart Supermarket');
    expect(summary).toHaveTextContent('From FinGuard Demo Bank ••0042 · paying from Pune on this device');
    expect(screen.getByRole('button', { name: 'Pay ₹850.00' })).toBeDisabled();
    enterPin();
    fireEvent.click(screen.getByRole('button', { name: 'Pay ₹850.00' }));

    const result = await screen.findByTestId('pay-result');
    expect(result).toHaveAttribute('data-outcome', 'PAID');
    expect(within(result).getByRole('heading', { name: 'Paid' })).toBeInTheDocument();
    const receipt = within(result).getByTestId('pay-receipt');
    expect(receipt).toHaveTextContent('UPI reference4123 4567 8901');
    expect(receipt).toHaveTextContent('Balance left₹49,150.00');
    expect(receipt).toHaveTextContent('Notegroceries');
    expect(within(result).getByRole('link', { name: 'Payment details' })).toHaveAttribute('href', '/customer/transactions?open=t1');

    const [url, body, config] = api.post.mock.calls[0];
    expect(url).toBe(P.PAY);
    expect(body).toEqual({ upiId: 'dailymart@fgpay', amount: 850, note: 'groceries', pin: '482915', deviceId: expect.stringMatching(/^web-/), location: { city: 'Pune', country: 'IN' } });
    expect(config.headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('a wrong PIN keeps the PIN screen; the retry uses the SAME Idempotency-Key; a new payment gets a new one', async () => {
    sendScreens();
    api.post
      .mockRejectedValueOnce(fail(400, 'Incorrect UPI PIN. 2 tries left before PIN payments are locked.', { data: { code: 'PIN_INCORRECT', attemptsLeft: 2 } }))
      .mockResolvedValueOnce(ok(paid()))
      .mockResolvedValueOnce(ok(paid({ id: 't2' })));
    renderApp(<PaySend />, { auth: signedIn() });
    await toPinStep({ note: '' });
    enterPin('000001');
    fireEvent.click(screen.getByRole('button', { name: 'Pay ₹850.00' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Incorrect UPI PIN. 2 tries left');
    expect(screen.getByLabelText('Enter your 6-digit UPI PIN')).toHaveValue('');
    enterPin();
    fireEvent.click(screen.getByRole('button', { name: 'Pay ₹850.00' }));
    await screen.findByTestId('pay-result');
    const keys = api.post.mock.calls.map((c) => c[2].headers['Idempotency-Key']);
    expect(keys[1]).toBe(keys[0]);
    expect(api.post.mock.calls[0][1]).not.toHaveProperty('note'); // an empty note is not sent

    fireEvent.click(screen.getByRole('button', { name: 'Pay again' }));
    fireEvent.change(screen.getByLabelText('Amount (₹)'), { target: { value: '100' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    enterPin();
    fireEvent.click(await screen.findByRole('button', { name: 'Pay ₹100.00' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(3));
    expect(api.post.mock.calls[2][2].headers['Idempotency-Key']).not.toBe(keys[0]);
  });

  it('refusals explain the way out: locked PIN, frozen UPI, not enough balance (back to the amount)', async () => {
    sendScreens();
    api.post
      .mockRejectedValueOnce(fail(423, 'UPI PIN payments are locked after 3 wrong PINs.', { data: { code: 'PIN_LOCKED' } }))
      .mockRejectedValueOnce(fail(409, 'UPI payments are frozen on your account.', { data: { code: 'PAYMENT_METHOD_FROZEN' } }))
      .mockRejectedValueOnce(fail(409, 'Not enough balance in your account for this payment.', { data: { code: 'INSUFFICIENT_BALANCE' } }));
    renderApp(<PaySend />, { auth: signedIn() });
    await toPinStep();
    const pay = () => { enterPin(); fireEvent.click(screen.getByRole('button', { name: 'Pay ₹850.00' })); };
    pay();
    expect(await screen.findByRole('link', { name: 'Reset your UPI PIN' })).toHaveAttribute('href', '/customer/pay/pin');
    pay();
    expect(await screen.findByRole('link', { name: 'Open Payment controls' })).toHaveAttribute('href', '/customer');
    pay();
    fireEvent.click(await screen.findByRole('button', { name: 'Change the amount' }));
    expect(screen.getByLabelText('Amount (₹)')).toHaveValue('850');
  });

  it('checks the amount before the PIN step', async () => {
    sendScreens();
    renderApp(<PaySend />, { auth: signedIn() });
    fireEvent.change(await screen.findByLabelText('UPI ID of the person or shop'), { target: { value: 'dailymart@fgpay' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    await screen.findByTestId('payee-card');
    fireEvent.change(screen.getByLabelText('Amount (₹)'), { target: { value: '150000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(screen.getByText('One UPI payment can be at most ₹1,00,000.')).toBeInTheDocument();
    expect(screen.getByLabelText('Amount (₹)')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.queryByTestId('pay-summary')).toBeNull();
  });

  it('a malformed or own UPI ID is refused; an unknown one shows "Name not available" with a warning', async () => {
    routeGet({
      [P.ACCOUNT]: ok(ACCOUNT()), [P.CONTACTS]: ok(CONTACTS), [P.RECENT]: ok([]),
      [P.LOOKUP]: (() => {
        let n = 0;
        return () => { n += 1; return n === 1 ? ok({ upiId: 'test.user123@fgpay', found: true, self: true, kind: 'PERSON', name: null }) : ok({ upiId: 'stranger@okaxis', found: false, kind: 'PERSON', name: null, verifiedMerchant: false, onFinGuard: false }); };
      })(),
    });
    renderApp(<PaySend />, { auth: signedIn() });
    const input = await screen.findByLabelText('UPI ID of the person or shop');
    fireEvent.change(input, { target: { value: 'not an id' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a UPI ID like name@bank.');
    expect(api.get).not.toHaveBeenCalledWith(P.LOOKUP, expect.anything());

    fireEvent.change(input, { target: { value: 'test.user123@fgpay' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    expect(await screen.findByText(/That is your own UPI ID/)).toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'stranger@okaxis' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    const card = await screen.findByTestId('payee-card');
    expect(card).toHaveTextContent('Name not available');
    expect(card).toHaveTextContent(/not in the demo directory/);
  });

  it('demo contacts can be picked (looked up first, Pay-2); "Pay again" (?to=) starts at the amount', async () => {
    const RAVI = { upiId: 'ravi.kumar@fgpay', found: true, kind: 'PERSON', name: 'Ravi Kumar', verifiedMerchant: false, onFinGuard: false, risk: { tier: 'NONE', reasons: [] } };
    routeGet({ [P.ACCOUNT]: ok(ACCOUNT()), [P.CONTACTS]: ok(CONTACTS), [P.RECENT]: ok([]),
      [P.LOOKUP]: (config) => ok(config.params.upiId === 'ravi.kumar@fgpay' ? RAVI : DAILY) });
    const first = renderApp(<PaySend />, { auth: signedIn(), route: '/customer/pay/send?view=contacts' });
    fireEvent.click(await screen.findByRole('button', { name: /Ravi Kumar/ }));
    expect(await screen.findByTestId('payee-card')).toHaveTextContent('Ravi Kumar');
    expect(api.get).toHaveBeenCalledWith(P.LOOKUP, { params: { upiId: 'ravi.kumar@fgpay' } }); // the current warning
    first.unmount();

    renderApp(<PaySend />, { auth: signedIn(), route: '/customer/pay/send?to=dailymart%40fgpay' });
    expect(await screen.findByTestId('payee-card')).toHaveTextContent('Verified merchant');
    expect(api.get).toHaveBeenCalledWith(P.LOOKUP, expect.objectContaining({ params: { upiId: 'dailymart@fgpay' } }));
  });

  it('no UPI PIN yet: the PIN step sends the customer to create one', async () => {
    routeGet({ [P.ACCOUNT]: ok(ACCOUNT({ pinSet: false })), [P.CONTACTS]: ok(CONTACTS), [P.RECENT]: ok([]), [P.LOOKUP]: ok(DAILY) });
    renderApp(<PaySend />, { auth: signedIn() });
    await toPinStep();
    expect(screen.getByRole('link', { name: 'Create UPI PIN' })).toHaveAttribute('href', '/customer/pay/pin');
    expect(screen.queryByLabelText('Enter your 6-digit UPI PIN')).toBeNull();
  });

  it('held, stopped and not-sent payments say what happened to the money', async () => {
    sendScreens();
    api.post
      .mockResolvedValueOnce(ok(paid({ status: 'HELD', riskLevel: 'HIGH', pay: { ...paid().pay, settlement: 'RESERVED', balanceAfter: undefined } })))
      .mockResolvedValueOnce(ok(paid({ id: 't2', status: 'BLOCKED', riskLevel: 'CRITICAL', reasons: ['Payee is on the watchlist'], pay: { ...paid().pay, settlement: 'NOT_DEBITED', balanceAfter: undefined } })))
      .mockResolvedValueOnce(ok(paid({ id: 't3', pay: { ...paid().pay, settlement: 'NOT_DEBITED', failure: 'INSUFFICIENT_BALANCE', balanceAfter: undefined } })));
    renderApp(<PaySend />, { auth: signedIn() });
    await toPinStep();
    enterPin();
    fireEvent.click(screen.getByRole('button', { name: 'Pay ₹850.00' }));
    const result = await screen.findByTestId('pay-result');
    expect(result).toHaveAttribute('data-outcome', 'HELD');
    expect(result).toHaveTextContent(/set aside, not sent/);
    expect(within(result).queryByText('Balance left')).toBeNull();

    const again = async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Pay again' }));
      fireEvent.change(screen.getByLabelText('Amount (₹)'), { target: { value: '850' } });
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
      enterPin();
      fireEvent.click(await screen.findByRole('button', { name: 'Pay ₹850.00' }));
      return screen.findByTestId('pay-result');
    };
    await again();
    await waitFor(() => expect(screen.getByTestId('pay-result')).toHaveAttribute('data-outcome', 'DECLINED'));
    expect(screen.getByTestId('pay-result')).toHaveTextContent('No money was taken.');
    expect(screen.getByTestId('pay-result')).toHaveTextContent('Main reason: Payee is on the watchlist');
    await again();
    await waitFor(() => expect(screen.getByTestId('pay-result')).toHaveAttribute('data-outcome', 'NOT_SENT'));
    expect(screen.getByTestId('pay-result')).toHaveTextContent(/balance was too low/);
  });

  it('a MEDIUM payment asks for the security code here; the right code shows "Paid" with the balance from the server', async () => {
    const ID = 't9';
    const inFive = new Date(Date.now() + 5 * 60_000).toISOString();
    const stepUp = { method: 'IN_APP_CODE', issuedAt: AT, expiresAt: inFive, attemptsLeft: 3, resendsLeft: 1 };
    const waiting = paid({ id: ID, status: 'PENDING_STEP_UP', riskLevel: 'MEDIUM', stepUp, pay: { ...paid().pay, settlement: 'RESERVED', balanceAfter: undefined } });
    routeGet({
      [P.ACCOUNT]: ok(ACCOUNT()), [P.CONTACTS]: ok(CONTACTS), [P.RECENT]: ok([]), [P.LOOKUP]: ok(DAILY),
      [`/customer-api/transactions/${ID}/step-up`]: ok({ status: 'PENDING_STEP_UP', stepUp, simulatedSms: { message: 'Simulated SMS: 048213 is your FinGuardAI security code.', sentAt: AT }, transaction: { _id: ID, status: 'PENDING_STEP_UP' } }),
      [`/customer-api/transactions/${ID}`]: ok({ transaction: { _id: ID, status: 'APPROVED', pay: { ...paid().pay, settlement: 'DEBITED', balanceAfter: 49150 } } }),
    });
    api.post.mockImplementation(async (url) => (url === P.PAY ? ok(waiting)
      : ok({ status: 'APPROVED', stepUp: { ...stepUp, outcome: 'VERIFIED' }, transaction: { _id: ID, status: 'APPROVED', pay: { settlement: 'RESERVED' } } })));
    renderApp(<PaySend />, { auth: signedIn() });
    await toPinStep();
    enterPin();
    fireEvent.click(screen.getByRole('button', { name: 'Pay ₹850.00' }));
    const result = await screen.findByTestId('pay-result');
    expect(result).toHaveAttribute('data-outcome', 'CHECK');
    expect(result).toHaveTextContent('Extra check needed');
    fireEvent.change(await within(result).findByLabelText('Security code'), { target: { value: '048213' } });
    fireEvent.click(within(result).getByRole('button', { name: 'Verify and pay' }));
    await waitFor(() => expect(screen.getByTestId('pay-result')).toHaveAttribute('data-outcome', 'PAID'));
    expect(screen.getByTestId('pay-receipt')).toHaveTextContent('Balance left₹49,150.00');
  });
});

// ── history and PIN ───────────────────────────────────────────────────────────────────────────────────────
describe('history and the UPI PIN page', () => {
  it('history lists sent and received payments with paging', async () => {
    api.get.mockResolvedValue({ data: { success: true, data: [
      { direction: 'SENT', id: 't1', amount: 300, toName: 'Fresh Bites Restaurant', kind: 'MERCHANT', status: 'CANCELLED', settlement: 'NOT_DEBITED', upiRef: '1', timestamp: AT },
      { direction: 'RECEIVED', amount: 500, fromName: 'Ann Payer', fromUpiId: 'ann1@fgpay', note: '', upiRef: '2', timestamp: AT },
    ], pagination: { page: 1, limit: 20, total: 25, pages: 2 } } });
    renderApp(<PayHistory />, { auth: signedIn() });
    expect(await screen.findByText('To Fresh Bites Restaurant')).toBeInTheDocument();
    expect(screen.getByText('Not completed')).toBeInTheDocument();
    expect(screen.getByText('Received from Ann Payer')).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledWith(P.ACTIVITY, expect.objectContaining({ params: { page: 1, limit: 20 } }));
    fireEvent.click(screen.getByRole('button', { name: /next/i }));
    await waitFor(() => expect(api.get).toHaveBeenLastCalledWith(P.ACTIVITY, expect.objectContaining({ params: { page: 2, limit: 20 } })));
  });

  it('create a PIN: typed twice, easy PINs refused before sending', async () => {
    api.get.mockResolvedValue(ok(ACCOUNT({ pinSet: false })));
    api.put.mockResolvedValue({ data: { success: true, message: 'Your UPI PIN is set.', data: { changed: false } } });
    renderApp(<PayPin />, { auth: signedIn() });
    expect(await screen.findByRole('heading', { name: 'Create your UPI PIN' })).toBeInTheDocument();
    const type = (label, v) => fireEvent.change(screen.getByLabelText(label), { target: { value: v } });
    type('New 6-digit UPI PIN', '123456');
    type('Type the new UPI PIN again', '123456');
    fireEvent.click(screen.getByRole('button', { name: 'Create UPI PIN' }));
    expect(screen.getByRole('alert')).toHaveTextContent(/harder to guess/);
    type('New 6-digit UPI PIN', '482915');
    type('Type the new UPI PIN again', '482916');
    fireEvent.click(screen.getByRole('button', { name: 'Create UPI PIN' }));
    expect(screen.getByRole('alert')).toHaveTextContent(/not the same/);
    expect(api.put).not.toHaveBeenCalled();
    type('Type the new UPI PIN again', '482915');
    fireEvent.click(screen.getByRole('button', { name: 'Create UPI PIN' }));
    expect(await screen.findByText('Your UPI PIN is set.')).toBeInTheDocument();
    expect(api.put).toHaveBeenCalledWith(P.PIN, { newPin: '482915' });
  });

  it('change needs the current PIN; "Forgot UPI PIN" uses the account password', async () => {
    api.get.mockResolvedValue(ok(ACCOUNT()));
    api.put.mockRejectedValueOnce(fail(400, 'Incorrect UPI PIN. 2 tries left before PIN payments are locked.', { data: { code: 'PIN_INCORRECT' } }));
    api.post.mockResolvedValue({ data: { success: true, message: 'Your new UPI PIN is set.', data: { reset: true } } });
    renderApp(<PayPin />, { auth: signedIn() });
    const type = (label, v) => fireEvent.change(screen.getByLabelText(label), { target: { value: v } });
    await screen.findByLabelText('Current UPI PIN');
    type('Current UPI PIN', '000001');
    type('New 6-digit UPI PIN', '590317');
    type('Type the new UPI PIN again', '590317');
    // the mode button and the submit button share the name "Change UPI PIN": the submit one comes last
    expect(screen.getAllByRole('button', { name: 'Change UPI PIN' })[0]).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getAllByRole('button', { name: 'Change UPI PIN' }).at(-1));
    expect(await screen.findByRole('alert')).toHaveTextContent('Incorrect UPI PIN');
    expect(api.put).toHaveBeenCalledWith(P.PIN, { newPin: '590317', currentPin: '000001' });

    fireEvent.click(screen.getByRole('button', { name: 'Forgot UPI PIN' }));
    expect(screen.getByRole('button', { name: 'Forgot UPI PIN' })).toHaveAttribute('aria-pressed', 'true');
    type('Account password', 'Password@123');
    type('New 6-digit UPI PIN', '590317');
    type('Type the new UPI PIN again', '590317');
    fireEvent.click(screen.getByRole('button', { name: 'Set new UPI PIN' }));
    expect(await screen.findByText('Your new UPI PIN is set.')).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledWith(P.PIN_RESET, { password: 'Password@123', newPin: '590317' });
  });
});

// ── menus, notifications, details, admin ─────────────────────────────────────────────────────────────────
describe('menus, notifications, details and the admin dialog', () => {
  it('the sidebar has FinGuard Pay; the phone bottom menu has Home, Pay, History, Alerts, Profile', () => {
    expect(CUSTOMER_NAV.find((i) => i.to === '/customer/pay')).toMatchObject({ label: 'FinGuard Pay', icon: 'wallet' });
    renderApp(<BottomNav items={CUSTOMER_BOTTOM_NAV} />, { auth: signedIn(), route: '/customer/pay/history' });
    const nav = screen.getByRole('navigation', { name: 'Quick menu' });
    expect(within(nav).getAllByRole('link').map((l) => l.textContent)).toEqual(['Home', 'Pay', 'History', 'Alerts', 'Profile']);
    expect(within(nav).getByRole('link', { name: 'History' })).toHaveAttribute('aria-current', 'page');
    expect(within(nav).getByRole('link', { name: 'Home' })).not.toHaveAttribute('aria-current'); // `end`: only /customer/pay itself
  });

  it('a FinGuard Pay notification opens FinGuard Pay (or the payment that could not be sent)', async () => {
    expect(NOTIFICATION_COLORS.PAY_UPDATE.icon).toBe('text-primary-700');
    api.get.mockImplementation((url) => (url.includes('unread-count')
      ? Promise.resolve(ok({ unreadCount: 2 }))
      : Promise.resolve(page([
        { _id: 'n1', type: 'PAY_UPDATE', title: '₹500 received', message: 'Ann sent you ₹500.', relatedEntityId: 'u1', relatedEntityType: 'USER', isRead: false, createdAt: AT },
        { _id: 'n2', type: 'PAY_UPDATE', title: 'Payment not sent', message: 'Balance too low.', relatedEntityId: 't7', relatedEntityType: 'TRANSACTION', isRead: false, createdAt: AT },
      ]))));
    api.patch.mockResolvedValue(ok({}));
    renderApp(<Routes><Route path="*" element={<><NotificationPanel /><Where /></>} /></Routes>, { auth: signedIn(), route: '/customer' });
    fireEvent.click(await screen.findByRole('button', { name: /notifications/i }));
    fireEvent.click(await screen.findByRole('button', { name: /₹500 received/ }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/customer/pay'));
    fireEvent.click(await screen.findByRole('button', { name: /notifications/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Payment not sent/ }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/customer/transactions?open=t7'));
  });

  it('the customer\'s payment detail shows the UPI reference, note and what happened to the money', async () => {
    const t = { _id: 't1', publicId: 'TXN-7', amount: 850, merchantName: 'Daily Mart Supermarket', merchantCategory: 'GROCERY', paymentMethod: 'UPI',
      location: { city: 'Mumbai' }, deviceId: 'web-1', status: 'APPROVED', riskLevel: 'LOW', fraudScore: 5, recommendedAction: 'APPROVE', estimatedLoss: 0,
      timestamp: AT, reasons: [], scoreBreakdown: [], pay: { kind: 'MERCHANT', upiRef: '412345678901', note: 'groceries', settlement: 'DEBITED', accountLast4: '0042' } };
    api.get.mockImplementation(async (url) => (url === '/customer-api/transactions/t1' ? ok({ transaction: t, deviceReputation: null }) : page([t])));
    renderApp(<TransactionHistory />, { auth: signedIn(), route: '/customer/transactions?open=t1' });
    const dialog = await screen.findByRole('dialog', { name: 'Transaction details' });
    expect(await within(dialog).findByText('FinGuard Pay (to a merchant)')).toBeInTheDocument();
    expect(within(dialog).getByText('4123 4567 8901')).toBeInTheDocument();
    expect(within(dialog).getByText('Money sent')).toBeInTheDocument();
    expect(within(dialog).getByText('groceries')).toBeInTheDocument();
  });

  it('analysts see that a flagged payment came from FinGuard Pay and where its money is', async () => {
    const tx = { _id: 't1', publicId: 'TXN-1', userId: { name: 'Asha' }, merchantName: 'Ravi Kumar', amount: 1000, fraudScore: 50, riskLevel: 'HIGH', status: 'HELD', timestamp: AT };
    api.get.mockImplementation(async (url) => (url === '/analyst-api/flagged-transactions' ? page([tx], 1, 1, 20)
      : ok({ transaction: { ...tx, deviceId: 'd', location: {}, scoreBreakdown: [], pay: { kind: 'PERSON', settlement: 'RESERVED', note: 'loan' } }, deviceReputation: null, fraudAlert: { _id: 'fa1', status: 'OPEN' }, existingCase: null })));
    renderApp(<FlaggedTransactions />, { auth: signedIn({ role: 'ANALYST' }) });
    fireEvent.click(await screen.findByRole('button', { name: 'Investigate TXN-1' }));
    expect(await screen.findByTestId('pay-detail')).toHaveTextContent('To a person · Money set aside (not sent yet) · note "loan"');
  });

  it('admins open a customer\'s demo money: see it, add money and reset (customers only)', async () => {
    const users = [
      { _id: 'c1', name: 'Asha Customer', email: 'a@x.com', role: 'CUSTOMER', isActive: true, trustScore: 50, createdAt: AT },
      { _id: 'a1', name: 'Ravi Analyst', email: 'r@x.com', role: 'ANALYST', isActive: true, trustScore: 50, createdAt: AT },
    ];
    let balance = 49150;
    api.get.mockImplementation(async (url) => (url === '/admin-api/users/c1/demo-account'
      ? ok({ exists: true, upiId: 'asha.customer321@fgpay', accountLast4: '0042', balance, reserved: 1000, available: balance - 1000, pinSet: true, pinLocked: false, startingBalance: 50000 })
      : page(users, 2, 1, 50)));
    api.post.mockImplementation(async (url, body) => {
      const previousBalance = balance;
      balance = body.action === 'RESET' ? 50000 : balance + body.amount;
      return { data: { success: true, message: body.action === 'RESET' ? 'Demo balance reset.' : 'Demo money added.', data: { previousBalance, balance } } };
    });
    renderApp(<UserManagement />, { auth: signedIn({ role: 'ADMIN', id: 'admin1' }) });
    expect(await screen.findByRole('button', { name: 'Demo money of Asha Customer' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Demo money of Ravi Analyst' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Demo money of Asha Customer' }));
    const dialog = await screen.findByRole('dialog', { name: 'Demo money: Asha Customer' });
    expect(await within(dialog).findByText('₹49,150.00')).toBeInTheDocument();
    expect(within(dialog).getByText('asha.customer321@fgpay')).toBeInTheDocument();

    fireEvent.change(within(dialog).getByLabelText('Add demo money (₹)'), { target: { value: '200000' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }));
    expect(within(dialog).getByRole('alert')).toHaveTextContent('One top-up can be at most ₹1,00,000.');
    fireEvent.change(within(dialog).getByLabelText('Add demo money (₹)'), { target: { value: '1000' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }));
    expect(await within(dialog).findByText('Demo money added. New balance: ₹50,150.00.')).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledWith('/admin-api/users/c1/demo-balance', { action: 'TOP_UP', amount: 1000 });

    fireEvent.click(within(dialog).getByRole('button', { name: 'Reset to ₹50,000.00' }));
    expect(await within(dialog).findByText('Demo balance reset. New balance: ₹50,000.00.')).toBeInTheDocument();
    expect(api.post).toHaveBeenLastCalledWith('/admin-api/users/c1/demo-balance', { action: 'RESET' });
  });
});
