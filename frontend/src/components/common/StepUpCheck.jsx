/**
 * @file src/components/common/StepUpCheck.jsx
 * @description TEJAS D3: the security check of a MEDIUM payment, for the customer.
 *   A MEDIUM payment is not made until the customer enters the 6-digit code that was sent to them
 *   (backend services/stepUpService.js). This panel shows the code's "Simulated SMS" (FinGuardAI has no SMS
 *   service, so the message is shown here and in the notifications), a code box, the time left, the attempts
 *   left, "Send a new code" and "Cancel payment". When the check ends — right code, 3 wrong codes, time-out or
 *   cancel — it shows the outcome and calls onSettled({ status, stepUp, transaction }) once.
 *
 *   Routes: GET  /customer-api/transactions/:id/step-up          → { status, stepUp, simulatedSms, transaction }
 *           POST /customer-api/transactions/:id/step-up/verify   { code } (400 wrong code, data = attempts left)
 *           POST /customer-api/transactions/:id/step-up/resend   (429 when the new code was already sent)
 *           POST /customer-api/transactions/:id/step-up/cancel
 *   Error answers carry `data` with the current state (e.g. the last wrong code: data.status = 'BLOCKED').
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import api from '../../api/axios.js';
import { getErrorMessage } from '../../api/errors.js';
import { API_PATHS } from '../../utils/constants.js';
import { BTN } from '../../utils/common.js';
import { PENDING, OUTCOME_TEXT, formatTimeLeft } from '../../utils/stepUp.js';
import Alert from './Alert.jsx';

/**
 * @param {{ transactionId: string, initial?: { status?: string, stepUp?: object|null }, onSettled?: (data: object) => void }} props
 */
