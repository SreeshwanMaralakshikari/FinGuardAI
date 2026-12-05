// tests/env.js — runs before every test file (jest setupFiles).
// NODE_ENV=test → development-style cookies (SameSite=Lax, not Secure).
// TRUST_PROXY=1 → tests can give each simulated user its own client IP via
// X-Forwarded-For, so the per-IP auth rate limiter (10 / 15 min) applies per
// user exactly as in production instead of to the whole test file.
process.env.NODE_ENV = 'test';
process.env.TRUST_PROXY = '1';
process.env.JWT_SECRET ||= 'test_jwt_secret_at_least_32_characters_long';
process.env.FRONTEND_URL ||= 'http://localhost:3000';
process.env.ANALYST_INVITE_CODE = 'test-invite-code'; // L-11: ANALYST registration needs this code
// Phase 10: the suite never calls a real ML service. Tests that cover the ML path inject their own client
// (services/scoringService.setMlClientForTests) pointed at tests/helpers/fakeMlService.js.
process.env.ML_ENABLED = 'false';

// TEJAS step 2b: the laptop keeps its local test database in backend/.env (MONGO_URI_TEST). Read ONLY that key —
// never the rest of .env (MONGODB_URI, ML_ENABLED… must not reach the tests) — and only when it is not already set
// (CI sets its own). tests/setup.js still refuses any database whose name does not contain "test".
import { existsSync, readFileSync } from 'node:fs';
import { parse } from 'dotenv';

if (!process.env.MONGO_URI_TEST) {
  const envFile = new URL('../.env', import.meta.url);
  if (existsSync(envFile)) {
    const fromFile = parse(readFileSync(envFile)).MONGO_URI_TEST;
    if (fromFile) process.env.MONGO_URI_TEST = fromFile;
  }
}
