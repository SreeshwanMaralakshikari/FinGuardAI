/**
 * @file src/components/common/PaymentControls.jsx
 * @description TEJAS D4: the customer's "kill switch" — freeze or unfreeze each payment method instantly
 *   (GET / PATCH /customer-api/payment-controls). Freezing is one click, because it is the emergency action
 *   ("my card was stolen"); unfreezing asks once ("Allow UPI payments again?"). A frozen method's payments are refused
 *   before they are scored, and freezing also cancels that method's payments still waiting for a security code. The
 *   bank side is in backend services/paymentControlService.js; every change is audited and notified.
 */
import { useId, useState } from 'react';
import api from '../../api/axios.js';
import { getErrorMessage } from '../../api/errors.js';
import { API_PATHS } from '../../utils/constants.js';
import { BTN, CARD, formatDate } from '../../utils/common.js';
import { useFetch } from '../../hooks/useFetch.js';
import Alert from './Alert.jsx';
import LoadError from './LoadError.jsx';

export default function PaymentControls() {
  const titleId = useId();
  const loaded = useFetch(async (signal) => (await api.get(API_PATHS.CUSTOMER.PAYMENT_CONTROLS, { signal })).data.data, []);
  const [changed, setChanged] = useState(null);    // the controls after this page's last change
  const [busy, setBusy] = useState('');            // the method being changed
  const [confirming, setConfirming] = useState(''); // the method waiting for "yes, unfreeze"
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const controls = changed ?? loaded.data;

  const change = async (method, frozen) => {
    setBusy(method);
    setError('');
    setStatus('');
    try {
      const res = await api.patch(`${API_PATHS.CUSTOMER.PAYMENT_CONTROLS}/${method}`, { frozen });
      const { controls: next, cancelledPayments } = res.data.data;
      setChanged(next);
      setStatus(`${res.data.message}${cancelledPayments ? ` ${cancelledPayments} payment${cancelledPayments === 1 ? '' : 's'} waiting for a security code ${cancelledPayments === 1 ? 'was' : 'were'} cancelled.` : ''}`);
    } catch (err) {
      setError(getErrorMessage(err, 'The change could not be saved. Try again.'));
    } finally {
      setBusy('');
      setConfirming('');
    }
  };

  return (
    <section className={`${CARD.base} p-5`} aria-labelledby={titleId} data-testid="payment-controls">
      <h2 id={titleId} className="text-base font-semibold text-gray-900">Payment controls</h2>
      <p className="mt-1 text-sm text-gray-600">
        Lost your card or phone, or think someone else is paying with your account? Freeze that payment method at once.
        Nothing can be paid with it until you unfreeze it.
      </p>
      {loaded.error && !controls ? (
        <div className="mt-3"><LoadError message={`Payment controls: ${loaded.error}`} onRetry={loaded.reload} /></div>
      ) : !controls ? (
        <p className="mt-3 text-sm text-gray-500">Loading…</p>
      ) : (
        <ul className="mt-3 divide-y divide-gray-100">
          {controls.map((c) => (
            <li key={c.method} className="flex flex-wrap items-center justify-between gap-3 py-3" data-testid={`control-${c.method}`}>
              <div>
                <p className="text-sm font-medium text-gray-900">{c.name}</p>
                <p className={`text-xs ${c.frozen ? 'font-medium text-red-700' : 'text-gray-600'}`}>
                  {c.frozen ? `Frozen${c.frozenAt ? ` since ${formatDate(c.frozenAt)}` : ''}` : 'Allowed'}
                </p>
              </div>
              {!c.frozen ? (
                <button type="button" disabled={Boolean(busy)} className={`${BTN.base} ${BTN.danger} ${BTN.sm}`} onClick={() => change(c.method, true)}>
                  {busy === c.method ? 'Freezing…' : `Freeze ${c.name}`}
                </button>
              ) : confirming === c.method ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm text-gray-700">Allow {c.name} payments again?</span>
                  <button type="button" disabled={Boolean(busy)} className={`${BTN.base} ${BTN.primary} ${BTN.sm}`} onClick={() => change(c.method, false)}>
                    {busy === c.method ? 'Unfreezing…' : 'Yes, unfreeze'}
                  </button>
                  <button type="button" disabled={Boolean(busy)} className={`${BTN.base} ${BTN.ghost} ${BTN.sm}`} onClick={() => setConfirming('')}>Keep frozen</button>
                </div>
              ) : (
                <button type="button" disabled={Boolean(busy)} className={`${BTN.base} ${BTN.secondary} ${BTN.sm}`} onClick={() => setConfirming(c.method)}>
                  Unfreeze {c.name}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="mt-2 space-y-2">
        <Alert tone="error">{error}</Alert>
        <Alert tone="success">{status}</Alert>
      </div>
    </section>
  );
}
