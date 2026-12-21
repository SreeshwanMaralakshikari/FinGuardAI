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
 *
 *   TEJAS Pay-2:
 *     • pay by UPI ID or by mobile number (`?by=mobile` opens that tab; demo numbers start with 5);
 *     • every payee is looked up before the amount, also one picked from a list, so the screen always shows the
 *       current warning (components/pay/RiskBanner.jsx): MEDIUM amber, HIGH red with "I understand" (sent as
 *       acknowledgeRisk), VERY_HIGH not allowed. The server checks again and answers 409 PAYEE_RISK_BLOCKED /
 *       RISK_NOT_ACKNOWLEDGED, which brings the customer back to the warning;
 *     • "My contacts": the customer's own names for payees (save, rename, remove). When the saved name and the
 *       bank-registered name share no word, a caution says so (a scammer can be saved as "Mummy").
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
  parseAmount, normalizeUpiId, UPI_ID_PATTERN, NOTE_MAX, PIN_PATTERN, refusalCode, refusalRisk, payeeName, payOutcome,
  getPayCity, primePaySound, playPaidFeedback, normalizeMobile, formatMobile, NICKNAME_MAX,
} from '../../../utils/pay.js';
import PageHeader from '../../../components/common/PageHeader.jsx';
import Icon from '../../../components/common/Icon.jsx';
import Alert from '../../../components/common/Alert.jsx';
import LoadError from '../../../components/common/LoadError.jsx';
import PayFrame, { PayeeAvatar } from '../../../components/pay/PayFrame.jsx';
import PinPad from '../../../components/pay/PinPad.jsx';
import PayResult from '../../../components/pay/PayResult.jsx';
import RiskBanner from '../../../components/pay/RiskBanner.jsx';

const SCREEN = Object.freeze({ payee: 'Pay', amount: 'Amount', pin: 'Enter UPI PIN', result: 'Payment' });
const NO_ERROR = Object.freeze({ text: '', code: '' });
const RISK_REFUSALS = Object.freeze(['PAYEE_RISK_BLOCKED', 'RISK_NOT_ACKNOWLEDGED']);

const lookup = async (params) => (await api.get(API_PATHS.PAY.LOOKUP, { params })).data.data;

