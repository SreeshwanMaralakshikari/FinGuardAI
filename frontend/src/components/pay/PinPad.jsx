/**
 * @file src/components/pay/PinPad.jsx
 * @description TEJAS Pay-1: entering the 6-digit UPI PIN, like the PIN screen of a UPI app: a masked PIN box and a
 *   number pad. The box is a real labelled password input, so a keyboard (or a phone's own number keyboard) works
 *   too; the pad only adds digits to it. The PIN is never stored by the page: the parent clears it after each try.
 */
import { useId } from 'react';
import { PIN_LENGTH } from '../../utils/pay.js';
import Icon from '../common/Icon.jsx';

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];

/**
 * @param {{ value: string, onChange: (pin: string) => void, label?: string, disabled?: boolean, autoFocus?: boolean }} props
 */
export default function PinPad({ value, onChange, label = 'Enter your 6-digit UPI PIN', disabled = false, autoFocus = false }) {
  const inputId = useId();
  const hintId = useId();
  const type = (digit) => { if (value.length < PIN_LENGTH) onChange(`${value}${digit}`); };

  return (
    <div className="space-y-3" data-testid="pin-pad">
      <label htmlFor={inputId} className="block text-center text-sm font-medium text-gray-800">{label}</label>
      <input
        id={inputId}
        type="password"
        inputMode="numeric"
        autoComplete="off"
        maxLength={PIN_LENGTH}
        value={value}
        disabled={disabled}
        autoFocus={autoFocus}
        aria-describedby={hintId}
        onChange={(e) => onChange(e.target.value.replace(/\D/g, '').slice(0, PIN_LENGTH))}
        className="mx-auto block w-48 rounded-lg border border-gray-300 bg-white px-3 py-2 text-center font-mono text-2xl tracking-[0.5em] text-gray-900 focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500"
      />
      <p id={hintId} className="text-center text-xs text-gray-600">
        Your UPI PIN is only for sending money or checking your balance. Never share it with anyone.
      </p>
      <div className="mx-auto grid max-w-xs grid-cols-3 gap-2">
        {KEYS.map((k) => (
          <button key={k} type="button" disabled={disabled} onClick={() => type(k)} className="rounded-lg border border-gray-200 bg-gray-50 py-3 text-lg font-semibold text-gray-900 hover:bg-gray-100 focus:outline-none focus:ring-2 focus:ring-primary-500 disabled:opacity-50">
            {k}
          </button>
        ))}
        <span aria-hidden="true" />
        <button type="button" disabled={disabled} onClick={() => type('0')} className="rounded-lg border border-gray-200 bg-gray-50 py-3 text-lg font-semibold text-gray-900 hover:bg-gray-100 focus:outline-none focus:ring-2 focus:ring-primary-500 disabled:opacity-50">
          0
        </button>
        <button type="button" disabled={disabled || !value} onClick={() => onChange(value.slice(0, -1))} aria-label="Delete the last digit" className="flex items-center justify-center rounded-lg border border-gray-200 bg-gray-50 py-3 text-gray-700 hover:bg-gray-100 focus:outline-none focus:ring-2 focus:ring-primary-500 disabled:opacity-50">
          <Icon name="backspace" className="h-5 w-5" />
        </button>
      </div>
    </div>
  );
}