export default function StepUpCheck({ transactionId, initial, onSettled }) {
  const [state, setState] = useState({
    status: initial?.status ?? PENDING,
    stepUp: initial?.stepUp ?? null,
    simulatedSms: null,
  });
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [now, setNow] = useState(() => Date.now());
  const settledRef = useRef(false);
  const lastLoadRef = useRef(0); // when the state was last asked for (the time-out check asks at most every 5 s)
  const onSettledRef = useRef(onSettled);
  useEffect(() => { onSettledRef.current = onSettled; });
  const inputId = useId();
  const titleId = useId();
  const base = `${API_PATHS.CUSTOMER.TRANSACTION_BY_ID}/${transactionId}/${API_PATHS.CUSTOMER.STEP_UP_SUFFIX}`;

  /** Take a server answer (or the `data` of an error answer) and report the end of the check once. */
  const apply = useCallback((data) => {
    if (!data) return;
    setState((s) => ({
      status: data.status ?? s.status,
      stepUp: data.stepUp ?? s.stepUp,
      simulatedSms: data.simulatedSms !== undefined ? data.simulatedSms : s.simulatedSms,
    }));
    if (data.status && data.status !== PENDING && !settledRef.current) {
      settledRef.current = true;
      onSettledRef.current?.(data);
    }
  }, []);

  const refresh = useCallback(() => {
    lastLoadRef.current = Date.now();
    return api.get(base).then(
    (res) => apply(res.data?.data),
    (err) => {
      apply(err?.response?.data?.data);
      setError(getErrorMessage(err, 'The security check could not be loaded. Try again.'));
    },
    );
  }, [apply, base]);

  useEffect(() => { refresh(); }, [refresh]);

  const pending = state.status === PENDING;
  const expiresAt = state.stepUp?.expiresAt ? new Date(state.stepUp.expiresAt).getTime() : null;
  const msLeft = expiresAt === null ? null : expiresAt - now;

  // The clock: once a second while the check is open. At zero, ask the server (it ends the check as timed out); if
  // this device's clock runs ahead of the server's, ask again at most every 5 seconds until the server agrees.
  useEffect(() => {
    if (!pending) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [pending]);
  useEffect(() => {
    if (!pending || msLeft === null || msLeft > 0 || now - lastLoadRef.current < 5000) return;
    refresh();
  }, [pending, msLeft, now, refresh]);

  const run = async (action, request, fallback) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await request();
      apply(res.data?.data);
      if (action === 'resend') {
        setNotice('A new code has been sent. The old code no longer works.');
        await refresh(); // the new simulated SMS
      }
      if (action === 'verify') setCode('');
    } catch (err) {
      apply(err?.response?.data?.data);
      setError(getErrorMessage(err, fallback));
      if (action === 'verify') setCode('');
    } finally {
      setBusy(false);
    }
  };

  const verify = (e) => {
    e.preventDefault();
    const typed = code.trim();
    if (!/^\d{6}$/.test(typed)) {
      setError('Enter the 6-digit code.');
      return;
    }
    run('verify', () => api.post(`${base}/verify`, { code: typed }), 'The code could not be checked. Try again.');
  };

  if (!pending) {
    const outcome = OUTCOME_TEXT[state.stepUp?.outcome];
    if (!outcome) return null;
    return (
      <section aria-label="Security check" data-testid="step-up-check" data-outcome={state.stepUp.outcome}>
        <Alert tone={outcome.tone}>{outcome.text}</Alert>
      </section>
    );
  }

  const attemptsLeft = state.stepUp?.attemptsLeft;
  const resendsLeft = state.stepUp?.resendsLeft ?? 0;
  return (
    <section
      className="rounded-xl border border-sky-300 bg-sky-50 p-4"
      aria-labelledby={titleId}
      data-testid="step-up-check"
    >
      <h2 id={titleId} className="font-display text-xl font-bold text-gray-900">Security check needed</h2>
      <p className="mt-1 text-sm text-gray-700">
        This payment looks unusual, so it has <strong>not been made yet</strong>. Enter the 6-digit code we sent you to
        complete it. Never share this code with anyone, not even someone who says they are from the bank.
      </p>

      <div className="mt-3 rounded-lg border border-gray-200 bg-white p-3" data-testid="simulated-sms">
        <p className="text-xs font-semibold uppercase tracking-wide text-gray-500">Simulated SMS</p>
        <p className="mt-1 text-sm text-gray-900">{state.simulatedSms?.message ?? 'Your code is on its way…'}</p>
        <p className="mt-1 text-xs text-gray-500">
          FinGuardAI has no SMS service, so the code is shown here and in your notifications. A bank would send it to your phone.
        </p>
      </div>

      <form className="mt-4 flex flex-wrap items-end gap-3" onSubmit={verify} noValidate>
        <div>
          <label htmlFor={inputId} className="block text-sm font-medium text-gray-700">Security code</label>
          <input
            id={inputId}
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
            className="mt-1 block w-40 rounded-lg border border-gray-300 bg-white px-3 py-2 text-center font-mono text-lg tracking-[0.3em] text-gray-900 focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500"
            placeholder="••••••"
            aria-describedby={`${inputId}-help`}
          />
        </div>
        <button type="submit" disabled={busy} className={`${BTN.base} ${BTN.primary} ${BTN.md}`}>
          {busy ? 'Checking…' : 'Verify and pay'}
        </button>
      </form>
      <p id={`${inputId}-help`} className="mt-2 text-sm text-gray-700" data-testid="step-up-status">
        {msLeft !== null && <>Time left: <span className="font-medium tabular-nums">{formatTimeLeft(msLeft)}</span>. </>}
        {Number.isFinite(attemptsLeft) && <>{attemptsLeft} {attemptsLeft === 1 ? 'attempt' : 'attempts'} left.</>}
      </p>

      <div className="mt-3 space-y-2">
        <Alert tone="error">{error}</Alert>
        <Alert tone="info">{notice}</Alert>
      </div>

      <div className="mt-3 flex flex-wrap gap-3">
        <button
          type="button"
          disabled={busy || resendsLeft < 1}
          className={`${BTN.base} ${BTN.secondary} ${BTN.sm}`}
          onClick={() => run('resend', () => api.post(`${base}/resend`), 'A new code could not be sent. Try again.')}
        >
          {resendsLeft < 1 ? 'New code already sent' : 'Send a new code'}
        </button>
        <button
          type="button"
          disabled={busy}
          className={`${BTN.base} ${BTN.ghost} ${BTN.sm}`}
          onClick={() => run('cancel', () => api.post(`${base}/cancel`), 'The payment could not be cancelled. Try again.')}
        >
          Cancel payment
        </button>
      </div>
    </section>
  );
}

/**
 * The end of a check, for a payment opened later (history detail, the result after a reload). Renders nothing
 * when the payment had no check or the check is still open (StepUpCheck shows that).
 * @param {{ stepUp?: { outcome?: string }|null }} props
 */
export function StepUpOutcome({ stepUp }) {
  const outcome = OUTCOME_TEXT[stepUp?.outcome];
  if (!outcome) return null;
  return (
    <div data-testid="step-up-outcome" data-outcome={stepUp.outcome}>
      <Alert tone={outcome.tone}>{outcome.text}</Alert>
    </div>
  );
}
