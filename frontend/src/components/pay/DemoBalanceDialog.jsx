/**
 * @file src/components/pay/DemoBalanceDialog.jsx
 * @description TEJAS Pay-1 (admin): a customer's FinGuard Pay demo account — balance, money set aside, UPI PIN state —
 *   with "Reset to ₹50,000" and "Add demo money" (up to ₹1,00,000 at a time). Simulated money only; every change is
 *   audited and the customer is notified (backend payService.changeDemoBalance).
 *   Routes: GET /admin-api/users/:id/demo-account, POST /admin-api/users/:id/demo-balance { action, amount? }.
 */
import { useState } from 'react';
import api from '../../api/axios.js';
import { getErrorMessage } from '../../api/errors.js';
import { API_PATHS } from '../../utils/constants.js';
import { BTN, INPUT, formatCurrency } from '../../utils/common.js';
import { useFetch } from '../../hooks/useFetch.js';
import { parseAmount } from '../../utils/pay.js';
import Modal from '../common/Modal.jsx';
import Alert from '../common/Alert.jsx';
import LoadError from '../common/LoadError.jsx';

/** @param {{ user: { _id: string, name: string } | null, onClose: () => void }} props */
export default function DemoBalanceDialog({ user, onClose }) {
  const id = user?._id ?? null;
  const base = `${API_PATHS.ADMIN.USERS}/${id}`;
  const view = useFetch(async (signal) => (id
    ? (await api.get(`${base}/${API_PATHS.ADMIN.DEMO_ACCOUNT_SUFFIX}`, { signal })).data.data
    : null), [id]);
  const [amountText, setAmountText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  const change = async (action) => {
    setError('');
    setDone('');
    const body = { action };
    if (action === 'TOP_UP') {
      const { amount, error: problem } = parseAmount(amountText);
      if (problem) { setError(problem.replace('UPI payment', 'top-up')); return; }
      body.amount = amount;
    }
    setBusy(true);
    try {
      const res = await api.post(`${base}/${API_PATHS.ADMIN.DEMO_BALANCE_SUFFIX}`, body);
      setDone(`${res.data.message} New balance: ${formatCurrency(res.data.data.balance)}.`);
      setAmountText('');
      view.reload();
    } catch (err) {
      setError(getErrorMessage(err, 'The demo balance could not be changed. Try again.'));
    } finally {
      setBusy(false);
    }
  };

  const close = () => { setError(''); setDone(''); setAmountText(''); onClose(); };
  const acc = view.data;

  return (
    <Modal open={user !== null} title={`Demo money: ${user?.name ?? ''}`} onClose={close} dismissible={!busy}>
      <div className="space-y-4" data-testid="demo-balance">
        <p className="text-sm text-gray-700">FinGuard Pay demo account. Simulated money only; the customer is told about every change.</p>
        <Alert tone="success">{done}</Alert>
        <Alert tone="error">{error}</Alert>
        {view.error && !acc ? (
          <LoadError message={`Demo account: ${view.error}`} onRetry={view.reload} />
        ) : !acc ? (
          <p className="text-sm text-gray-500">Loading…</p>
        ) : (
          <>
            {acc.exists ? (
              <dl className="divide-y divide-gray-100 rounded-xl border border-gray-200 text-sm">
                <div className="flex justify-between px-4 py-2"><dt className="text-gray-600">UPI ID</dt><dd className="font-mono text-gray-900">{acc.upiId}</dd></div>
                <div className="flex justify-between px-4 py-2"><dt className="text-gray-600">Balance</dt><dd className="font-semibold text-gray-900">{formatCurrency(acc.balance)}</dd></div>
                <div className="flex justify-between px-4 py-2"><dt className="text-gray-600">Set aside for payments being checked</dt><dd className="text-gray-900">{formatCurrency(acc.reserved)}</dd></div>
                <div className="flex justify-between px-4 py-2"><dt className="text-gray-600">UPI PIN</dt><dd className="text-gray-900">{!acc.pinSet ? 'Not created yet' : acc.pinLocked ? 'Locked (3 wrong PINs)' : 'Set'}</dd></div>
              </dl>
            ) : (
              <p className="text-sm text-gray-700">This customer has not opened FinGuard Pay yet. Their account starts with {formatCurrency(acc.startingBalance)}.</p>
            )}
            <div className="flex flex-wrap items-end gap-2">
              <div className="flex-1">
                <label htmlFor="demo-top-up" className={INPUT.label}>Add demo money (₹)</label>
                <input id="demo-top-up" inputMode="decimal" value={amountText} onChange={(e) => setAmountText(e.target.value)} className={INPUT.base} placeholder="1000" />
              </div>
              <button type="button" disabled={busy || !amountText.trim()} onClick={() => change('TOP_UP')} className={`${BTN.base} ${BTN.primary} ${BTN.md}`}>Add</button>
            </div>
            <button type="button" disabled={busy} onClick={() => change('RESET')} className={`${BTN.base} ${BTN.secondary} ${BTN.md} w-full`}>
              Reset to {formatCurrency(acc.startingBalance)}
            </button>
          </>
        )}
      </div>
    </Modal>
  );
}
