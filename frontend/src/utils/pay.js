/**
 * @file src/utils/pay.js
 * @description TEJAS Pay-1: helpers of the FinGuard Pay screens (simulated UPI app). No React here.
 *   - what a payment's result means for the customer (paid / extra check / held / declined / not sent);
 *   - the readable text of each refusal code the backend sends (services/payService.js PayError codes);
 *   - the "paying from" city of this browser (the fraud rules need a city; a real phone would know it);
 *   - the payment sound and vibration (can be muted; remembered in this browser).
 */

/** The 6-digit UPI PIN. */
export const PIN_LENGTH = 6;
export const PIN_PATTERN = /^\d{6}$/;

/** Same rule as the server: one digit repeated, or a straight run (123456 / 987654). */
export const isWeakPin = (pin) =>
  /^(\d)\1+$/.test(pin) || '0123456789'.includes(pin) || '9876543210'.includes(pin);

/** Client-side check of a new PIN typed twice (the server checks again). @returns {string} the problem, or '' */
export function newPinProblem(pin, again) {
  if (!PIN_PATTERN.test(pin)) return 'The UPI PIN must be exactly 6 digits.';
  if (isWeakPin(pin)) return 'Choose a PIN that is harder to guess (not 111111 or 123456).';
  if (pin !== again) return 'The two PINs are not the same.';
  return '';
}

/** A UPI ID (same shape the server accepts). */
export const UPI_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}@[a-z]{2,32}$/;
export const normalizeUpiId = (value) => String(value ?? '').normalize('NFKC').trim().toLowerCase();

/**
 * TEJAS Pay-2: a typed mobile number → 10 digits ("+91 58110 00001" → "5811000001"), '' when it is not one.
 * Same rule as the server (services/payService.js normalizeMobile).
 */
export function normalizeMobile(value) {
  let digits = String(value ?? '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return /^[5-9]\d{9}$/.test(digits) ? digits : '';
}

/** "5811000001" → "+91 58110 00001" ('' for nothing). */
export const formatMobile = (mobile) => (mobile ? `+91 ${mobile.slice(0, 5)} ${mobile.slice(5)}` : '');

/** A saved contact's name: at most 40 characters (the server's limit). */
export const NICKNAME_MAX = 40;

/**
 * TEJAS Pay-2: the warning tiers shown before paying (the server decides the tier):
 *   MEDIUM: an amber caution; HIGH: red, the customer must tick "I understand" to go on; VERY_HIGH: payment not allowed.
 */
export const RISK_TIER_TEXT = Object.freeze({
  MEDIUM: 'Be careful',
  HIGH: 'High risk',
  VERY_HIGH: 'Payment not allowed',
});

/** The payee warning a refusal carried (409 PAYEE_RISK_BLOCKED / RISK_NOT_ACKNOWLEDGED), or null. */
export const refusalRisk = (err) => err?.response?.data?.data?.risk ?? null;

/** One FinGuard Pay payment: ₹1 to ₹1,00,000, at most 2 decimals. */
export const MIN_AMOUNT = 1;
export const MAX_AMOUNT = 100_000;
export const NOTE_MAX = 50;

/**
 * Check the typed amount. @param {string} text
 * @returns {{ amount: number|null, error: string }}
 */
export function parseAmount(text) {
  const raw = String(text ?? '').replaceAll(',', '').trim();
  if (!raw) return { amount: null, error: 'Enter an amount.' };
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) return { amount: null, error: 'Enter an amount in rupees, with at most 2 decimals.' };
  const amount = Number(raw);
  if (amount < MIN_AMOUNT) return { amount: null, error: 'The smallest UPI payment is ₹1.' };
  if (amount > MAX_AMOUNT) return { amount: null, error: 'One UPI payment can be at most ₹1,00,000.' };
  return { amount, error: '' };
}

/** "412345678901" → "4123 4567 8901" (how reference numbers are read out). */
export const formatUpiRef = (ref) => String(ref ?? '').replace(/(\d{4})(?=\d)/g, '$1 ');

/**
 * What a stored payment means for the customer.
 * @param {{ status?: string, pay?: { settlement?: string, failure?: string } }} result
 * @returns {'PAID'|'CHECK'|'HELD'|'DECLINED'|'CANCELLED'|'NOT_SENT'}
 */
export function payOutcome(result) {
  const { status, pay } = result ?? {};
  if (status === 'PENDING_STEP_UP') return 'CHECK';
  if (status === 'HELD') return 'HELD';
  if (status === 'BLOCKED') return 'DECLINED';
  if (status === 'CANCELLED') return 'CANCELLED';
  if (status === 'APPROVED' && pay?.settlement === 'DEBITED') return 'PAID';
  if (status === 'APPROVED' && pay?.settlement === 'RESERVED') return 'PAID'; // being sent (settles on the next read)
  return 'NOT_SENT';
}

