/**
 * @file src/components/common/StepUpNote.jsx
 * @description TEJAS D3: for analysts — how the customer's security check ended on a flagged payment. A MEDIUM
 *   payment reaches the analyst queue only when the code was entered wrongly 3 times: the payment was blocked and
 *   its score raised to the HIGH band (stepUp.escalated, scoreBefore). Renders nothing for payments without a check.
 */
import { formatDate } from '../../utils/common.js';

const TEXT = {
  FAILED: { title: 'Security check failed', tone: 'border-red-300 bg-red-50 text-red-900' },
  VERIFIED: { title: 'Security check passed', tone: 'border-emerald-300 bg-emerald-50 text-emerald-900' },
  EXPIRED: { title: 'Security check timed out', tone: 'border-gray-300 bg-gray-50 text-gray-900' },
  CANCELLED: { title: 'Payment cancelled by the customer at the security check', tone: 'border-gray-300 bg-gray-50 text-gray-900' },
};

/** @param {{ transaction: { stepUp?: object|null, fraudScore?: number } }} props */
export default function StepUpNote({ transaction }) {
  const s = transaction?.stepUp;
  const t = s?.outcome ? TEXT[s.outcome] : null;
  if (!t) return null;
  return (
    <div className={`rounded-lg border px-4 py-3 text-sm ${t.tone}`} data-testid="step-up-note">
      <p className="font-semibold">{t.title}</p>
      {s.outcome === 'FAILED' && (
        <p className="mt-1">
          The customer was asked for a one-time code because the payment was rated MEDIUM, and a wrong code was entered
          {' '}{s.attempts ?? 3} times. The payment was blocked
          {s.escalated && Number.isFinite(s.scoreBefore) && Number.isFinite(transaction.fraudScore)
            ? ` and its score raised from ${s.scoreBefore} to ${transaction.fraudScore} so it reaches this queue`
            : ''}. Someone without the customer&apos;s phone may have made it.
        </p>
      )}
      {s.resolvedAt && <p className="mt-1 text-xs opacity-80">Ended {formatDate(s.resolvedAt)}</p>}
    </div>
  );
}
