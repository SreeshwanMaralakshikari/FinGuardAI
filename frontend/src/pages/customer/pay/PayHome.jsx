/**
 * @file src/pages/customer/pay/PayHome.jsx
 * @description TEJAS Pay-1: the home screen of FinGuard Pay (simulated UPI app). What a customer knows from a UPI
 *   app: their bank account, own UPI ID (with copy) and UPI number (TEJAS Pay-2: a demo mobile number others can pay), "Check balance" (after the UPI PIN), quick actions, "Pay
 *   again" with recent payees, today's limits and the latest activity. First visit: the demo account is created
 *   (₹50,000) and the customer is asked to create a UPI PIN. Also: where this browser "pays from" (the fraud rules
 *   need a city) and the payment sound switch.
 *   Data: GET /customer-api/pay/account, /recent, /activity?limit=5 (backend routes/PayAPI.js).
 */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../../../api/axios.js';
import { API_PATHS } from '../../../utils/constants.js';
import { BTN, INPUT, formatCurrency, formatDate } from '../../../utils/common.js';
import { useFetch } from '../../../hooks/useFetch.js';
import { getPayCity, setPayCity, PAY_CITIES, isPaySoundOn, setPaySoundOn, formatMobile } from '../../../utils/pay.js';
import PageHeader from '../../../components/common/PageHeader.jsx';
import LoadError from '../../../components/common/LoadError.jsx';
import Alert from '../../../components/common/Alert.jsx';
import Icon from '../../../components/common/Icon.jsx';
import PayFrame, { PayeeAvatar } from '../../../components/pay/PayFrame.jsx';
import BalanceDialog from '../../../components/pay/BalanceDialog.jsx';
import ActivityRow from '../../../components/pay/ActivityRow.jsx';

const ACTIONS = [
  { to: '/customer/pay/send', label: 'Pay UPI ID', icon: 'send' },
  { to: '/customer/pay/send?by=mobile', label: 'Pay phone number', icon: 'phone' },
  { to: '/customer/pay/send?view=contacts', label: 'Pay contacts', icon: 'users' },
  { to: '/customer/pay/history', label: 'History', icon: 'clock' },
  { to: '/customer/pay/pin', label: 'UPI PIN', icon: 'shield' },
];

