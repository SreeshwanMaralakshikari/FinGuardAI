/**
 * @file src/pages/customer/pay/PayPin.jsx
 * @description TEJAS Pay-1: the customer's UPI PIN — chosen by the customer here (never sent by SMS or email).
 *   - No PIN yet: create one (6 digits, typed twice).
 *   - PIN set: change it (current PIN, then the new one twice), or "Forgot UPI PIN": the account password stands in
 *     for the debit-card + OTP check of a real bank, and also lifts a PIN lock.
 *   Easy PINs (111111, 123456, …) are refused here and by the server. The server stores only a hash.
 *   Routes: GET /customer-api/pay/account, PUT /customer-api/pay/pin, POST /customer-api/pay/pin/reset.
 */
import { useId, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../../../api/axios.js';
import { getErrorMessage } from '../../../api/errors.js';
import { API_PATHS } from '../../../utils/constants.js';
import { BTN, INPUT, formatDate } from '../../../utils/common.js';
import { useFetch } from '../../../hooks/useFetch.js';
import { PIN_PATTERN, newPinProblem } from '../../../utils/pay.js';
import PageHeader from '../../../components/common/PageHeader.jsx';
import LoadError from '../../../components/common/LoadError.jsx';
import Alert from '../../../components/common/Alert.jsx';
import PayFrame from '../../../components/pay/PayFrame.jsx';

/** A 6-digit PIN box (masked; the phone shows its number keyboard). */
function PinField({ label, value, onChange, autoComplete = 'off' }) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className={INPUT.label}>{label}</label>
      <input
        id={id}
        type="password"
        inputMode="numeric"
        autoComplete={autoComplete}
        maxLength={6}
        value={value}
        onChange={(e) => onChange(e.target.value.replace(/\D/g, '').slice(0, 6))}
        className={`${INPUT.base} font-mono tracking-[0.4em]`}
      />
    </div>
  );
}

export default function PayPin() {
  const account = useFetch(async (signal) => (await api.get(API_PATHS.PAY.ACCOUNT, { signal })).data.data.account, []);
  const [mode, setMode] = useState('change'); // 'change' | 'forgot' (when a PIN exists)
  const [current, setCurrent] = useState('');
  const [password, setPassword] = useState('');
  const [pin, setPin] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  const acc = account.data;
  const creating = acc && !acc.pinSet;

  const clear = () => { setCurrent(''); setPassword(''); setPin(''); setAgain(''); };

  const submit = async (e) => {
    e.preventDefault();
    setError('');
    setDone('');
    const problem = newPinProblem(pin, again);
    if (problem) { setError(problem); return; }
    if (!creating && mode === 'change' && !PIN_PATTERN.test(current)) { setError('Enter your current 6-digit UPI PIN.'); return; }
    if (!creating && mode === 'forgot' && !password) { setError('Enter your account password.'); return; }
    setBusy(true);
    try {
      const res = creating
        ? await api.put(API_PATHS.PAY.PIN, { newPin: pin })
        : mode === 'change'
          ? await api.put(API_PATHS.PAY.PIN, { newPin: pin, currentPin: current })
          : await api.post(API_PATHS.PAY.PIN_RESET, { password, newPin: pin });
      setDone(res.data.message ?? 'Your UPI PIN is set.');
      clear();
      account.reload();
    } catch (err) {
      setError(getErrorMessage(err, 'The UPI PIN could not be saved. Try again.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <PageHeader title="UPI PIN" subtitle="You choose your UPI PIN here. It is never sent to you by SMS or email." />
      <PayFrame screen="UPI PIN" back="/customer/pay" backLabel="Back to FinGuard Pay">
        {account.error && !acc ? (
          <LoadError message={`Your account: ${account.error}`} onRetry={account.reload} />
        ) : !acc ? (
          <p className="text-sm text-gray-500">Loading…</p>
        ) : (
          <form onSubmit={submit} className="space-y-4" noValidate>
            {done && (
              <Alert tone="success">
                {done} <Link to="/customer/pay" className="font-semibold underline">Back to FinGuard Pay</Link>
              </Alert>
            )}
            {acc.pinLockedUntil && (
              <Alert tone="warning">
                PIN payments are locked after 3 wrong PINs until {formatDate(acc.pinLockedUntil)}. Use &ldquo;Forgot UPI
                PIN&rdquo; to unlock now with your account password. (A real bank may lock for longer.)
              </Alert>
            )}

            {creating ? (
              <h2 className="text-base font-semibold text-gray-900">Create your UPI PIN</h2>
            ) : (
              <div role="group" aria-label="What do you want to do?" className="grid grid-cols-2 gap-2">
                {[['change', 'Change UPI PIN'], ['forgot', 'Forgot UPI PIN']].map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={mode === value}
                    onClick={() => { setMode(value); setError(''); setDone(''); clear(); }}
                    className={`${BTN.base} ${mode === value ? BTN.primary : BTN.secondary} ${BTN.sm}`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}

            {!creating && mode === 'change' && <PinField label="Current UPI PIN" value={current} onChange={setCurrent} />}
            {!creating && mode === 'forgot' && (
              <div>
                <label htmlFor="pin-password" className={INPUT.label}>Account password</label>
                <input id="pin-password" type="password" autoComplete="current-password" value={password} maxLength={200} onChange={(e) => setPassword(e.target.value)} className={INPUT.base} />
                <p className="mt-1 text-xs text-gray-600">A real bank asks for your debit card and an OTP; this demo uses your login password.</p>
              </div>
            )}
            <PinField label="New 6-digit UPI PIN" value={pin} onChange={setPin} />
            <PinField label="Type the new UPI PIN again" value={again} onChange={setAgain} />
            <p className="text-xs text-gray-600">Avoid easy PINs like 111111 or 123456, and never share your PIN with anyone.</p>
            <Alert tone="error">{error}</Alert>
            <button type="submit" disabled={busy} className={`${BTN.base} ${BTN.primary} ${BTN.md} w-full`}>
              {busy ? 'Saving…' : creating ? 'Create UPI PIN' : mode === 'change' ? 'Change UPI PIN' : 'Set new UPI PIN'}
            </button>
          </form>
        )}
      </PayFrame>
    </div>
  );
}
