/**
 * @file src/components/pay/RiskBanner.jsx
 * @description TEJAS Pay-2: the warning about a payee, shown before the amount (like the fraud-risk warnings UPI apps
 *   show for numbers on the telecom Financial Fraud Risk Indicator list):
 *     MEDIUM    amber "Be careful" with the reasons;
 *     HIGH      red "High risk" with the reasons and an "I understand" checkbox the customer must tick to go on;
 *     VERY_HIGH red "Payment not allowed" (the server refuses it too; nothing can be paid).
 *   Nothing for NONE.
 */
import { RISK_TIER_TEXT } from '../../utils/pay.js';

const TONE = Object.freeze({
  MEDIUM: 'border-amber-300 bg-amber-50 text-amber-900',
  HIGH: 'border-red-300 bg-red-50 text-red-900',
  VERY_HIGH: 'border-red-400 bg-red-100 text-red-900',
});

/**
 * @param {{ risk?: { tier: string, reasons: string[] } | null, acknowledged?: boolean,
 *   onAcknowledge?: (on: boolean) => void }} props
 */
export default function RiskBanner({ risk, acknowledged = false, onAcknowledge }) {
  const tier = risk?.tier;
  if (!TONE[tier]) return null;
  return (
    <div role={tier === 'MEDIUM' ? 'status' : 'alert'} className={`rounded-xl border p-3 text-sm ${TONE[tier]}`} data-testid="risk-banner" data-tier={tier}>
      <p className="font-semibold">{RISK_TIER_TEXT[tier]}</p>
      {risk.reasons?.length > 0 && (
        <ul className="mt-1 list-disc space-y-0.5 pl-5">
          {risk.reasons.map((r) => <li key={r}>{r}</li>)}
        </ul>
      )}
      {tier === 'VERY_HIGH' && (
        <p className="mt-2">For your safety, payments to this UPI ID or number are blocked. If someone is pressuring you to pay, stop and call 1930 (cyber crime helpline).</p>
      )}
      {tier === 'HIGH' && (
        <>
          <p className="mt-2">Scammers often ask for money for prizes, KYC updates or loans. Pay only if you know this person or shop.</p>
          <label className="mt-2 flex items-start gap-2 font-medium">
            <input
              type="checkbox"
              checked={acknowledged}
              onChange={(e) => onAcknowledge?.(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-red-400 text-red-700 focus:ring-red-500"
            />
            I understand the risk and still want to pay
          </label>
        </>
      )}
    </div>
  );
}
