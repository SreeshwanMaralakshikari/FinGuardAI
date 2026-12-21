/**
 * @file src/pages/customer/pay/PaySend.jsx
 * @description TEJAS Pay-1: paying someone in FinGuard Pay, in the steps a UPI app uses:
 *     1. who  — type a UPI ID and "Verify" (shows the registered name), or pick a recent payee or a demo contact;
 *     2. how much — amount (₹1 to ₹1,00,000) and an optional note;
 *     3. UPI PIN — a summary (amount, payee, account, city) and the 6-digit PIN;
 *     4. result — paid / extra check (security code) / held / stopped (components/pay/PayResult.jsx).
 *   `?to=<upiId>` (from "Pay again") verifies that UPI ID and starts at step 2.
 *   POST /customer-api/pay with an Idempotency-Key: a retry after a lost answer returns the same payment instead of
 *   paying twice (the key is kept until a payment is stored). A refusal (wrong PIN, limits, balance, frozen UPI)
 *   stores nothing and keeps the customer on the PIN step with the reason and the way out.
 */
import { useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import api from '../../../api/axios.js';
import { getErrorMessage } from '../../../api/errors.js';
import { API_PATHS } from '../../../utils/constants.js';
import { BTN, INPUT, formatCurrency } from '../../../utils/common.js';
import { useFetch } from '../../../hooks/useFetch.js';
import { getDeviceId, newIdempotencyKey } from '../../../utils/device.js';
import {
  parseAmount, normalizeUpiId, UPI_ID_PATTERN, NOTE_MAX, PIN_PATTERN, refusalCode, payeeName, payOutcome,
  getPayCity, primePaySound, playPaidFeedback,
} from '../../../utils/pay.js';
import PageHeader from '../../../components/common/PageHeader.jsx';
import Alert from '../../../components/common/Alert.jsx';
import LoadError from '../../../components/common/LoadError.jsx';
import PayFrame, { PayeeAvatar } from '../../../components/pay/PayFrame.jsx';
import PinPad from '../../../components/pay/PinPad.jsx';
import PayResult from '../../../components/pay/PayResult.jsx';

const SCREEN = Object.freeze({ payee: 'Pay', amount: 'Amount', pin: 'Enter UPI PIN', result: 'Payment' });
const NO_ERROR = Object.freeze({ text: '', code: '' });

/** A payee from the directory or "Pay again" list, in the shape of a lookup answer. */
const asPayee = (p) => ({
  upiId: p.upiId, found: true, kind: p.kind ?? 'PERSON', name: p.name ?? null,
  verifiedMerchant: Boolean(p.verifiedMerchant), ...(p.category ? { category: p.category } : {}), onFinGuard: false,
});

export default function PaySend() {
  const [params] = useSearchParams();
  const to = normalizeUpiId(params.get('to'));
  const contactsFirst = params.get('view') === 'contacts';

  const account = useFetch(async (signal) => (await api.get(API_PATHS.PAY.ACCOUNT, { signal })).data.data.account, []);
  const contacts = useFetch(async (signal) => (await api.get(API_PATHS.PAY.CONTACTS, { signal })).data.data, []);
  const recent = useFetch(async (signal) => (await api.get(API_PATHS.PAY.RECENT, { signal })).data.data, []);
  const prefill = useFetch(async (signal) => (UPI_ID_PATTERN.test(to)
    ? (await api.get(API_PATHS.PAY.LOOKUP, { params: { upiId: to }, signal })).data.data
    : null), [to]);

  const [step, setStep] = useState('payee');
  const [payee, setPayee] = useState(null);
  const [upiInput, setUpiInput] = useState('');
  const [lookupBusy, setLookupBusy] = useState(false);
  const [amountText, setAmountText] = useState('');
  const [note, setNote] = useState('');
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(NO_ERROR);
  const [result, setResult] = useState(null);
  const [prefilledFor, setPrefilledFor] = useState('');
  const keyRef = useRef(null);

  const choose = (p) => {
    if (p.self) { setError({ text: 'That is your own UPI ID. Enter the UPI ID of the person or shop you want to pay.', code: 'SELF_PAYMENT' }); return; }
    setPayee(p);
    setError(NO_ERROR);
    setStep('amount');
  };

  // "Pay again" (?to=): use the verified payee once, as soon as the lookup answers.
  if (prefill.data && prefilledFor !== to) {
    setPrefilledFor(to);
    choose(prefill.data);
  }

  const verify = async (e) => {
    e.preventDefault();
    const upiId = normalizeUpiId(upiInput);
    if (!UPI_ID_PATTERN.test(upiId)) {
      setError({ text: 'Enter a UPI ID like name@bank.', code: '' });
      return;
    }
    setLookupBusy(true);
    setError(NO_ERROR);
    try {
      choose((await api.get(API_PATHS.PAY.LOOKUP, { params: { upiId } })).data.data);
    } catch (err) {
      setError({ text: getErrorMessage(err, 'That UPI ID could not be checked. Try again.'), code: '' });
    } finally {
      setLookupBusy(false);
    }
  };

  const { amount, error: amountError } = parseAmount(amountText);
  const [amountTouched, setAmountTouched] = useState(false);
  const toPin = (e) => {
    e.preventDefault();
    setAmountTouched(true);
    if (amountError) return;
    keyRef.current ??= newIdempotencyKey();
    setError(NO_ERROR);
    setPin('');
    setStep('pin');
  };

  const pay = async (e) => {
    e.preventDefault();
    if (!PIN_PATTERN.test(pin)) { setError({ text: 'Enter all 6 digits of your UPI PIN.', code: '' }); return; }
    primePaySound(); // inside the tap, so the browser allows the sound after the answer
    setBusy(true);
    setError(NO_ERROR);
    try {
      const body = { upiId: payee.upiId, amount, pin, deviceId: getDeviceId(), location: { city: getPayCity(), country: 'IN' } };
      if (note.trim()) body.note = note.trim();
      const res = await api.post(API_PATHS.PAY.PAY, body, { headers: { 'Idempotency-Key': keyRef.current } });
      const data = res.data.data;
      keyRef.current = null; // stored: the next payment is a new one
      setResult(data);
      setStep('result');
      if (payOutcome(data) === 'PAID') playPaidFeedback();
    } catch (err) {
      setError({ text: getErrorMessage(err, 'The payment could not be sent. Try again.'), code: refusalCode(err) });
    } finally {
      setPin('');
      setBusy(false);
    }
  };

  const payAgain = () => {
    setResult(null);
    setAmountText('');
    setNote('');
    setAmountTouched(false);
    setError(NO_ERROR);
    setStep('amount');
  };

  const acc = account.data;
  const name = payeeName(payee);

  return (
    <div>
      <PageHeader title="Pay" subtitle="Pay a person or a shop by UPI ID." />
      <PayFrame screen={step === 'amount' ? `Pay ${name}` : SCREEN[step]} back={step === 'payee' ? '/customer/pay' : undefined} backLabel="Back to FinGuard Pay">
        {step === 'payee' && (
          <div className={`flex gap-5 ${contactsFirst ? 'flex-col-reverse' : 'flex-col'}`}>
            <form onSubmit={verify} className="space-y-2" noValidate>
              <label htmlFor="pay-upi-id" className={INPUT.label}>UPI ID of the person or shop</label>
              <div className="flex gap-2">
                <input
                  id="pay-upi-id"
                  value={upiInput}
                  onChange={(e) => setUpiInput(e.target.value)}
                  placeholder="name@bank"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  maxLength={100}
                  className={`${INPUT.base} font-mono`}
                />
                <button type="submit" disabled={lookupBusy || !upiInput.trim()} className={`${BTN.base} ${BTN.primary} ${BTN.md}`}>
                  {lookupBusy ? 'Checking…' : 'Verify'}
                </button>
              </div>
              <Alert tone="error">{error.text}</Alert>
              {prefill.loading && to && <p className="text-sm text-gray-500">Checking {to}…</p>}
              {prefill.error && <Alert tone="error">{`${to}: ${prefill.error}`}</Alert>}
            </form>

            {recent.data?.length > 0 && (
              <section aria-labelledby="send-recent-title">
                <h2 id="send-recent-title" className="text-sm font-semibold text-gray-900">Recent</h2>
                <PayeeList items={recent.data} onChoose={(p) => choose(asPayee(p))} />
              </section>
            )}

            <section aria-labelledby="send-contacts-title">
              <h2 id="send-contacts-title" className="text-sm font-semibold text-gray-900">Demo contacts</h2>
              <p className="text-xs text-gray-600">Invented people and shops for this demo. Other FinGuard customers can be paid by their UPI ID.</p>
              {contacts.error ? (
                <div className="mt-2"><LoadError message={`Contacts: ${contacts.error}`} onRetry={contacts.reload} /></div>
              ) : !contacts.data ? (
                <p className="mt-2 text-sm text-gray-500">Loading…</p>
              ) : (
                <PayeeList items={contacts.data} onChoose={(p) => choose(asPayee(p))} />
              )}
            </section>
          </div>
        )}

        {step === 'amount' && payee && (
          <form onSubmit={toPin} className="space-y-4" noValidate>
            <PayeeCard payee={payee} />
            <div>
              <label htmlFor="pay-amount" className={INPUT.label}>Amount (₹)</label>
              <input
                id="pay-amount"
                inputMode="decimal"
                autoComplete="off"
                value={amountText}
                onChange={(e) => setAmountText(e.target.value)}
                onBlur={() => setAmountTouched(true)}
                placeholder="0"
                aria-invalid={amountTouched && Boolean(amountError)}
                aria-describedby="pay-amount-help"
                className={`${INPUT.base} text-center font-display text-4xl font-bold ${amountTouched && amountError ? INPUT.error : ''}`}
              />
              <p id="pay-amount-help" className={amountTouched && amountError ? INPUT.errMsg : 'mt-1 text-xs text-gray-600'}>
                {amountTouched && amountError ? amountError : '₹1 to ₹1,00,000 per payment.'}
              </p>
            </div>
            <div>
              <label htmlFor="pay-note" className={INPUT.label}>Note (optional)</label>
              <input id="pay-note" value={note} maxLength={NOTE_MAX} onChange={(e) => setNote(e.target.value)} placeholder="For dinner" className={INPUT.base} />
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="submit" className={`${BTN.base} ${BTN.primary} ${BTN.md} flex-1`}>Continue</button>
              <button type="button" onClick={() => { setStep('payee'); setError(NO_ERROR); }} className={`${BTN.base} ${BTN.secondary} ${BTN.md}`}>Change payee</button>
            </div>
          </form>
        )}

        {step === 'pin' && payee && (
          <form onSubmit={pay} className="space-y-4" noValidate>
            <div className="rounded-xl border border-gray-200 p-4 text-center" data-testid="pay-summary">
              <p className="text-sm text-gray-700">Paying</p>
              <p className="font-display text-3xl font-bold text-gray-900">{formatCurrency(amount)}</p>
              <p className="text-sm text-gray-700">to <span className="font-semibold">{name}</span></p>
              <p className="font-mono text-xs text-gray-600">{payee.upiId}</p>
              {note.trim() && <p className="mt-1 text-xs text-gray-600">Note: {note.trim()}</p>}
              <p className="mt-2 text-xs text-gray-600">
                From FinGuard Demo Bank{acc ? ` ••${acc.accountLast4}` : ''} · paying from {getPayCity()} on this device
              </p>
            </div>
            <RefusalNotice error={error} onChangeAmount={() => { setStep('amount'); setError(NO_ERROR); }} />
            {acc && !acc.pinSet ? (
              <Alert tone="info">
                Create your UPI PIN first. <Link to="/customer/pay/pin" className="font-semibold underline">Create UPI PIN</Link>
              </Alert>
            ) : (
              <>
                <PinPad value={pin} onChange={setPin} disabled={busy} autoFocus />
                <button type="submit" disabled={busy || pin.length !== 6} className={`${BTN.base} ${BTN.primary} ${BTN.lg} w-full`}>
                  {busy ? 'Checking and paying…' : `Pay ${formatCurrency(amount)}`}
                </button>
              </>
            )}
            <button type="button" disabled={busy} onClick={() => { setStep('amount'); setError(NO_ERROR); }} className={`${BTN.base} ${BTN.ghost} ${BTN.md} w-full`}>Back</button>
          </form>
        )}

        {step === 'result' && result && <PayResult key={result.id} result={result} payee={payee} onPayAgain={payAgain} />}
      </PayFrame>
    </div>
  );
}

/** Payees to pick from (recent or demo contacts). */
function PayeeList({ items, onChoose }) {
  return (
    <ul className="mt-2 divide-y divide-gray-100">
      {items.map((p) => (
        <li key={p.upiId}>
          <button type="button" onClick={() => onChoose(p)} className="flex w-full items-center gap-3 rounded-lg px-1 py-2 text-left hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-primary-500">
            <PayeeAvatar name={p.name ?? p.upiId} merchant={p.kind === 'MERCHANT'} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium text-gray-900">{p.name ?? p.upiId}</span>
              <span className="block truncate font-mono text-xs text-gray-600">{p.upiId}</span>
            </span>
            {p.verifiedMerchant && <span className="rounded-full bg-sky-100 px-2 py-0.5 text-xs font-medium text-sky-800">Verified merchant</span>}
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Who the money goes to: the bank-registered name (NPCI shows only that), or a warning when it is unknown. */
function PayeeCard({ payee }) {
  return (
    <div className="flex items-start gap-3 rounded-xl border border-gray-200 p-3" data-testid="payee-card">
      <PayeeAvatar name={payee.name ?? payee.upiId} merchant={payee.kind === 'MERCHANT'} />
      <div className="min-w-0 flex-1">
        <p className="text-xs text-gray-600">Registered name</p>
        <p className="truncate text-sm font-semibold text-gray-900">{payee.name ?? 'Name not available'}</p>
        <p className="truncate font-mono text-xs text-gray-600">{payee.upiId}</p>
        <div className="mt-1 flex flex-wrap gap-1">
          {payee.verifiedMerchant && <span className="rounded-full bg-sky-100 px-2 py-0.5 text-xs font-medium text-sky-800">Verified merchant</span>}
          {payee.onFinGuard && <span className="rounded-full bg-primary-100 px-2 py-0.5 text-xs font-medium text-primary-800">FinGuard customer</span>}
        </div>
        {!payee.found && (
          <p className="mt-2 text-xs text-amber-800">
            This UPI ID is not in the demo directory, so its registered name is not known. Check it carefully before
            you pay.
          </p>
        )}
      </div>
    </div>
  );
}

/** A refused payment: the server's reason, plus the way out for that reason. */
function RefusalNotice({ error, onChangeAmount }) {
  if (!error.text) return null;
  const { code } = error;
  return (
    <Alert tone="error">
      {error.text}
      {(code === 'PIN_LOCKED' || code === 'PIN_NOT_SET') && (
        <> <Link to="/customer/pay/pin" className="font-semibold underline">{code === 'PIN_LOCKED' ? 'Reset your UPI PIN' : 'Create your UPI PIN'}</Link></>
      )}
      {code === 'PAYMENT_METHOD_FROZEN' && <> <Link to="/customer" className="font-semibold underline">Open Payment controls</Link></>}
      {['INSUFFICIENT_BALANCE', 'DAILY_AMOUNT_LIMIT'].includes(code) && (
        <> <button type="button" onClick={onChangeAmount} className="font-semibold underline">Change the amount</button></>
      )}
    </Alert>
  );
}
