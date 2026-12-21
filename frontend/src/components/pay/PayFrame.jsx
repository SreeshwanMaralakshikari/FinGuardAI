/**
 * @file src/components/pay/PayFrame.jsx
 * @description TEJAS Pay-1: the "phone" of FinGuard Pay. On a phone it fills the screen like an app; on a laptop or a
 *   projector it is a phone-sized frame, so the app look is clear in a demo. Our own name and colours only (no real
 *   payment app's look), and it always says that it is a simulation.
 */
import { Link } from 'react-router-dom';
import Icon from '../common/Icon.jsx';

/**
 * @param {{ screen: string, back?: string, backLabel?: string, children: import('react').ReactNode }} props
 *   `screen` names the current screen in the app bar; `back` is the link of the back arrow.
 */
export default function PayFrame({ screen, back, backLabel = 'Back', children }) {
  return (
    <div className="mx-auto w-full max-w-md" data-testid="pay-frame">
      <div className="overflow-hidden rounded-3xl border border-gray-200 bg-white shadow-sm lg:border-8 lg:border-chrome lg:shadow-xl">
        <div className="flex items-center gap-3 bg-primary-700 px-4 py-3 text-on-accent">
          {back ? (
            <Link to={back} className="rounded-full p-1 hover:bg-primary-800 focus:outline-none focus:ring-2 focus:ring-white" aria-label={backLabel}>
              <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M15 18l-6-6 6-6" />
              </svg>
            </Link>
          ) : (
            <Icon name="wallet" className="h-5 w-5" />
          )}
          <p className="min-w-0 flex-1 truncate font-display text-lg font-semibold">{screen}</p>
          <span className="rounded-full border border-current px-2 py-0.5 text-xs font-medium">Demo</span>
        </div>
        <div className="space-y-5 p-4 sm:p-5">{children}</div>
      </div>
      <p className="mt-2 text-center text-xs text-gray-500">FinGuard Pay is a simulation: no real money, bank or UPI is used.</p>
    </div>
  );
}

/** A round initials badge for a person or merchant. */
export function PayeeAvatar({ name, merchant = false }) {
  const initials = String(name ?? '?').trim().split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase() ?? '').join('') || '?';
  return (
    <span
      className={`inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-sm font-semibold ${merchant ? 'bg-sky-100 text-sky-800' : 'bg-primary-100 text-primary-800'}`}
      aria-hidden="true"
    >
      {initials}
    </span>
  );
}
