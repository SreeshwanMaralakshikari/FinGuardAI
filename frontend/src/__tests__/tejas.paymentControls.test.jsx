// TEJAS D4 (frontend): the customer's payment controls ("kill switch") — the dashboard card (freeze at once, unfreeze
// after one confirmation, messages, errors), the Submit warning, the analyst row, the notification link and the Model
// Insights card.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, fireEvent, within, waitFor } from '@testing-library/react';
import { renderApp, ok, page, fail, signedIn } from '../tests/utils.jsx';
import { API_PATHS } from '../utils/constants.js';
import { NOTIFICATION_COLORS } from '../utils/common.js';
import PaymentControls from '../components/common/PaymentControls.jsx';
import CustomerDashboard from '../pages/customer/CustomerDashboard.jsx';
import SubmitTransaction from '../pages/customer/SubmitTransaction.jsx';
import FlaggedTransactions from '../pages/analyst/FlaggedTransactions.jsx';
import NotificationPanel from '../components/shared/NotificationPanel.jsx';
import ModelInsights from '../pages/admin/ModelInsights.jsx';

vi.mock('../api/axios.js', () => ({ default: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock('react-hot-toast', () => ({ default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
import api from '../api/axios.js';

beforeEach(() => { vi.clearAllMocks(); localStorage.clear(); });

const URL = '/customer-api/payment-controls';
const AT = '2026-12-14T08:00:00.000Z';
const controls = (frozen = []) => [
  ['UPI', 'UPI'], ['CARD', 'Card'], ['NET_BANKING', 'Net banking'], ['WALLET', 'Wallet'],
].map(([method, name]) => ({ method, name, frozen: frozen.includes(method), frozenAt: frozen.includes(method) ? AT : null }));
const row = (method) => screen.getByTestId(`control-${method}`);

describe('the payment controls card', () => {
  it('lists every method as allowed, with a Freeze button each', async () => {
    api.get.mockResolvedValue(ok(controls()));
    renderApp(<PaymentControls />, { auth: signedIn() });
    expect(await screen.findByRole('heading', { name: 'Payment controls' })).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledWith(URL, expect.anything());
    expect(API_PATHS.CUSTOMER.PAYMENT_CONTROLS).toBe(URL);
    for (const [method, name] of [['UPI', 'UPI'], ['CARD', 'Card'], ['NET_BANKING', 'Net banking'], ['WALLET', 'Wallet']]) {
      expect(within(row(method)).getByText('Allowed')).toBeInTheDocument();
      expect(within(row(method)).getByRole('button', { name: `Freeze ${name}` })).toBeInTheDocument();
    }
  });

  it('freezing is one click; the result and cancelled payments are told', async () => {
    api.get.mockResolvedValue(ok(controls()));
    api.patch.mockResolvedValue({ data: { success: true, message: 'UPI payments are frozen.', data: { controls: controls(['UPI']), changed: true, cancelledPayments: 1 } } });
    renderApp(<PaymentControls />, { auth: signedIn() });
    fireEvent.click(await screen.findByRole('button', { name: 'Freeze UPI' }));
    expect(await screen.findByText('UPI payments are frozen. 1 payment waiting for a security code was cancelled.')).toBeInTheDocument();
    expect(api.patch).toHaveBeenCalledWith(`${URL}/UPI`, { frozen: true });
    expect(within(row('UPI')).getByText(/^Frozen since /)).toBeInTheDocument();
    expect(within(row('UPI')).getByRole('button', { name: 'Unfreeze UPI' })).toBeInTheDocument();
  });

  it('unfreezing asks once: "Keep frozen" sends nothing, "Yes, unfreeze" does', async () => {
    api.get.mockResolvedValue(ok(controls(['CARD'])));
    api.patch.mockResolvedValue({ data: { success: true, message: 'Card payments are allowed again.', data: { controls: controls(), changed: true, cancelledPayments: 0 } } });
    renderApp(<PaymentControls />, { auth: signedIn() });
    fireEvent.click(await screen.findByRole('button', { name: 'Unfreeze Card' }));
    expect(screen.getByText('Allow Card payments again?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep frozen' }));
    expect(api.patch).not.toHaveBeenCalled();
    expect(within(row('CARD')).getByRole('button', { name: 'Unfreeze Card' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Unfreeze Card' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes, unfreeze' }));
    expect(await screen.findByText('Card payments are allowed again.')).toBeInTheDocument();
    expect(api.patch).toHaveBeenCalledWith(`${URL}/CARD`, { frozen: false });
    expect(within(row('CARD')).getByText('Allowed')).toBeInTheDocument();
  });

  it('a failed change shows the error and keeps the old state', async () => {
    api.get.mockResolvedValue(ok(controls()));
    api.patch.mockRejectedValue(fail(429, 'Too many payment-control changes. Please wait a minute.'));
    renderApp(<PaymentControls />, { auth: signedIn() });
    fireEvent.click(await screen.findByRole('button', { name: 'Freeze Wallet' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many payment-control changes.');
    expect(within(row('WALLET')).getByText('Allowed')).toBeInTheDocument();
  });

  it('a failed load shows Retry, which loads again', async () => {
    api.get.mockRejectedValueOnce(fail(500, 'Server error.')).mockResolvedValue(ok(controls()));
    renderApp(<PaymentControls />, { auth: signedIn() });
    expect(await screen.findByText(/Payment controls: Server error\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByTestId('control-UPI')).toBeInTheDocument();
  });

  it('is on the customer dashboard', async () => {
    api.get.mockImplementation((url) => Promise.resolve(url === URL ? ok(controls()) : url === API_PATHS.CUSTOMER.TRUST_SCORE ? ok({ trustScore: 70 }) : page([])));
    renderApp(<CustomerDashboard />, { auth: signedIn() });
    expect(await screen.findByRole('heading', { name: 'Payment controls' })).toBeInTheDocument();
  });
});

describe('Submit: a frozen method', () => {
  it('is named above the button, which is disabled; another method enables it again', async () => {
    api.get.mockResolvedValue(ok(controls(['UPI'])));
    api.post.mockResolvedValue({ data: { success: true } }); // the ML warm-up
    renderApp(<SubmitTransaction />, { auth: signedIn() });
    const warning = await screen.findByText(/UPI payments are frozen on your account/);
    expect(within(warning).getByRole('link', { name: 'unfreeze UPI in Payment controls' })).toHaveAttribute('href', '/customer');
    expect(screen.getByRole('button', { name: /submit for fraud check/i })).toBeDisabled();

    fireEvent.change(screen.getByLabelText(/payment method/i), { target: { value: 'CARD' } });
    await waitFor(() => expect(screen.queryByText(/payments are frozen on your account/)).toBeNull());
    expect(screen.getByRole('button', { name: /submit for fraud check/i })).toBeEnabled();
  });

  it('an unreadable controls answer never blocks paying (the server still refuses a frozen method)', async () => {
    api.get.mockRejectedValue(fail(500, 'Server error.'));
    api.post.mockResolvedValue({ data: { success: true } });
    renderApp(<SubmitTransaction />, { auth: signedIn() });
    await waitFor(() => expect(api.get).toHaveBeenCalledWith(URL, expect.anything()));
    expect(screen.getByRole('button', { name: /submit for fraud check/i })).toBeEnabled();
  });
});

describe('analysts, notifications and admins', () => {
  const ME = { id: 'me', name: 'Ravi Analyst', email: 'ravi@example.com', role: 'ANALYST' };

  it('the flagged-payment detail names the methods the customer froze', async () => {
    const tx = { _id: 't1', publicId: 'TXN-1', userId: { name: 'Asha', paymentFreezes: [{ method: 'NET_BANKING', frozenAt: AT }] }, merchantName: 'S', amount: 5, fraudScore: 55, riskLevel: 'HIGH', status: 'HELD', timestamp: AT };
    api.get.mockImplementation(async (url) => (url === '/analyst-api/flagged-transactions' ? page([tx], 1, 1, 20)
      : ok({ transaction: { ...tx, deviceId: 'd', location: {}, scoreBreakdown: [] }, deviceReputation: null, fraudAlert: { _id: 'fa1', status: 'OPEN' }, existingCase: null })));
    renderApp(<FlaggedTransactions />, { auth: signedIn(ME) });
    fireEvent.click(await screen.findByRole('button', { name: 'Investigate TXN-1' }));
    expect(await screen.findByTestId('customer-freezes')).toHaveTextContent(/^NET BANKING \(since /);
  });

  it('a freeze notification opens the dashboard and has its own colour', async () => {
    expect(NOTIFICATION_COLORS.PAYMENT_CONTROL.icon).toBe('text-red-700');
    api.get.mockImplementation((url) => (url.includes('unread-count')
      ? Promise.resolve(ok({ unreadCount: 1 }))
      : Promise.resolve(page([{ _id: 'n1', type: 'PAYMENT_CONTROL', title: 'UPI payments frozen', message: 'UPI payments are now frozen on your account.', relatedEntityId: 'u1', relatedEntityType: 'USER', isRead: false, createdAt: AT }]))));
    api.patch.mockResolvedValue(ok({}));
    renderApp(<NotificationPanel />, { auth: signedIn() });
    fireEvent.click(await screen.findByRole('button', { name: /notifications/i }));
    fireEvent.click(await screen.findByRole('button', { name: /UPI payments frozen/ }));
    await waitFor(() => expect(api.patch).toHaveBeenCalled());
  });

  it('Model Insights shows the customers\' freezes', async () => {
    const zero = () => ({ LOW: 0, MEDIUM: 0, HIGH: 0, CRITICAL: 0 });
    const matrix = () => ({ LOW: zero(), MEDIUM: zero(), HIGH: zero(), CRITICAL: zero() });
    api.get.mockResolvedValue(ok({
      windowDays: 30, since: AT, bands: { mediumMin: 25, highMin: 50, criticalMin: 75 }, engines: { ML: 0, RULES: 0, LEGACY: 0 }, fallbacks: {}, floorRaised: 0,
      agreement: { matrix: matrix(), total: 0, agree: 0, mlHigher: 0, rulesHigher: 0 }, disagreements: [], influence: { payments: 0, features: [] },
      outcomes: { ML: { confirmed: 0, dismissed: 0 }, RULES: { confirmed: 0, dismissed: 0 }, LEGACY: { confirmed: 0, dismissed: 0 } },
      customerAnswers: { DISPUTED: { confirmed: 0, dismissed: 0 }, CONFIRMED: { confirmed: 0, dismissed: 0 }, NONE: { confirmed: 0, dismissed: 0 } },
      paymentControls: { customersWithFreeze: 2, frozenNow: { UPI: 2, CARD: 0, NET_BANKING: 1, WALLET: 0 }, inWindow: { frozen: 4, unfrozen: 1, refused: 3 } },
    }));
    renderApp(<ModelInsights />);
    const section = (await screen.findByRole('heading', { name: 'Payment controls (customer freezes)' })).closest('section');
    expect(within(section).getByText('Payments refused by a freeze').nextSibling).toHaveTextContent('3');
    expect(within(section).getByText('Customers with a frozen method').nextSibling).toHaveTextContent('2');
    expect(within(section).getByTestId('frozen-now')).toHaveTextContent('Frozen right now: UPI 2, Net banking 1.');
  });
});
