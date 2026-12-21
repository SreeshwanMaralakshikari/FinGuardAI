/**
 * @file src/components/pay/BalanceDialog.jsx
 * @description TEJAS Pay-1: "Check balance" — like a UPI app, the balance is shown only after the UPI PIN
 *   (POST /customer-api/pay/balance). Shows the balance, money set aside for payments that are still being decided,
 *   and what can be spent now. A wrong PIN counts towards the lock (3 wrong PINs lock PIN payments for a while).
 */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../../api/axios.js';
import { getErrorMessage } from '../../api/errors.js';
import { API_PATHS } from '../../utils/constants.js';
import { BTN, formatCurrency } from '../../utils/common.js';
import { PIN_PATTERN, refusalCode } from '../../utils/pay.js';
import Modal from '../common/Modal.jsx';
import Alert from '../common/Alert.jsx';
import PinPad from './PinPad.jsx';

/** @param {{ open: boolean, onClose: () => void }} props */
export default function BalanceDialog({ open, onClose }) {
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState({ text: '', code: '' });
  const [balance, setBalance] = useState(null);

  const close = () => {
    setPin(''); setError({ text: '', code: '' }); setBalance(null);
    onClose();
  };

  const check = async (e) => {
    e.preventDefault();
    if (!PIN_PATTERN.test(pin)) { setError({ text: 'Enter all 6 digits of your UPI PIN.', code: '' }); return; }
    setBusy(true);
    setError({ text: '', code: '' });
    try {
      setBalance((await api.post(API_PATHS.PAY.BALANCE, { pin })).data.data);
    } catch (err) {
      setError({ text: getErrorMessage(err, 'The balance could not be checked. Try again.'), code: refusalCode(err) });
    } finally {
      setPin('');
      setBusy(false);
    }
  };

  return (
    <Modal open={open} title="Check balance" onClose={close} dismissible={!busy}>
      {balance ? (
        <div className="space-y-3" data-testid="balance-result">
          <p className="text-sm text-gray-700">FinGuard Demo Bank (simulated money)</p>
          <dl className="divide-y divide-gray-100 rounded-xl border border-gray-200 text-sm">
            <div className="flex justify-between px-4 py-3"><dt className="text-gray-600">Balance</dt><dd className="text-xl font-bold text-gray-900">{formatCurrency(balance.balance)}</dd></div>
            <div className="flex justify-between px-4 py-3"><dt className="text-gray-600">Set aside for payments being checked</dt><dd className="text-gray-900">{formatCurrency(balance.reserved)}</dd></div>
            <div className="flex justify-between px-4 py-3"><dt className="text-gray-600">You can spend now</dt><dd className="font-semibold text-gray-900">{formatCurrency(balance.available)}</dd></div>
          </dl>
          <button type="button" onClick={close} className={`${BTN.base} ${BTN.primary} ${BTN.md} w-full`}>Done</button>
        </div>
      ) : (
        <form onSubmit={check} className="space-y-4" noValidate>
          <Alert tone="error">
            {error.text}
            {error.code === 'PIN_LOCKED' && <> <Link to="/customer/pay/pin" className="font-semibold underline">Reset your UPI PIN</Link></>}
            {error.code === 'PIN_NOT_SET' && <> <Link to="/customer/pay/pin" className="font-semibold underline">Create your UPI PIN</Link></>}
          </Alert>
          <PinPad value={pin} onChange={setPin} disabled={busy} autoFocus />
          <button type="submit" disabled={busy || pin.length !== 6} className={`${BTN.base} ${BTN.primary} ${BTN.md} w-full`}>
            {busy ? 'Checking…' : 'Show balance'}
          </button>
        </form>
      )}
    </Modal>
  );
}