/** What happened to the money, in words (history rows and the payment detail). */
export const SETTLEMENT_TEXT = Object.freeze({
  DEBITED: 'Money sent',
  RESERVED: 'Money set aside (not sent yet)',
  NOT_DEBITED: 'No money taken',
});

/**
 * TEJAS Pay-2: what the customer saw and did before a payment (for the payment details and the analyst screen).
 * @param {object|null|undefined} pay  Transaction.pay
 * @returns {string[]} readable lines (none for a payment made before Pay-2 without these fields)
 */
export function payCheckLines(pay) {
  if (!pay) return [];
  const lines = [];
  const w = pay.riskWarning;
  if (w?.tier === 'HIGH') lines.push(`High-risk warning shown before paying${w.acknowledged ? '; the customer confirmed and went on' : ''}`);
  else if (w?.tier === 'MEDIUM') lines.push('Caution shown before paying (medium risk)');
  if (pay.savedAs) {
    const check = { MATCH: ' (matches the registered name)', MISMATCH: ' (does not match the registered name)' }[pay.nameCheck] ?? '';
    lines.push(`Saved contact "${pay.savedAs}"${check}`);
  }
  if (pay.viaMobile) lines.push('Paid by mobile number');
  return lines;
}

/** The code of a refused FinGuard Pay request (`data.code` of the error answer), or ''. */
export const refusalCode = (err) => err?.response?.data?.data?.code ?? '';

/** Refusals that are about the UPI PIN (the PIN screen stays open for them). */
export const PIN_CODES = Object.freeze(['PIN_INCORRECT', 'PIN_LOCKED', 'PIN_NOT_SET']);

/** The customer's own name of a payee (the registered name, else the UPI ID). */
export const payeeName = (payee) => payee?.name || payee?.toName || payee?.upiId || 'Unknown payee';

// ── "paying from" city ───────────────────────────────────────────────────────────────────────────────────
const CITY_KEY = 'finguard:pay-city';
export const DEFAULT_PAY_CITY = 'Mumbai';
export const PAY_CITIES = Object.freeze([
  'Mumbai', 'Delhi', 'Bengaluru', 'Hyderabad', 'Chennai', 'Kolkata', 'Pune', 'Ahmedabad', 'Jaipur', 'Lucknow',
  'Guwahati', 'Kochi', 'Visakhapatnam', 'Bhopal', 'Chandigarh',
]);

/** @returns {string} the city this browser pays from */
export function getPayCity() {
  try {
    const city = localStorage.getItem(CITY_KEY)?.trim();
    return city || DEFAULT_PAY_CITY;
  } catch {
    return DEFAULT_PAY_CITY;
  }
}

/** @param {string} city */
export function setPayCity(city) {
  const value = String(city ?? '').trim().slice(0, 100);
  try {
    if (value) localStorage.setItem(CITY_KEY, value);
  } catch { /* storage blocked: the default is used */ }
  return value || DEFAULT_PAY_CITY;
}

// ── sound and vibration ──────────────────────────────────────────────────────────────────────────────────
const SOUND_KEY = 'finguard:pay-sound';

/** @returns {boolean} whether the payment sound is on (default on) */
export function isPaySoundOn() {
  try {
    return localStorage.getItem(SOUND_KEY) !== 'off';
  } catch {
    return true;
  }
}

/** @param {boolean} on */
export function setPaySoundOn(on) {
  try {
    localStorage.setItem(SOUND_KEY, on ? 'on' : 'off');
  } catch { /* ignore */ }
}

let audioContext = null;

/**
 * Prepare sound while the customer is pressing a button (browsers only allow audio that a tap started).
 * Safe where there is no Web Audio (tests, old browsers).
 */
export function primePaySound() {
  if (!isPaySoundOn()) return;
  try {
    const Ctx = globalThis.AudioContext ?? globalThis.webkitAudioContext;
    if (!Ctx) return;
    audioContext ??= new Ctx();
    if (audioContext.state === 'suspended') audioContext.resume?.();
  } catch { /* no sound */ }
}

/** A short two-note chime and a short vibration after a payment is sent (never fails). */
export function playPaidFeedback() {
  try {
    globalThis.navigator?.vibrate?.([60, 40, 60]);
  } catch { /* ignore */ }
  if (!isPaySoundOn() || !audioContext) return;
  try {
    const start = audioContext.currentTime;
    [[880, 0], [1320, 0.12]].forEach(([frequency, offset]) => {
      const osc = audioContext.createOscillator();
      const gain = audioContext.createGain();
      osc.type = 'sine';
      osc.frequency.value = frequency;
      gain.gain.setValueAtTime(0.0001, start + offset);
      gain.gain.exponentialRampToValueAtTime(0.18, start + offset + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + offset + 0.22);
      osc.connect(gain).connect(audioContext.destination);
      osc.start(start + offset);
      osc.stop(start + offset + 0.25);
    });
  } catch { /* no sound */ }
}
