/**
 * @file src/components/pay/ActivityRow.jsx
 * @description TEJAS Pay-1: one FinGuard Pay activity row (GET /customer-api/pay/activity), like a UPI app's history:
 *   "Paid to …" (−₹) with what happened to the payment, or "Received from …" (+₹). A sent payment links to its full
 *   detail (the Transactions page opens it); money received shows only what the payer's app would share.
 */
import { Link } from 'react-router-dom';
import { formatCurrency, formatDate } from '../../utils/common.js';
import { payOutcome } from '../../utils/pay.js';
import { PayeeAvatar } from './PayFrame.jsx';

/** Short words for a sent payment's state, with a colour. */
const SENT_STATE = Object.freeze({
  PAID:      { text: 'Paid', className: 'text-emerald-700' },
  CHECK:     { text: 'Waiting for security code', className: 'text-sky-800' },
  HELD:      { text: 'Held for review · money set aside', className: 'text-amber-800' },
  DECLINED:  { text: 'Stopped · no money taken', className: 'text-red-700' },
  CANCELLED: { text: 'Not completed', className: 'text-slate-700' },
  NOT_SENT:  { text: 'Not sent', className: 'text-amber-800' },
});

/** @param {{ item: object }} props */
export default function ActivityRow({ item }) {
  if (item.direction === 'RECEIVED') {
    return (
      <li className="flex items-center gap-3 py-3" data-testid="activity-received">
        <PayeeAvatar name={item.fromName ?? item.fromUpiId} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-gray-900">Received from {item.fromName ?? item.fromUpiId}</p>
          <p className="truncate text-xs text-gray-600">{formatDate(item.timestamp)}{item.note ? ` · “${item.note}”` : ''}</p>
        </div>
        <p className="text-sm font-semibold text-emerald-700">+{formatCurrency(item.amount)}</p>
      </li>
    );
  }
  const outcome = payOutcome({ status: item.status, pay: { settlement: item.settlement, failure: item.failure } });
  const state = SENT_STATE[outcome];
  const waiting = outcome === 'CHECK' || outcome === 'HELD';
  const name = item.toName ?? item.toUpiId ?? 'Unknown payee';
  return (
    <li className="flex items-center gap-3 py-3" data-testid="activity-sent">
      <PayeeAvatar name={name} merchant={item.kind === 'MERCHANT'} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-gray-900">
          <Link to={`/customer/transactions?open=${item.id}`} className="hover:underline focus:underline focus:outline-none">{outcome === 'PAID' ? 'Paid to' : 'To'} {name}</Link>
        </p>
        <p className="truncate text-xs text-gray-600">
          {formatDate(item.timestamp)} · <span className={state.className}>{state.text}</span>
        </p>
      </div>
      <p className={`text-sm font-semibold ${outcome === 'PAID' ? 'text-gray-900' : waiting ? 'text-gray-700' : 'text-gray-500 line-through'}`}>
        {outcome === 'PAID' ? '−' : ''}{formatCurrency(item.amount)}
      </p>
    </li>
  );
}
