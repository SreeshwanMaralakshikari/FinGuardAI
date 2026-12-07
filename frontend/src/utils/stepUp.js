/**
 * @file src/utils/stepUp.js
 * @description TEJAS D3: shared texts and helpers of the security check of a MEDIUM payment
 *   (components/common/StepUpCheck.jsx). The rules themselves live in the backend (services/stepUpService.js).
 */

/** A MEDIUM payment waiting for the customer's security code. */
export const PENDING = 'PENDING_STEP_UP';

/** What the customer sees when the check is over, by outcome. */
export const OUTCOME_TEXT = Object.freeze({
  VERIFIED: { tone: 'success', text: 'Verified. Your payment has been made.' },
  FAILED: {
    tone: 'error',
    text: 'Payment blocked: the code was entered wrongly 3 times. Our fraud team is reviewing it. If this was not you, answer "Was this you?" on this payment.',
  },
  EXPIRED: { tone: 'info', text: 'Not completed: the security check timed out. No money was sent. You can make the payment again.' },
  CANCELLED: { tone: 'info', text: 'Payment cancelled. No money was sent.' },
});

/** "4:05" for 245 000 ms; never negative. */
export const formatTimeLeft = (ms) => {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
};