export default function PaySend() {
  const [params] = useSearchParams();
  const to = normalizeUpiId(params.get('to'));
  const contactsFirst = params.get('view') === 'contacts';
  const [by, setBy] = useState(params.get('by') === 'mobile' ? 'mobile' : 'upi');

  const account = useFetch(async (signal) => (await api.get(API_PATHS.PAY.ACCOUNT, { signal })).data.data.account, []);
  const contacts = useFetch(async (signal) => (await api.get(API_PATHS.PAY.CONTACTS, { signal })).data.data, []);
  const recent = useFetch(async (signal) => (await api.get(API_PATHS.PAY.RECENT, { signal })).data.data, []);
  const saved = useFetch(async (signal) => (await api.get(API_PATHS.PAY.SAVED_CONTACTS, { signal })).data.data, []);
  const prefill = useFetch(async (signal) => (UPI_ID_PATTERN.test(to)
    ? (await api.get(API_PATHS.PAY.LOOKUP, { params: { upiId: to }, signal })).data.data
    : null), [to]);

  const [step, setStep] = useState('payee');
  const [payee, setPayee] = useState(null);
  const [upiInput, setUpiInput] = useState('');
  const [mobileInput, setMobileInput] = useState('');
  const [lookupBusy, setLookupBusy] = useState(false);
  const [picking, setPicking] = useState(''); // the UPI ID being checked after a tap on a list
  const [riskAck, setRiskAck] = useState(false);
  const [amountText, setAmountText] = useState('');
  const [note, setNote] = useState('');
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(NO_ERROR);
  const [result, setResult] = useState(null);
  const [prefilledFor, setPrefilledFor] = useState('');
  const keyRef = useRef(null);

  const choose = (p) => {
    if (p.self) {
      setError({ text: p.viaMobile
        ? 'That is your own number. Enter the number of the person you want to pay.'
        : 'That is your own UPI ID. Enter the UPI ID of the person or shop you want to pay.', code: 'SELF_PAYMENT' });
      return;
    }
    if (!p.upiId) {
      setError({ text: `No FinGuard Pay account uses ${formatMobile(p.mobile)}. Check the number, or pay by UPI ID.`, code: '' });
      return;
    }
    setPayee(p);
    setRiskAck(false);
    setError(NO_ERROR);
    setStep('amount');
  };

  // A payee picked from a list is looked up too: the warning and the saved name must be current.
  const pick = async (upiId) => {
    setPicking(upiId);
    setError(NO_ERROR);
    try {
      choose(await lookup({ upiId }));
    } catch (err) {
      setError({ text: getErrorMessage(err, `${upiId} could not be checked. Try again.`), code: '' });
    } finally {
      setPicking('');
    }
  };

  // "Pay again" (?to=): use the verified payee once, as soon as the lookup answers.
  if (prefill.data && prefilledFor !== to) {
    setPrefilledFor(to);
    choose(prefill.data);
  }

  const verify = async (e) => {
    e.preventDefault();
    let query;
    if (by === 'mobile') {
      const mobile = normalizeMobile(mobileInput);
      if (!mobile) { setError({ text: 'Enter a 10-digit mobile number. Demo numbers start with 5, like 58110 00001.', code: '' }); return; }
      query = { mobile };
    } else {
      const upiId = normalizeUpiId(upiInput);
      if (!UPI_ID_PATTERN.test(upiId)) { setError({ text: 'Enter a UPI ID like name@bank.', code: '' }); return; }
      query = { upiId };
    }
    setLookupBusy(true);
    setError(NO_ERROR);
    try {
      choose(await lookup(query));
    } catch (err) {
      setError({ text: getErrorMessage(err, `That ${by === 'mobile' ? 'number' : 'UPI ID'} could not be checked. Try again.`), code: '' });
    } finally {
      setLookupBusy(false);
    }
  };

  // After saving or renaming a contact: the list, and the saved name / name check of this payee.
  const contactSaved = async () => {
    saved.reload();
    try {
      const fresh = await lookup({ upiId: payee.upiId });
      setPayee((p) => ({ ...fresh, ...(p.viaMobile ? { viaMobile: true, mobile: p.mobile } : {}) }));
    } catch { /* the old card stays; the list was reloaded */ }
  };
  const removeSaved = async (upiId) => {
    setError(NO_ERROR);
    try {
      await api.delete(`${API_PATHS.PAY.SAVED_CONTACTS}/${encodeURIComponent(upiId)}`);
      saved.reload();
    } catch (err) {
      setError({ text: getErrorMessage(err, 'The contact could not be removed. Try again.'), code: '' });
    }
  };

  const tier = payee?.risk?.tier ?? 'NONE';

  const { amount, error: amountError } = parseAmount(amountText);
  const [amountTouched, setAmountTouched] = useState(false);
  const toPin = (e) => {
    e.preventDefault();
    setAmountTouched(true);
    if (amountError) return;
    if (tier === 'HIGH' && !riskAck) {
      setError({ text: 'Read the warning, then tick "I understand the risk and still want to pay" to go on.', code: 'RISK_NOT_ACKNOWLEDGED' });
      return;
    }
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
      if (tier === 'HIGH' && riskAck) body.acknowledgeRisk = true;
      if (payee.viaMobile) body.viaMobile = true;
      const res = await api.post(API_PATHS.PAY.PAY, body, { headers: { 'Idempotency-Key': keyRef.current } });
      const data = res.data.data;
      keyRef.current = null; // stored: the next payment is a new one
      setResult(data);
      setStep('result');
      if (payOutcome(data) === 'PAID') playPaidFeedback();
    } catch (err) {
      const code = refusalCode(err);
      setError({ text: getErrorMessage(err, 'The payment could not be sent. Try again.'), code });
      if (RISK_REFUSALS.includes(code)) { // back to the warning: the server knows more than this screen did
        const risk = refusalRisk(err);
        if (risk) setPayee((p) => ({ ...p, risk }));
        setRiskAck(false);
        setStep('amount');
      }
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
      <PageHeader title="Pay" subtitle="Pay a person or a shop by UPI ID or mobile number." />
      <PayFrame screen={step === 'amount' ? `Pay ${name}` : SCREEN[step]} back={step === 'payee' ? '/customer/pay' : undefined} backLabel="Back to FinGuard Pay">
        {step === 'payee' && (
          <div className={`flex gap-5 ${contactsFirst ? 'flex-col-reverse' : 'flex-col'}`}>
            <form onSubmit={verify} className="space-y-2" noValidate>
              <div className="flex gap-1 rounded-lg bg-gray-100 p-1" role="group" aria-label="Pay by">
                {[['upi', 'UPI ID'], ['mobile', 'Mobile number']].map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={by === value}
                    onClick={() => { setBy(value); setError(NO_ERROR); }}
                    className={`flex-1 rounded-md px-3 py-1.5 text-sm font-medium focus:outline-none focus:ring-2 focus:ring-primary-500 ${by === value ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-700 hover:text-gray-900'}`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {by === 'mobile' ? (
                <>
                  <label htmlFor="pay-mobile" className={INPUT.label}>Mobile number</label>
                  <div className="flex gap-2">
                    <input
                      id="pay-mobile"
                      value={mobileInput}
                      onChange={(e) => setMobileInput(e.target.value)}
                      placeholder="58110 00001"
                      inputMode="tel"
                      autoComplete="off"
                      maxLength={16}
                      aria-describedby="pay-mobile-help"
                      className={`${INPUT.base} font-mono`}
                    />
                    <button type="submit" disabled={lookupBusy || !mobileInput.trim()} className={`${BTN.base} ${BTN.primary} ${BTN.md}`}>
                      {lookupBusy ? 'Checking…' : 'Verify'}
                    </button>
                  </div>
                  <p id="pay-mobile-help" className="text-xs text-gray-600">Demo numbers start with 5 (they are not real phone numbers). Your own is on the FinGuard Pay home screen.</p>
                </>
              ) : (
                <>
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
                </>
              )}
              <Alert tone="error">{error.text}</Alert>
              {picking && <p className="text-sm text-gray-500" role="status">Checking {picking}…</p>}
              {prefill.loading && to && <p className="text-sm text-gray-500">Checking {to}…</p>}
              {prefill.error && <Alert tone="error">{`${to}: ${prefill.error}`}</Alert>}
            </form>

            {saved.data?.length > 0 && (
              <section aria-labelledby="send-saved-title">
                <h2 id="send-saved-title" className="text-sm font-semibold text-gray-900">My contacts</h2>
                <SavedList items={saved.data} onChoose={pick} onRemove={removeSaved} disabled={Boolean(picking)} />
              </section>
            )}

            {recent.data?.length > 0 && (
              <section aria-labelledby="send-recent-title">
                <h2 id="send-recent-title" className="text-sm font-semibold text-gray-900">Recent</h2>
                <PayeeList items={recent.data} onChoose={(p) => pick(p.upiId)} disabled={Boolean(picking)} />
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
                <PayeeList items={contacts.data} onChoose={(p) => pick(p.upiId)} disabled={Boolean(picking)} />
              )}
            </section>
          </div>
        )}

        {step === 'amount' && payee && (
          <form onSubmit={toPin} className="space-y-4" noValidate>
            <PayeeCard payee={payee} />
            <RiskBanner risk={payee.risk} acknowledged={riskAck} onAcknowledge={(on) => { setRiskAck(on); if (on) setError(NO_ERROR); }} />
            {tier !== 'VERY_HIGH' && <SaveContact payee={payee} onSaved={contactSaved} />}
            {tier === 'VERY_HIGH' ? (
              <>
                <Alert tone="error">{error.text}</Alert>
                <button type="button" onClick={() => { setStep('payee'); setError(NO_ERROR); }} className={`${BTN.base} ${BTN.primary} ${BTN.md} w-full`}>Pay someone else</button>
              </>
            ) : (
            <>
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
            <Alert tone="error">{error.text}</Alert>
            <div className="flex flex-wrap gap-2">
              <button type="submit" className={`${BTN.base} ${BTN.primary} ${BTN.md} flex-1`}>Continue</button>
              <button type="button" onClick={() => { setStep('payee'); setError(NO_ERROR); }} className={`${BTN.base} ${BTN.secondary} ${BTN.md}`}>Change payee</button>
            </div>
            </>
            )}
          </form>
        )}

        {step === 'pin' && payee && (
          <form onSubmit={pay} className="space-y-4" noValidate>
            <div className="rounded-xl border border-gray-200 p-4 text-center" data-testid="pay-summary">
              <p className="text-sm text-gray-700">Paying</p>
              <p className="font-display text-3xl font-bold text-gray-900">{formatCurrency(amount)}</p>
              <p className="text-sm text-gray-700">to <span className="font-semibold">{name}</span></p>
              <p className="font-mono text-xs text-gray-600">{payee.upiId}</p>
              {payee.viaMobile && payee.mobile && <p className="font-mono text-xs text-gray-600">{formatMobile(payee.mobile)}</p>}
              {note.trim() && <p className="mt-1 text-xs text-gray-600">Note: {note.trim()}</p>}
              {tier === 'HIGH' && <p className="mt-2 text-xs font-medium text-red-800">You confirmed the high-risk warning about this payee.</p>}
              {tier === 'MEDIUM' && <p className="mt-2 text-xs font-medium text-amber-800">Caution: {payee.risk.reasons?.[0] ?? 'check this payee before you pay.'}</p>}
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
function PayeeList({ items, onChoose, disabled = false }) {
  return (
    <ul className="mt-2 divide-y divide-gray-100">
      {items.map((p) => (
        <li key={p.upiId}>
          <button type="button" disabled={disabled} onClick={() => onChoose(p)} className="flex w-full items-center gap-3 rounded-lg px-1 py-2 text-left hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-primary-500">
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
        {payee.viaMobile && payee.mobile && <p className="font-mono text-xs text-gray-600" data-testid="payee-mobile">{formatMobile(payee.mobile)}</p>}
        {payee.savedAs && <p className="mt-1 text-xs text-gray-700">Saved in your contacts as <span className="font-semibold">{payee.savedAs}</span></p>}
        <div className="mt-1 flex flex-wrap gap-1">
          {payee.verifiedMerchant && <span className="rounded-full bg-sky-100 px-2 py-0.5 text-xs font-medium text-sky-800">Verified merchant</span>}
          {payee.onFinGuard && <span className="rounded-full bg-primary-100 px-2 py-0.5 text-xs font-medium text-primary-800">FinGuard customer</span>}
        </div>
        {payee.nameCheck === 'MISMATCH' && (
          <p className="mt-2 text-xs text-amber-800" data-testid="name-mismatch">
            You saved this contact as "{payee.savedAs}", but the bank-registered name is {payee.name}. Make sure this is
            the person you mean before you pay.
          </p>
        )}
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

/** The customer's saved contacts: tap to pay (looked up first), or remove. */
function SavedList({ items, onChoose, onRemove, disabled = false }) {
  return (
    <ul className="mt-2 divide-y divide-gray-100" data-testid="saved-contacts">
      {items.map((c) => (
        <li key={c.upiId} className="flex items-center gap-1">
          <button type="button" disabled={disabled} onClick={() => onChoose(c.upiId)} className="flex min-w-0 flex-1 items-center gap-3 rounded-lg px-1 py-2 text-left hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-primary-500">
            <PayeeAvatar name={c.nickname} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium text-gray-900">{c.nickname}</span>
              <span className="block truncate font-mono text-xs text-gray-600">{c.upiId}</span>
            </span>
          </button>
          <button type="button" onClick={() => onRemove(c.upiId)} aria-label={`Remove ${c.nickname} from my contacts`} className="rounded-md p-2 text-gray-500 hover:bg-gray-50 hover:text-gray-800 focus:outline-none focus:ring-2 focus:ring-primary-500">
            <Icon name="close" className="h-4 w-4" />
          </button>
        </li>
      ))}
    </ul>
  );
}

/** "Save contact" / "Rename": the customer's own name for this payee (PUT /customer-api/pay/saved-contacts). */
function SaveContact({ payee, onSaved }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');

  const start = () => { setName(payee.savedAs ?? payee.name ?? ''); setProblem(''); setOpen(true); };
  const save = async () => {
    const nickname = name.trim();
    if (!nickname) { setProblem('Enter a name for this contact.'); return; }
    setBusy(true);
    setProblem('');
    try {
      await api.put(API_PATHS.PAY.SAVED_CONTACTS, { upiId: payee.upiId, nickname });
      setOpen(false);
      await onSaved();
    } catch (err) {
      setProblem(getErrorMessage(err, 'The contact could not be saved. Try again.'));
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <button type="button" onClick={start} className={`${BTN.base} ${BTN.ghost} ${BTN.sm}`}>
        {payee.savedAs ? 'Rename contact' : 'Save contact'}
      </button>
    );
  }
  // Not a <form>: this sits inside the amount form, and forms cannot be nested.
  return (
    <div className="space-y-2 rounded-xl border border-gray-200 p-3" data-testid="save-contact">
      <label htmlFor="pay-nickname" className={INPUT.label}>Name in your contacts</label>
      <input
        id="pay-nickname"
        value={name}
        maxLength={NICKNAME_MAX}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } }}
        className={INPUT.base}
      />
      <Alert tone="error">{problem}</Alert>
      <div className="flex gap-2">
        <button type="button" disabled={busy} onClick={save} className={`${BTN.base} ${BTN.primary} ${BTN.sm}`}>{busy ? 'Saving…' : 'Save'}</button>
        <button type="button" disabled={busy} onClick={() => setOpen(false)} className={`${BTN.base} ${BTN.secondary} ${BTN.sm}`}>Cancel</button>
      </div>
    </div>
  );
}