export default function PayHome() {
  const account = useFetch(async (signal) => (await api.get(API_PATHS.PAY.ACCOUNT, { signal })).data.data, []);
  const recent = useFetch(async (signal) => (await api.get(API_PATHS.PAY.RECENT, { signal })).data.data, []);
  const activity = useFetch(async (signal) => (await api.get(API_PATHS.PAY.ACTIVITY, { params: { limit: 5 }, signal })).data.data, []);
  const [balanceOpen, setBalanceOpen] = useState(false);
  const [copied, setCopied] = useState('');
  const [city, setCity] = useState(getPayCity);
  const [cityDraft, setCityDraft] = useState(null); // null = not editing
  const [sound, setSound] = useState(isPaySoundOn);

  const acc = account.data?.account;
  const limits = account.data?.limits;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(acc.upiId);
      setCopied('UPI ID copied.');
    } catch {
      setCopied('Copy did not work here. Select the UPI ID and copy it yourself.');
    }
  };
  const saveCity = (e) => {
    e.preventDefault();
    setCity(setPayCity(cityDraft));
    setCityDraft(null);
  };
  const toggleSound = () => { setPaySoundOn(!sound); setSound(!sound); };

  return (
    <div>
      <PageHeader title="FinGuard Pay" subtitle="Pay people and shops by UPI ID. Every payment is checked by FinGuardAI first." />
      <PayFrame screen="FinGuard Pay">
        {account.error && !acc ? (
          <LoadError message={`Your account: ${account.error}`} onRetry={account.reload} />
        ) : !acc ? (
          <p className="text-sm text-gray-500">Opening your account…</p>
        ) : (
          <>
            <section aria-label="Your bank account" className="rounded-2xl bg-primary-50 p-4" data-testid="pay-account">
              <p className="text-xs font-medium uppercase tracking-wide text-primary-800">{acc.bankName} ••{acc.accountLast4}</p>
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <p className="font-mono text-sm text-gray-900" data-testid="own-upi-id">{acc.upiId}</p>
                <button type="button" onClick={copy} className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-primary-800 hover:bg-primary-100 focus:outline-none focus:ring-2 focus:ring-primary-500">
                  <Icon name="copy" className="h-4 w-4" /> Copy UPI ID
                </button>
              </div>
              {acc.mobile && (
                <p className="mt-1 text-xs text-gray-700">
                  UPI number <span className="font-mono text-gray-900" data-testid="own-mobile">{formatMobile(acc.mobile)}</span>
                  <span className="text-gray-600"> (demo number: others can pay you with it)</span>
                </p>
              )}
              {copied && <p className="mt-1 text-xs text-gray-700" role="status">{copied}</p>}
              {acc.pinSet && (
                <button type="button" onClick={() => setBalanceOpen(true)} className={`${BTN.base} ${BTN.primary} ${BTN.sm} mt-3`}>Check balance</button>
              )}
            </section>

            {!acc.pinSet && (
              <Alert tone="info">
                Create your 6-digit UPI PIN to start paying. You choose it yourself here; it is never sent by SMS or
                email. <Link to="/customer/pay/pin" className="font-semibold underline">Create UPI PIN</Link>
              </Alert>
            )}
            {acc.pinLockedUntil && (
              <Alert tone="warning">
                UPI PIN payments are locked after 3 wrong PINs, until {formatDate(acc.pinLockedUntil)}.{' '}
                <Link to="/customer/pay/pin" className="font-semibold underline">Reset your UPI PIN</Link>
              </Alert>
            )}

            <nav aria-label="FinGuard Pay actions">
              <ul className="grid grid-cols-3 gap-2 sm:grid-cols-5">
                {ACTIONS.map((a) => (
                  <li key={a.label}>
                    <Link to={a.to} className="flex flex-col items-center gap-1 rounded-xl p-2 text-center text-xs font-medium text-gray-800 hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-primary-500">
                      <span className="flex h-11 w-11 items-center justify-center rounded-full bg-primary-600 text-on-accent"><Icon name={a.icon} className="h-5 w-5" /></span>
                      {a.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </nav>
          </>
        )}

        <section aria-labelledby="pay-again-title">
          <h2 id="pay-again-title" className="text-sm font-semibold text-gray-900">Pay again</h2>
          {recent.error ? (
            <div className="mt-2"><LoadError message={`Recent payees: ${recent.error}`} onRetry={recent.reload} /></div>
          ) : !recent.data ? (
            <p className="mt-2 text-sm text-gray-500">Loading…</p>
          ) : recent.data.length === 0 ? (
            <p className="mt-2 text-sm text-gray-600">People and shops you pay will appear here.</p>
          ) : (
            <ul className="mt-2 flex gap-3 overflow-x-auto pb-1" data-testid="pay-again">
              {recent.data.map((p) => (
                <li key={p.upiId}>
                  <Link to={`/customer/pay/send?to=${encodeURIComponent(p.upiId)}`} className="flex w-20 flex-col items-center gap-1 rounded-lg p-1 text-center text-xs text-gray-800 focus:outline-none focus:ring-2 focus:ring-primary-500">
                    <PayeeAvatar name={p.name ?? p.upiId} merchant={p.kind === 'MERCHANT'} />
                    <span className="w-full truncate">{p.name ?? p.upiId}</span>
                    <span className="sr-only">Pay {p.name ?? p.upiId} again</span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section aria-labelledby="pay-today-title" className="rounded-xl border border-gray-200 p-3 text-sm">
          <h2 id="pay-today-title" className="font-semibold text-gray-900">Today</h2>
          {limits ? (
            <p className="mt-1 text-gray-700" data-testid="pay-limits">
              {formatCurrency(limits.usedToday)} of {formatCurrency(limits.dailyAmountLimit)} used · {limits.paymentsToday} of {limits.dailyCountLimit} payments
            </p>
          ) : <p className="mt-1 text-gray-500">—</p>}
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
            {cityDraft === null ? (
              <p className="text-gray-700">
                Paying from <span className="font-semibold" data-testid="pay-city">{city}</span>
                <button type="button" onClick={() => setCityDraft(city)} className="ml-2 text-xs font-medium text-primary-700 underline">Change city</button>
              </p>
            ) : (
              <form onSubmit={saveCity} className="flex flex-wrap items-end gap-2">
                <div>
                  <label htmlFor="pay-city-input" className={INPUT.label}>City you are paying from</label>
                  <input id="pay-city-input" list="pay-cities" value={cityDraft} maxLength={100} onChange={(e) => setCityDraft(e.target.value)} className={INPUT.base} />
                  <datalist id="pay-cities">{PAY_CITIES.map((c) => <option key={c} value={c} />)}</datalist>
                </div>
                <button type="submit" disabled={!cityDraft.trim()} className={`${BTN.base} ${BTN.primary} ${BTN.sm}`}>Save</button>
                <button type="button" onClick={() => setCityDraft(null)} className={`${BTN.base} ${BTN.ghost} ${BTN.sm}`}>Cancel</button>
              </form>
            )}
            <button type="button" aria-pressed={sound} onClick={toggleSound} className="inline-flex items-center gap-1 text-xs font-medium text-gray-700 hover:text-gray-900">
              <Icon name={sound ? 'volume' : 'mute'} className="h-4 w-4" /> Payment sound {sound ? 'on' : 'off'}
            </button>
          </div>
          <p className="mt-1 text-xs text-gray-600">A real phone knows its location; this demo asks once. A new city is one of the things the fraud checks look at.</p>
        </section>

        <section aria-labelledby="pay-activity-title">
          <div className="flex items-center justify-between">
            <h2 id="pay-activity-title" className="text-sm font-semibold text-gray-900">Recent activity</h2>
            <Link to="/customer/pay/history" className="text-xs font-medium text-primary-700 underline">See all</Link>
          </div>
          {activity.error ? (
            <div className="mt-2"><LoadError message={`Activity: ${activity.error}`} onRetry={activity.reload} /></div>
          ) : !activity.data ? (
            <p className="mt-2 text-sm text-gray-500">Loading…</p>
          ) : activity.data.length === 0 ? (
            <p className="mt-2 text-sm text-gray-600">No FinGuard Pay payments yet.</p>
          ) : (
            <ul className="mt-2 divide-y divide-gray-100">
              {activity.data.map((item) => <ActivityRow key={`${item.direction}-${item.upiRef}`} item={item} />)}
            </ul>
          )}
        </section>
      </PayFrame>
      <BalanceDialog open={balanceOpen} onClose={() => setBalanceOpen(false)} />
    </div>
  );
}
