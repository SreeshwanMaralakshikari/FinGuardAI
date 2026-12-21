/**
 * @file src/components/pay/PayResult.jsx
 * @description TEJAS Pay-1: the screen after a FinGuard Pay payment, like a UPI app's result screen, with what the
 *   fraud engines decided in plain words:
 *     PAID      green tick, amount, payee, 12-digit reference, bank account and the balance left;
 *     CHECK     "Extra check needed": the security code (TEJAS D3, StepUpCheck) — then the final screen;
 *     HELD      amber: the money is set aside, not sent, until the fraud team has looked;
 *     DECLINED  red: stopped for safety, no money taken;
 *     CANCELLED the check was cancelled or timed out, nothing paid;
 *     NOT_SENT  approved, but the money could not be sent (balance too low).
 *   The money facts come from the server (payment.pay); the page never guesses a balance.
 */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../../api/axios.js';
import { API_PATHS } from '../../utils/constants.js';
import { BTN, formatCurrency, formatDate } from '../../utils/common.js';
import { payOutcome, formatUpiRef, payeeName, playPaidFeedback } from '../../utils/pay.js';
import StepUpCheck, { StepUpOutcome } from '../common/StepUpCheck.jsx';
import Icon from '../common/Icon.jsx';

const LOOK = Object.freeze({
  PAID:      { icon: 'check', ring: 'bg-emerald-100 text-emerald-700', title: 'Paid' },
  CHECK:     { icon: 'shield', ring: 'bg-sky-100 text-sky-800', title: 'Extra check needed' },
  HELD:      { icon: 'clock', ring: 'bg-amber-100 text-amber-800', title: 'Held for your safety' },
  DECLINED:  { icon: 'cross', ring: 'bg-red-100 text-red-700', title: 'Payment stopped for your safety' },
  CANCELLED: { icon: 'cross', ring: 'bg-slate-100 text-slate-700', title: 'Payment not made' },
  NOT_SENT:  { icon: 'alert', ring: 'bg-amber-100 text-amber-800', title: 'Payment not sent' },
});

/**
 * @param {{ result: object, payee: object, onPayAgain: () => void }} props
 *   `result` is the payment as POST /customer-api/pay returned it (with `pay`); `payee` the chosen payee.
 */
export default function PayResult({ result: first, payee, onPayAgain }) {
  const [result, setResult] = useState(first);
  const outcome = payOutcome(result);
  const look = LOOK[outcome];
  const to = result.pay?.toName || payeeName(payee);

  /** The security check ended: show the payment as it is now (money settled on the server). */
  const settle = async (data) => {
    let latest = data.transaction ?? null;
    try {
      latest = (await api.get(`${API_PATHS.CUSTOMER.TRANSACTION_BY_ID}/${result.id}`)).data.data.transaction ?? latest;
    } catch { /* keep what the check returned */ }
    const next = { ...result, status: data.status, stepUp: data.stepUp ?? result.stepUp, ...(latest?.pay ? { pay: latest.pay } : {}) };
    setResult(next);
    if (payOutcome(next) === 'PAID') playPaidFeedback();
  };

  return (
    <section aria-labelledby="pay-result-title" className="space-y-4 text-center" data-testid="pay-result" data-outcome={outcome}>
      <span className={`mx-auto flex h-16 w-16 items-center justify-center rounded-full ${look.ring}`}>
        <Icon name={look.icon} className="h-8 w-8" />
      </span>
      <div>
        <h2 id="pay-result-title" className="font-display text-2xl font-bold text-gray-900">{look.title}</h2>
        <p className="mt-1 text-3xl font-bold text-gray-900">{formatCurrency(result.amount)}</p>
        <p className="mt-1 text-sm text-gray-700">
          to <span className="font-semibold">{to}</span>
          {result.payee?.vpa && <span className="block font-mono text-xs text-gray-600">{result.payee.vpa}</span>}
        </p>
      </div>

      {outcome === 'CHECK' && (
        <div className="text-left">
          <p className="mb-3 text-sm text-gray-700">
            This payment looks a little unusual, so we sent you a security code before it is made. Your money is set
            aside until you enter it.
          </p>
          <StepUpCheck transactionId={result.id} initial={{ status: result.status, stepUp: result.stepUp }} onSettled={settle} />
        </div>
      )}
      {outcome !== 'CHECK' && result.stepUp && <div className="text-left"><StepUpOutcome stepUp={result.stepUp} /></div>}

      {outcome === 'HELD' && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-left text-sm text-amber-800">
          Our fraud team will look at this payment first. The money is <strong>set aside, not sent</strong>. If it is
          fine, it will be sent; if not, it comes back to your available balance. If you did not make this payment,
          tell us on the payment (&ldquo;Was this you?&rdquo;).
        </p>
      )}
      {outcome === 'DECLINED' && (
        <p className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-left text-sm text-red-700">
          It looked too risky to make, so it was stopped. <strong>No money was taken.</strong>
          {result.reasons?.[0] && <span className="mt-1 block">Main reason: {result.reasons[0]}</span>}
        </p>
      )}
      {outcome === 'CANCELLED' && (
        <p className="text-sm text-gray-700">Nothing was paid and the money set aside is available again.</p>
      )}
      {outcome === 'NOT_SENT' && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-left text-sm text-amber-800">
          The payment was approved, but your balance was too low, so no money was sent. You can pay again.
        </p>
      )}

      <dl className="divide-y divide-gray-100 rounded-xl border border-gray-200 text-left text-sm" data-testid="pay-receipt">
        {result.pay?.upiRef && (
          <div className="flex justify-between gap-3 px-4 py-2"><dt className="text-gray-600">UPI reference</dt><dd className="font-mono text-gray-900">{formatUpiRef(result.pay.upiRef)}</dd></div>
        )}
        <div className="flex justify-between gap-3 px-4 py-2"><dt className="text-gray-600">From</dt><dd className="text-gray-900">FinGuard Demo Bank ••{result.pay?.accountLast4}</dd></div>
        {result.pay?.note && <div className="flex justify-between gap-3 px-4 py-2"><dt className="text-gray-600">Note</dt><dd className="text-gray-900">{result.pay.note}</dd></div>}
        {outcome === 'PAID' && result.pay?.balanceAfter !== undefined && (
          <div className="flex justify-between gap-3 px-4 py-2"><dt className="text-gray-600">Balance left</dt><dd className="font-semibold text-gray-900">{formatCurrency(result.pay.balanceAfter)}</dd></div>
        )}
        <div className="flex justify-between gap-3 px-4 py-2"><dt className="text-gray-600">Time</dt><dd className="text-gray-900">{formatDate(result.timestamp)}</dd></div>
        <div className="flex justify-between gap-3 px-4 py-2"><dt className="text-gray-600">Payment ID</dt><dd className="font-mono text-gray-900">{result.publicId}</dd></div>
      </dl>

      <div className="flex flex-wrap justify-center gap-2">
        <Link to="/customer/pay" className={`${BTN.base} ${BTN.primary} ${BTN.md}`}>Done</Link>
        <button type="button" onClick={onPayAgain} className={`${BTN.base} ${BTN.secondary} ${BTN.md}`}>Pay again</button>
        <Link to={`/customer/transactions?open=${result.id}`} className={`${BTN.base} ${BTN.ghost} ${BTN.md}`}>Payment details</Link>
      </div>
    </section>
  );
}
