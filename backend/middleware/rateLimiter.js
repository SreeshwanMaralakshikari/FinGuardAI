import rateLimit, { ipKeyGenerator } from 'express-rate-limit';

/**
 * Key for limiters that count per signed-in user: the user id, or (before sign-in) the IP address.
 * express-rate-limit 8: an IP fallback must go through ipKeyGenerator, which groups an IPv6 address by its
 * /56 network (one customer's whole ISP block), so a client cannot dodge the limit by rotating addresses.
 * IPv4 addresses are used unchanged.
 */
export const userOrIpKey = (req) => (req.user?._id ? `user:${req.user._id}` : ipKeyGenerator(req.ip ?? ''));

/**
 * authLimiter — applied to POST /auth/login.
 * 10 FAILED attempts per 15-minute window per IP (AUD-28).
 * skipSuccessfulRequests: a whole class on one college Wi-Fi shares one public
 * IP; counting successful logins would lock everyone out after 10 sign-ins.
 * Brute-force protection is unchanged: wrong passwords (401) still count.
 */
export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many requests. Please try again in 15 minutes.' },
});

/**
 * registerLimiter — applied to POST /auth/register (L-12).
 * Counts EVERY request (successful ones too): registration creates data and
 * burns a bcrypt hash, so unlimited successful sign-ups from one IP are an
 * abuse vector that authLimiter (failures only) never covered. Own store, so
 * failed logins no longer block registration from the same IP and vice versa.
 * 20 per hour per IP leaves room for a classroom behind one public IP.
 */
export const registerLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many registration attempts. Please try again in 1 hour.' },
});

/**
 * changePasswordLimiter — applied to PATCH /auth/change-password AFTER
 * verifyToken and the validators (L-12). Keyed by user id (falls back to IP):
 * 5 FAILED attempts (wrong current password → 400) per 15 minutes. A stolen
 * session could otherwise guess the current password without limit.
 */
export const changePasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userOrIpKey,
  message: { success: false, message: 'Too many failed attempts. Please try again in 15 minutes.' },
});

/**
 * profileUpdateLimiter — applied to PATCH /customer-api/profile. Every call may
 * upload an image to Cloudinary (quota, bandwidth), so a signed-in user gets
 * 20 updates per hour (keyed by user id, falls back to IP).
 */
export const profileUpdateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userOrIpKey,
  message: { success: false, message: 'Too many profile updates. Please try again later.' },
});

/**
 * transactionLimiter — applied to POST /customer-api/transactions.
 * 30 requests per 1-minute window, keyed by the authenticated user id (falls
 * back to IP). Per-IP keys made a classroom demoing behind one public IP share
 * a single bucket (L-12).
 */
export const transactionLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userOrIpKey,
  message: { success: false, message: 'Transaction rate limit exceeded. Please slow down.' },
});

/**
 * stepUpLimiter — TEJAS D3, the security-check routes of a payment (view, verify, new code, cancel): 30 requests per
 * minute per user. Guessing is already capped at 3 wrong codes per payment; this only stops hammering.
 */
export const stepUpLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userOrIpKey,
  message: { success: false, message: 'Too many security-check requests. Please wait a minute.' },
});

/**
 * paymentControlLimiter — TEJAS D4, freezing / unfreezing payment methods: 30 changes per minute per user. Its own
 * limiter (not the profile one), so an emergency freeze is never blocked by earlier profile edits.
 */
export const paymentControlLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userOrIpKey,
  message: { success: false, message: 'Too many payment-control changes. Please wait a minute.' },
});

/**
 * payPinLimiter — TEJAS Pay-1, the UPI PIN routes (set / change / reset with the password / check balance): 10 per
 * minute per user. Wrong PINs are already capped at 3 before a lock; this also slows password guessing on the reset.
 */
export const payPinLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userOrIpKey,
  message: { success: false, message: 'Too many UPI PIN requests. Please wait a minute.' },
});

/**
 * payLookupLimiter — TEJAS Pay-1, "who is this UPI ID?" (GET /customer-api/pay/lookup): 60 per minute per user, so
 * the names behind UPI IDs cannot be collected in bulk.
 */
export const payLookupLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userOrIpKey,
  message: { success: false, message: 'Too many UPI ID lookups. Please wait a minute.' },
});

/**
 * simulationLimiter — applied to POST /admin-api/simulation/generate (A-08), AFTER validation so a malformed body
 * costs nothing. Each call runs up to 100 payments through the real pipeline, so an admin gets 10 per hour
 * (keyed by user id, falls back to IP).
 */
export const simulationLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userOrIpKey,
  message: { success: false, message: 'Simulation rate limit exceeded (10 per hour). Please try again later.' },
});
