// TEJAS D3 (frontend): the security check of a MEDIUM payment — the shared helpers, the StepUpCheck panel (code,
// wrong codes, new code, cancel, time-out), the submit result, the history "Verify" button and ?open= link, the
// alerts page, the notification link, the analyst note, Model Insights and the demo-generator summary.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, fireEvent, waitFor, within, render } from '@testing-library/react';
import { renderApp, ok, page, fail, signedIn } from '../tests/utils.jsx';
import { PENDING, OUTCOME_TEXT, formatTimeLeft } from '../utils/stepUp.js';
import { TX_STATUS_COLORS, TX_STATUS_LABELS, NOTIFICATION_COLORS } from '../utils/common.js';
import { API_PATHS } from '../utils/constants.js';
import { TxStatusBadge } from '../components/common/Badges.jsx';
import StepUpCheck, { StepUpOutcome } from '../components/common/StepUpCheck.jsx';
import StepUpNote from '../components/common/StepUpNote.jsx';
import ScoringPipeline from '../components/common/ScoringPipeline.jsx';
import FraudExplanation from '../components/common/FraudExplanation.jsx';
import SubmitTransaction from '../pages/customer/SubmitTransaction.jsx';
import TransactionHistory from '../pages/customer/TransactionHistory.jsx';
import FraudAlerts from '../pages/customer/FraudAlerts.jsx';
import NotificationPanel from '../components/shared/NotificationPanel.jsx';
import ModelInsights from '../pages/admin/ModelInsights.jsx';
import SimulationPanel from '../pages/admin/SimulationPanel.jsx';

vi.mock('../api/axios.js', () => ({ default: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock('react-hot-toast', () => ({ default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
import api from '../api/axios.js';

beforeEach(() => { vi.clearAllMocks(); localStorage.clear(); });

const ID = 't1';
const URL = `/customer-api/transactions/${ID}/step-up`;
const inMinutes = (m) => new Date(Date.now() + m * 60_000).toISOString();
const stepUp = (o = {}) => ({ method: 'IN_APP_CODE', issuedAt: inMinutes(0), expiresAt: inMinutes(5), attemptsLeft: 3, resendsLeft: 1, ...o });
const SMS = { message: 'Simulated SMS: 048213 is your FinGuardAI security code for ₹500.00 to Casino Royal.', sentAt: inMinutes(0) };
const waiting = (o = {}) => ok({ status: PENDING, stepUp: stepUp(o), simulatedSms: SMS, transaction: { _id: ID, status: PENDING } });
const typeCode = (code) => fireEvent.change(screen.getByLabelText('Security code'), { target: { value: code } });
const clickVerify = () => fireEvent.click(screen.getByRole('button', { name: 'Verify and pay' }));

describe('helpers and badges', () => {
  it('formatTimeLeft: m:ss, never negative', () => {
    expect(formatTimeLeft(245_000)).toBe('4:05');
    expect(formatTimeLeft(300_000)).toBe('5:00');
    expect(formatTimeLeft(1)).toBe('0:01');
    expect(formatTimeLeft(-5000)).toBe('0:00');
  });

  it('every outcome has a message; the new statuses have readable badges with their own colours', () => {
    expect(Object.keys(OUTCOME_TEXT)).toEqual(['VERIFIED', 'FAILED', 'EXPIRED', 'CANCELLED']);
    expect(API_PATHS.CUSTOMER.STEP_UP_SUFFIX).toBe('step-up');
    expect(TX_STATUS_LABELS).toEqual({ PENDING_STEP_UP: 'Waiting for code', CANCELLED: 'Not completed' });
    expect(TX_STATUS_COLORS.PENDING_STEP_UP.bg).toBe('bg-sky-100');
    expect(NOTIFICATION_COLORS.STEP_UP_CODE.icon).toBe('text-sky-700');
    render(<><TxStatusBadge status="PENDING_STEP_UP" /><TxStatusBadge status="CANCELLED" /><TxStatusBadge status="HELD" /></>);
    expect(screen.getByText('Waiting for code')).toHaveClass('bg-sky-100');
    expect(screen.getByText('Not completed')).toHaveClass('bg-slate-100');
    expect(screen.getByText('HELD')).toBeInTheDocument();
  });

  it('StepUpOutcome shows only an ended check', () => {
    const { container, rerender } = render(<StepUpOutcome stepUp={null} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<StepUpOutcome stepUp={stepUp()} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<StepUpOutcome stepUp={stepUp({ outcome: 'EXPIRED' })} />);
    expect(screen.getByTestId('step-up-outcome')).toHaveTextContent(/timed out. No money was sent/);
  });

  it('the scoring pipeline names the check and, once it ended, how', () => {
    const result = { fraudScore: 35, riskLevel: 'MEDIUM', recommendedAction: 'OTP', scoring: { engine: 'RULES', ruleScore: 35 } };
    const { rerender } = render(<ScoringPipeline result={result} />);
    expect(screen.getByTestId('scoring-pipeline')).toHaveTextContent('Security code required. Decided by: Rule engine.');
    rerender(<ScoringPipeline result={{ ...result, riskLevel: 'HIGH', fraudScore: 50, stepUp: stepUp({ outcome: 'FAILED' }) }} />);
    expect(screen.getByTestId('scoring-pipeline')).toHaveTextContent('HIGH · 50');
    expect(screen.getByTestId('scoring-pipeline')).toHaveTextContent('Wrong security code 3 times, blocked and sent to an analyst.');
  });
});

describe('the policy-floor note names the security code', () => {
  it('a policy signal means MEDIUM, which needs the code', () => {
    render(<FraudExplanation scoring={{ engine: 'ML', ruleScore: 35, mlScore: 1, ruleFloor: true, modelVersion: 'fg-xgb-v1', shapBaseValue: -4, shapValues: [] }} breakdown={[]} fraudScore={35} />);
    expect(screen.getByTestId('ml-rule-floor')).toHaveTextContent('at least MEDIUM, which needs the customer\'s security code');
  });
});

describe('StepUpCheck', () => {
  const renderCheck = (props = {}) => {
    const onSettled = vi.fn();
    render(<StepUpCheck transactionId={ID} initial={{ status: PENDING, stepUp: stepUp() }} onSettled={onSettled} {...props} />);
    return onSettled;
  };

  it('loads the check: the simulated SMS, time left and attempts left', async () => {
    api.get.mockResolvedValue(waiting());
    renderCheck();
    expect(await screen.findByText(/048213 is your FinGuardAI security code/)).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledWith(URL);
    expect(screen.getByRole('heading', { name: 'Security check needed' })).toBeInTheDocument();
    expect(screen.getByTestId('step-up-status')).toHaveTextContent(/Time left: [45]:\d\d\. 3 attempts left\./);
    expect(screen.getByLabelText('Security code')).toHaveAttribute('autocomplete', 'one-time-code');
  });

  it('a code that is not 6 digits is refused here; letters are dropped as you type', async () => {
    api.get.mockResolvedValue(waiting());
    renderCheck();
    await screen.findByTestId('simulated-sms');
    typeCode('12a4');
    expect(screen.getByLabelText('Security code')).toHaveValue('124');
    clickVerify();
    expect(screen.getByRole('alert')).toHaveTextContent('Enter the 6-digit code.');
    expect(api.post).not.toHaveBeenCalled();
  });

  it('the right code: approved, the outcome is shown and reported once', async () => {
    api.get.mockResolvedValue(waiting());
    api.post.mockResolvedValue(ok({ status: 'APPROVED', stepUp: stepUp({ outcome: 'VERIFIED' }), transaction: { _id: ID, status: 'APPROVED' } }));
    const onSettled = renderCheck();
    await screen.findByTestId('simulated-sms');
    typeCode('048213');
    clickVerify();
    expect(await screen.findByText('Verified. Your payment has been made.')).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledWith(`${URL}/verify`, { code: '048213' });
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(onSettled.mock.calls[0][0]).toMatchObject({ status: 'APPROVED' });
    expect(screen.queryByLabelText('Security code')).toBeNull();
  });

  it('a wrong code: the server\'s message and the attempts left; the third blocks the payment', async () => {
    api.get.mockResolvedValue(waiting());
    api.post.mockRejectedValueOnce(fail(400, 'That code is not correct. 2 attempts left.', { data: { status: PENDING, stepUp: stepUp({ attemptsLeft: 2 }) } }));
    const onSettled = renderCheck();
    await screen.findByTestId('simulated-sms');
    typeCode('111111');
    clickVerify();
    expect(await screen.findByRole('alert')).toHaveTextContent('That code is not correct. 2 attempts left.');
    expect(screen.getByTestId('step-up-status')).toHaveTextContent('2 attempts left.');
    expect(screen.getByLabelText('Security code')).toHaveValue('');
    expect(onSettled).not.toHaveBeenCalled();

    api.post.mockRejectedValueOnce(fail(400, 'After 3 wrong codes the payment has been blocked.', {
      data: { status: 'BLOCKED', stepUp: stepUp({ attemptsLeft: 0, outcome: 'FAILED', escalated: true, scoreBefore: 35 }) },
    }));
    typeCode('222222');
    clickVerify();
    expect(await screen.findByText(/Payment blocked: the code was entered wrongly 3 times/)).toBeInTheDocument();
    expect(onSettled).toHaveBeenCalledWith(expect.objectContaining({ status: 'BLOCKED' }));
  });

  it('a new code: sent once, the new SMS is loaded, then the button says it was sent', async () => {
    api.get.mockResolvedValueOnce(waiting()).mockResolvedValue(ok({ ...waiting({ resendsLeft: 0 }).data.data, simulatedSms: { ...SMS, message: 'Simulated SMS: 777888 is your FinGuardAI security code.' } }));
    api.post.mockResolvedValue(ok({ status: PENDING, stepUp: stepUp({ resendsLeft: 0 }) }));
    renderCheck();
    await screen.findByText(/048213/);
    fireEvent.click(screen.getByRole('button', { name: 'Send a new code' }));
    expect(await screen.findByText(/777888/)).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledWith(`${URL}/resend`);
    expect(screen.getByRole('status')).toHaveTextContent('A new code has been sent. The old code no longer works.');
    expect(screen.getByRole('button', { name: 'New code already sent' })).toBeDisabled();
  });

  it('cancel: the payment is not made', async () => {
    api.get.mockResolvedValue(waiting());
    api.post.mockResolvedValue(ok({ status: 'CANCELLED', stepUp: stepUp({ outcome: 'CANCELLED' }) }));
    const onSettled = renderCheck();
    await screen.findByTestId('simulated-sms');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel payment' }));
    expect(await screen.findByText('Payment cancelled. No money was sent.')).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledWith(`${URL}/cancel`);
    expect(onSettled).toHaveBeenCalledWith(expect.objectContaining({ status: 'CANCELLED' }));
  });

  it('opened after the time ran out: the server ends it and the outcome is shown', async () => {
    api.get.mockResolvedValue(ok({ status: 'CANCELLED', stepUp: stepUp({ expiresAt: inMinutes(-1), outcome: 'EXPIRED' }), simulatedSms: null }));
    const onSettled = renderCheck({ initial: { status: PENDING, stepUp: stepUp({ expiresAt: inMinutes(-1) }) } });
    expect(await screen.findByText(/the security check timed out/)).toBeInTheDocument();
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it('a load error is shown and the panel stays usable', async () => {
    api.get.mockRejectedValue(fail(500, 'Server error.'));
    renderCheck();
    expect(await screen.findByRole('alert')).toHaveTextContent('Server error.');
    expect(screen.getByText('Your code is on its way…')).toBeInTheDocument();
  });
});

describe('Submit: a MEDIUM payment asks for the code first', () => {
  const RESULT = {
    id: ID, publicId: 'TXN-2026-00007', amount: 500, merchantName: 'Casino Royal', paymentMethod: 'UPI',
    fraudScore: 35, riskLevel: 'MEDIUM', reasons: ['High-risk merchant category detected: CASINO'], recommendedAction: 'OTP',
    estimatedLoss: 150, status: PENDING, fraudAlert: { id: 'a1' }, timestamp: '2026-12-07T05:00:00Z', stepUp: stepUp(),
    scoring: { engine: 'RULES', ruleScore: 35 },
  };
  const submitCasino = async () => {
    renderApp(<SubmitTransaction />, { auth: signedIn() });
    fireEvent.change(screen.getByLabelText(/amount/i), { target: { value: '500' } });
    fireEvent.change(screen.getByLabelText(/merchant name/i), { target: { value: 'Casino Royal' } });
    fireEvent.change(screen.getByLabelText('City'), { target: { value: 'Mumbai' } });
    fireEvent.click(screen.getByRole('button', { name: /submit for fraud check/i }));
  };

  it('the result opens with the check; the right code turns it into an approved payment', async () => {
    api.post.mockResolvedValueOnce(ok(RESULT));
    api.get.mockResolvedValue(waiting());
    await submitCasino();
    expect(await screen.findByRole('heading', { name: 'Security check needed' })).toBeInTheDocument();
    expect(screen.getByText('A security check is needed before this payment is made.')).toBeInTheDocument();
    expect(screen.getByText('Waiting for code')).toBeInTheDocument();

    api.post.mockResolvedValueOnce(ok({ status: 'APPROVED', stepUp: stepUp({ outcome: 'VERIFIED' }), transaction: { ...RESULT, _id: ID, status: 'APPROVED', stepUp: stepUp({ outcome: 'VERIFIED' }) } }));
    typeCode('048213');
    clickVerify();
    expect(await screen.findByText('Approved after your security code.')).toBeInTheDocument();
    expect(screen.getByTestId('step-up-outcome')).toHaveTextContent('Verified. Your payment has been made.');
    expect(screen.getByText('APPROVED')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Security check needed' })).toBeNull();
  });

  it('three wrong codes: blocked, raised to HIGH, and "Was this you?" appears', async () => {
    api.post.mockResolvedValueOnce(ok(RESULT));
    api.get.mockResolvedValue(waiting({ attemptsLeft: 1 }));
    await submitCasino();
    await screen.findByTestId('simulated-sms');
    const failed = stepUp({ attemptsLeft: 0, outcome: 'FAILED', escalated: true, scoreBefore: 35 });
    api.post.mockRejectedValueOnce(fail(400, 'After 3 wrong codes the payment has been blocked.', {
      data: { status: 'BLOCKED', stepUp: failed, transaction: { ...RESULT, status: 'BLOCKED', riskLevel: 'HIGH', fraudScore: 50, stepUp: failed } },
    }));
    typeCode('000000');
    clickVerify();
    expect(await screen.findByText('Blocked: the security code was entered wrongly 3 times.')).toBeInTheDocument();
    expect(screen.getByText('BLOCKED')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Was this you?' })).toBeInTheDocument();
  });
});

describe('Transaction history', () => {
  const ROW = { _id: ID, publicId: 'TXN-2026-00007', merchantName: 'Casino Royal', amount: 500, paymentMethod: 'UPI', fraudScore: 35, riskLevel: 'MEDIUM', status: PENDING, timestamp: '2026-12-07T05:00:00Z', stepUp: { expiresAt: inMinutes(4) } };
  const DETAIL = ok({ transaction: { ...ROW, reasons: [], scoreBreakdown: [], stepUp: stepUp() }, deviceReputation: null });

  it('a waiting payment has "Verify"; it opens the detail with the check, and the list reloads when the check ends', async () => {
    api.get.mockImplementation((url) => {
      if (url === URL) return Promise.resolve(waiting());
      if (url === `/customer-api/transactions/${ID}`) return Promise.resolve(DETAIL);
      return Promise.resolve(page([ROW]));
    });
    renderApp(<TransactionHistory />, { auth: signedIn() });
    expect(await screen.findByText('Waiting for code')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Verify TXN-2026-00007 with your security code' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByRole('heading', { name: 'Security check needed' })).toBeInTheDocument();

    api.post.mockResolvedValue(ok({ status: 'APPROVED', stepUp: stepUp({ outcome: 'VERIFIED' }) }));
    const listCalls = api.get.mock.calls.filter(([u]) => u === '/customer-api/transactions').length;
    fireEvent.change(within(dialog).getByLabelText('Security code'), { target: { value: '048213' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Verify and pay' }));
    await waitFor(() => expect(api.get.mock.calls.filter(([u]) => u === '/customer-api/transactions').length).toBeGreaterThan(listCalls));
  });

  it('?open=<id> opens that payment (from the notification or the alerts page)', async () => {
    api.get.mockImplementation((url) => {
      if (url === URL) return Promise.resolve(waiting());
      if (url === `/customer-api/transactions/${ID}`) return Promise.resolve(DETAIL);
      return Promise.resolve(page([ROW]));
    });
    renderApp(<TransactionHistory />, { auth: signedIn(), route: `/customer/transactions?open=${ID}` });
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    await waitFor(() => expect(api.get).toHaveBeenCalledWith(`/customer-api/transactions/${ID}`));
    expect(await screen.findByTestId('simulated-sms')).toBeInTheDocument();
  });

  it('a settled payment shows its outcome and no "Verify"', async () => {
    const ended = { ...ROW, status: 'CANCELLED', stepUp: { outcome: 'CANCELLED' } };
    api.get.mockImplementation((url) => (url === `/customer-api/transactions/${ID}`
      ? Promise.resolve(ok({ transaction: { ...ended, reasons: [], scoreBreakdown: [], stepUp: stepUp({ outcome: 'CANCELLED' }) }, deviceReputation: null }))
      : Promise.resolve(page([ended]))));
    renderApp(<TransactionHistory />, { auth: signedIn() });
    expect(await screen.findByText('Not completed')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Verify / })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Details for TXN-2026-00007' }));
    expect(await screen.findByTestId('step-up-outcome')).toHaveTextContent('Payment cancelled. No money was sent.');
  });
});

describe('alerts, notifications and analysts', () => {
  it('a MEDIUM alert whose payment waits offers "Enter security code", not "Acknowledge"', async () => {
    const ALERT = {
      _id: 'a1', alertType: 'HIGH_RISK_MERCHANT', riskLevel: 'MEDIUM', status: 'OPEN', fraudScore: 35, createdAt: '2026-12-07T05:00:00Z',
      reasons: [], transactionId: { _id: ID, publicId: 'TXN-2026-00007', amount: 500, merchantName: 'Casino Royal', status: PENDING },
    };
    api.get.mockResolvedValue(page([ALERT]));
    renderApp(<FraudAlerts />, { auth: signedIn() });
    const link = await screen.findByRole('link', { name: 'Enter security code for Casino Royal' });
    expect(link).toHaveAttribute('href', `/customer/transactions?open=${ID}`);
    expect(screen.queryByRole('button', { name: /^Acknowledge alert for/ })).toBeNull();
  });

  it('the security-code notification opens the payment', async () => {
    api.get.mockImplementation((url) => (url.includes('unread-count')
      ? Promise.resolve(ok({ unreadCount: 1 }))
      : Promise.resolve(page([{ _id: 'n1', type: 'STEP_UP_CODE', title: 'Your security code', message: SMS.message, relatedEntityId: ID, relatedEntityType: 'TRANSACTION', isRead: false, createdAt: inMinutes(0) }]))));
    api.patch.mockResolvedValue(ok({}));
    renderApp(<NotificationPanel />, { auth: signedIn() });
    fireEvent.click(await screen.findByRole('button', { name: /notifications/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Your security code/ }));
    await waitFor(() => expect(api.patch).toHaveBeenCalled());
  });

  it('analysts see why a MEDIUM payment reached them', () => {
    const { rerender, container } = render(<StepUpNote transaction={{ fraudScore: 50, stepUp: { outcome: 'FAILED', attempts: 3, escalated: true, scoreBefore: 35, resolvedAt: '2026-12-07T05:03:00Z' } }} />);
    const note = screen.getByTestId('step-up-note');
    expect(note).toHaveTextContent('Security check failed');
    expect(note).toHaveTextContent('a wrong code was entered 3 times');
    expect(note).toHaveTextContent('raised from 35 to 50');
    rerender(<StepUpNote transaction={{ stepUp: { outcome: 'VERIFIED' } }} />);
    expect(screen.getByTestId('step-up-note')).toHaveTextContent('Security check passed');
    rerender(<StepUpNote transaction={{ fraudScore: 80 }} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('admin', () => {
  const zero = () => ({ LOW: 0, MEDIUM: 0, HIGH: 0, CRITICAL: 0 });
  const matrix = () => ({ LOW: zero(), MEDIUM: zero(), HIGH: zero(), CRITICAL: zero() });
  const INSIGHTS = {
    windowDays: 30, since: '2026-11-07T00:00:00.000Z', bands: { mediumMin: 25, highMin: 50, criticalMin: 75 },
    engines: { ML: 0, RULES: 4, LEGACY: 0 }, fallbacks: {}, floorRaised: 0,
    agreement: { matrix: matrix(), total: 0, agree: 0, mlHigher: 0, rulesHigher: 0 }, disagreements: [],
    influence: { payments: 0, features: [] },
    outcomes: { ML: { confirmed: 0, dismissed: 0 }, RULES: { confirmed: 0, dismissed: 0 }, LEGACY: { confirmed: 0, dismissed: 0 } },
    customerAnswers: { DISPUTED: { confirmed: 0, dismissed: 0 }, CONFIRMED: { confirmed: 0, dismissed: 0 }, NONE: { confirmed: 0, dismissed: 0 } },
    stepUp: {
      real: { checks: 10, waiting: 1, verified: 6, failed: 2, expired: 1, cancelled: 0, failedConfirmedFraud: 1, failedFalseAlarm: 1 },
      demo: { checks: 7, waiting: 0, verified: 4, failed: 2, expired: 1, cancelled: 0, failedConfirmedFraud: 0, failedFalseAlarm: 0 },
    },
  };

  it('Model Insights: how the security checks ended, demo apart', async () => {
    api.get.mockResolvedValue(ok(INSIGHTS));
    renderApp(<ModelInsights />);
    const section = (await screen.findByRole('heading', { name: 'Security checks (MEDIUM payments)' })).closest('section');
    expect(within(section).getByText('Passed (paid)').nextSibling).toHaveTextContent('6 · 60 %');
    expect(within(section).getByText('Failed: 3 wrong codes').nextSibling).toHaveTextContent('2');
    expect(within(section).getByText('Timed out / cancelled').nextSibling).toHaveTextContent('1 / 0');
    expect(within(section).getByTestId('step-up-demo')).toHaveTextContent('Failed checks closed by analysts: 1 fraud, 1 false alarm. Demo generator checks, not counted above: 7');
  });

  it('Model Insights without real checks says so', async () => {
    api.get.mockResolvedValue(ok({ ...INSIGHTS, stepUp: { real: { ...INSIGHTS.stepUp.real, checks: 0 }, demo: INSIGHTS.stepUp.demo } }));
    renderApp(<ModelInsights />);
    expect(await screen.findByText('No real payment needed a security check in this period.')).toBeInTheDocument();
  });

  it('the demo generator summary counts cancelled payments and the checks', async () => {
    api.post.mockResolvedValue(ok({
      generated: 30, byRiskLevel: { LOW: 20, MEDIUM: 5, HIGH: 3, CRITICAL: 2 },
      byStatus: { APPROVED: 23, HELD: 3, BLOCKED: 3, PENDING_STEP_UP: 0, CANCELLED: 1 }, byStepUp: { VERIFIED: 3, FAILED: 1, EXPIRED: 1 },
      simulatedTransactionsTotal: 30,
    }));
    api.get.mockResolvedValue(ok({}));
    renderApp(<SimulationPanel />, { auth: signedIn({ role: 'ADMIN' }), preloadedState: { simulation: { isRunning: false, events: [], stats: {} } } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate demo transactions' }));
    expect(await screen.findByText(/By status: APPROVED 23, HELD 3, BLOCKED 3, CANCELLED 1\./)).toBeInTheDocument();
    expect(screen.getByText(/3 passed, 1 failed \(blocked, sent to analysts\), 1 not answered \(cancelled\)/)).toBeInTheDocument();
  });
});
