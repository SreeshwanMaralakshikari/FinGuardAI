/**
 * @file services/modelInsightsService.js
 * @description R4-08: what the admin "Model insights" page shows about the ML model in real use, over the
 *   last `days` days (by payment time):
 *     • engines   — how payments were scored: ML / RULES / before Phase 10, why the rules had to take over,
 *                   and how often the policy floor raised a score;
 *     • agreement — ML risk band vs the rule engine's band for the same payments (4 × 4 counts, current bands);
 *     • disagreements — the ML-scored payments where the two engines differed most;
 *     • influence — mean |SHAP| per input over recent ML-scored payments (what the model leaned on live);
 *     • outcomes  — closed cases by engine: fraud confirmed (RESOLVED) vs false alarm (DISMISSED), and how the
 *                   customer's "Was this you?" answers matched the analyst's decision;
 *     • challenger — TEJAS step 2b: the challenger model v2 (+ payee signals) next to v1 on the same payments:
 *                   band agreement, the biggest disagreements, and on closed cases which model would have flagged
 *                   (score ≥ HIGH) the confirmed fraud and the false alarms;
 *     • watchlistHold — payments to a watchlisted payee: how they were decided and how their cases ended (the
 *                   live answer to the open question about the hold, TEJAS step 2b).
 *     • stepUp — TEJAS D3: how the security checks of MEDIUM payments ended, and how the cases of the failed ones
 *                   were closed.
 *     • paymentControls — TEJAS D4: customers' frozen payment methods now, and freezes / unfreezes / refused
 *                   payments in the window (real customers only; the demo generator never freezes).
 *   challenger, watchlistHold and stepUp are split into REAL payments and DEMO payments (isSimulated, from the admin
 *   generator): the generator follows the same simulated behaviour model v2 was trained on, so only real traffic
 *   says whether v2 or the hold work.
 *   Only simple queries and $group stages are used (no $lookup / $abs / $ifNull), so the page also works on the
 *   MongoDB stand-in used by the tests; the arithmetic is done here, on small result sets.
 */
import TransactionModel from '../models/TransactionModel.js';
import FraudCaseModel from '../models/FraudCaseModel.js';
import SystemConfigModel from '../models/SystemConfigModel.js';
import UserModel from '../models/UserModel.js';
import AuditLogModel from '../models/AuditLogModel.js';
import { resolveThresholds, riskLevelForScore } from './fraudDetectionService.js';
import { RISK_LEVELS, PAYMENT_METHODS } from '../utils/enums.js';

export const DEFAULT_INSIGHT_DAYS = 30;
const SAMPLE_LIMIT = 500;      // recent ML-scored payments used for influence and disagreements
const DISAGREEMENT_LIMIT = 10;
const ORIGINS = ['real', 'demo'];
const originOf = (isSimulated) => (isSimulated === true ? 'demo' : 'real');

const zeroMatrix = () => Object.fromEntries(RISK_LEVELS.map((ml) => [ml, Object.fromEntries(RISK_LEVELS.map((r) => [r, 0]))]));

/** The model's own score of an ML-scored payment (older ML payments have no mlScore: no floor existed then). */
export const modelScoreOf = (t) => t.scoring?.mlScore ?? t.fraudScore;

/**
 * Band agreement between the model and the rules. `rows`: [{ ml, rule, count }].
 * @returns {{ matrix: object, total: number, agree: number, mlHigher: number, rulesHigher: number }}
 */
export const bandAgreement = (rows, bands) => {
  const order = (level) => RISK_LEVELS.indexOf(level);
  const matrix = zeroMatrix();
  let total = 0; let agree = 0; let mlHigher = 0; let rulesHigher = 0;
  for (const { ml, rule, count } of rows) {
    if (!Number.isFinite(ml) || !Number.isFinite(rule)) continue;
    const a = riskLevelForScore(ml, bands);
    const b = riskLevelForScore(rule, bands);
    matrix[a][b] += count;
    total += count;
    if (a === b) agree += count;
    else if (order(a) > order(b)) mlHigher += count;
    else rulesHigher += count;
  }
  return { matrix, total, agree, mlHigher, rulesHigher };
};

/** Mean |SHAP| per feature over the given transactions' stored SHAP values, strongest first. */
export const meanAbsShap = (transactions) => {
  const sums = new Map();
  let n = 0;
  for (const t of transactions) {
    const values = t.scoring?.shapValues;
    if (!Array.isArray(values) || values.length === 0) continue;
    n += 1;
    for (const { feature, label, shap } of values) {
      const entry = sums.get(feature) ?? { feature, label, total: 0 };
      entry.total += Math.abs(Number(shap) || 0);
      sums.set(feature, entry);
    }
  }
  return {
    payments: n,
    features: [...sums.values()]
      .map(({ feature, label, total }) => ({ feature, label, meanAbsShap: Math.round((total / n) * 10000) / 10000 }))
      .sort((a, b) => b.meanAbsShap - a.meanAbsShap),
  };
};

/**
 * TEJAS step 2b: v1 vs v2 band agreement per origin. `rows`: [{ v1, v2, isSimulated, count }].
 * @returns {{ real: object, demo: object }} each { payments, agree, v2Higher, v1Higher, matrix (v2 rows × v1 columns),
 *          meanAbsDifference }
 */
export const challengerAgreement = (rows, bands) => {
  const out = {};
  for (const origin of ORIGINS) {
    const mine = rows.filter((r) => originOf(r.isSimulated) === origin && Number.isFinite(r.v1) && Number.isFinite(r.v2));
    const { matrix, total, agree, mlHigher, rulesHigher } = bandAgreement(mine.map(({ v1, v2, count }) => ({ ml: v2, rule: v1, count })), bands);
    const diff = mine.reduce((sum, { v1, v2, count }) => sum + Math.abs(v2 - v1) * count, 0);
    out[origin] = {
      payments: total, agree, v2Higher: mlHigher, v1Higher: rulesHigher, matrix,
      meanAbsDifference: total ? Math.round((diff / total) * 10) / 10 : null,
    };
  }
  return out;
};

/**
 * TEJAS step 2b: closed cases on payments that both models scored — would each model alone have flagged them
 * (own score ≥ HIGH)? Only HIGH+ payments get cases, so this compares the models on what v1's decision let
 * analysts see, not on all fraud.
 * @param {Array<{ status: string, tx: object }>} cases
 */
export const challengerOutcomes = (cases, bands) => {
  const empty = () => ({
    cases: 0,
    confirmedFraud: { total: 0, v1Flagged: 0, v2Flagged: 0 },
    falseAlarm: { total: 0, v1Flagged: 0, v2Flagged: 0 },
  });
  const out = { real: empty(), demo: empty() };
  for (const { status, tx } of cases) {
    const v1 = tx?.scoring?.mlScore;
    const v2 = tx?.scoring?.challenger?.mlScore;
    if (!Number.isFinite(v1) || !Number.isFinite(v2)) continue;
    const bucket = out[originOf(tx.isSimulated)];
    const kind = status === 'RESOLVED' ? bucket.confirmedFraud : bucket.falseAlarm;
    bucket.cases += 1;
    kind.total += 1;
    if (v1 >= bands.highMin) kind.v1Flagged += 1;
    if (v2 >= bands.highMin) kind.v2Flagged += 1;
  }
  return out;
};

/**
 * TEJAS step 2b: payments to a watchlisted payee. `rows`: [{ isSimulated, status, hold, count }];
 * `cases`: closed cases [{ status, tx }].
 */
export const watchlistHoldSummary = (rows, cases) => {
  const empty = () => ({
    payments: 0, raisedByHold: 0, held: 0, blocked: 0, approved: 0, confirmedFraud: 0, falseAlarm: 0,
  });
  const out = { real: empty(), demo: empty() };
  for (const { isSimulated, status, hold, count } of rows) {
    const b = out[originOf(isSimulated)];
    b.payments += count;
    if (hold === true) b.raisedByHold += count;
    if (status === 'HELD') b.held += count;
    else if (status === 'BLOCKED') b.blocked += count;
    else if (status === 'APPROVED') b.approved += count;
  }
  for (const { status, tx } of cases) {
    if (tx?.payeeSignals?.watchlisted !== true) continue;
    const b = out[originOf(tx.isSimulated)];
    if (status === 'RESOLVED') b.confirmedFraud += 1;
    else b.falseAlarm += 1;
  }
  return out;
};

/**
 * TEJAS D3: how the security checks of MEDIUM payments ended. `rows`: [{ isSimulated, status, outcome, count }]
 * (outcome missing = still waiting); `cases`: closed cases [{ status, tx }] — a failed check is raised to HIGH, so
 * analysts close it like any held payment, which shows whether the people who failed were really fraudsters.
 */
export const stepUpSummary = (rows, cases) => {
  const empty = () => ({
    checks: 0, waiting: 0, verified: 0, failed: 0, expired: 0, cancelled: 0,
    failedConfirmedFraud: 0, failedFalseAlarm: 0,
  });
  const out = { real: empty(), demo: empty() };
  const field = { VERIFIED: 'verified', FAILED: 'failed', EXPIRED: 'expired', CANCELLED: 'cancelled' };
  for (const { isSimulated, outcome, count } of rows) {
    const b = out[originOf(isSimulated)];
    b.checks += count;
    if (field[outcome]) b[field[outcome]] += count;
    else b.waiting += count;
  }
  for (const { status, tx } of cases) {
    if (tx?.stepUp?.escalated !== true) continue;
    const b = out[originOf(tx.isSimulated)];
    if (status === 'RESOLVED') b.failedConfirmedFraud += 1;
    else b.failedFalseAlarm += 1;
  }
  return out;
};

/**
 * TEJAS D4: the customers' payment-method freezes. `frozenRows`: [{ method, count }] of real customers' current
 * freezes; `customers`: how many real customers have at least one; `auditRows`: [{ action, count }] in the window.
 */
export const paymentControlSummary = (frozenRows, customers, auditRows) => {
  const frozenNow = Object.fromEntries(PAYMENT_METHODS.map((m) => [m, 0]));
  for (const { method, count } of frozenRows) if (method in frozenNow) frozenNow[method] += count;
  const of = (action) => auditRows.find((r) => r.action === action)?.count ?? 0;
  return {
    customersWithFreeze: customers,
    frozenNow,
    inWindow: { frozen: of('PAYMENT_METHOD_FROZEN'), unfrozen: of('PAYMENT_METHOD_UNFROZEN'), refused: of('PAYMENT_REFUSED_FROZEN') },
  };
};

/**
 * @param {{ days?: number, now?: Date }} [options]
 */
export const getModelInsights = async ({ days = DEFAULT_INSIGHT_DAYS, now = new Date() } = {}) => {
  const since = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  const config = await SystemConfigModel.findOne({ singleton: 'system' }).lean();
  const bands = resolveThresholds(config).scoreThresholds;
  const inWindow = { timestamp: { $gte: since } };
  const mlInWindow = { ...inWindow, 'scoring.engine': 'ML' };

  const withChallenger = { ...mlInWindow, 'scoring.challenger.mlScore': { $exists: true } };
  const [
    engineRows, fallbackRows, floorCount, pairRows, sample, closedCases,
    challengerRows, challengerVersions, challengerSample, watchRows, stepUpRows, freezeRows, freezeAudit,
  ] = await Promise.all([
    TransactionModel.aggregate([{ $match: inWindow }, { $group: { _id: '$scoring.engine', count: { $sum: 1 } } }]),
    TransactionModel.aggregate([
      { $match: { ...inWindow, 'scoring.engine': 'RULES', 'scoring.fallbackReason': { $exists: true } } },
      { $group: { _id: '$scoring.fallbackReason', count: { $sum: 1 } } },
    ]),
    TransactionModel.countDocuments({ ...mlInWindow, 'scoring.ruleFloor': true }),
    TransactionModel.aggregate([
      { $match: mlInWindow },
      { $group: { _id: { ml: '$scoring.mlScore', final: '$fraudScore', rule: '$scoring.ruleScore' }, count: { $sum: 1 } } },
    ]),
    TransactionModel.find(mlInWindow)
      .select('publicId amount merchantName riskLevel fraudScore status timestamp scoring.mlScore scoring.ruleScore scoring.ruleFloor scoring.shapValues')
      .sort({ timestamp: -1, _id: -1 })
      .limit(SAMPLE_LIMIT)
      .lean(),
    FraudCaseModel.find({ status: { $in: ['RESOLVED', 'DISMISSED'] }, resolvedAt: { $gte: since } })
      .select('status transactionId')
      .lean(),
    // TEJAS step 2b
    TransactionModel.aggregate([
      { $match: withChallenger },
      { $group: { _id: { v1: '$scoring.mlScore', v2: '$scoring.challenger.mlScore', sim: '$isSimulated' }, count: { $sum: 1 } } },
    ]),
    TransactionModel.aggregate([
      { $match: withChallenger },
      { $group: { _id: '$scoring.challenger.modelVersion', count: { $sum: 1 } } },
    ]),
    TransactionModel.find(withChallenger)
      .select('publicId amount merchantName riskLevel fraudScore status timestamp isSimulated scoring.mlScore scoring.challenger.mlScore')
      .sort({ timestamp: -1, _id: -1 })
      .limit(SAMPLE_LIMIT)
      .lean(),
    TransactionModel.aggregate([
      { $match: { ...inWindow, 'payeeSignals.watchlisted': true } },
      { $group: { _id: { sim: '$isSimulated', status: '$status', hold: '$scoring.watchlistHold' }, count: { $sum: 1 } } },
    ]),
    TransactionModel.aggregate([ // TEJAS D3
      { $match: { ...inWindow, 'stepUp.method': { $exists: true } } },
      { $group: { _id: { sim: '$isSimulated', outcome: '$stepUp.outcome' }, count: { $sum: 1 } } },
    ]),
    UserModel.aggregate([ // TEJAS D4: current freezes of real customers
      { $match: { role: 'CUSTOMER', isSimulated: { $ne: true }, 'paymentFreezes.0': { $exists: true } } },
      { $project: { methods: '$paymentFreezes.method' } },
      { $unwind: '$methods' },
      { $group: { _id: '$methods', count: { $sum: 1 }, users: { $addToSet: '$_id' } } },
    ]),
    AuditLogModel.aggregate([ // TEJAS D4: freezes, unfreezes and refused payments in the window
      { $match: { action: { $in: ['PAYMENT_METHOD_FROZEN', 'PAYMENT_METHOD_UNFROZEN', 'PAYMENT_REFUSED_FROZEN'] }, timestamp: { $gte: since } } },
      { $group: { _id: '$action', count: { $sum: 1 } } },
    ]),
  ]);

  const engines = { ML: 0, RULES: 0, LEGACY: 0 };
  for (const { _id, count } of engineRows) engines[_id ?? 'LEGACY'] = (engines[_id ?? 'LEGACY'] ?? 0) + count;
  const fallbacks = Object.fromEntries(fallbackRows.map(({ _id, count }) => [_id, count]));

  const agreement = bandAgreement(
    pairRows.map(({ _id, count }) => ({ ml: _id.ml ?? _id.final, rule: _id.rule, count })),
    bands,
  );

  const disagreements = sample
    .map((t) => {
      const ml = modelScoreOf(t);
      const rule = t.scoring?.ruleScore;
      return {
        id: t._id,
        publicId: t.publicId,
        amount: t.amount,
        merchantName: t.merchantName,
        timestamp: t.timestamp,
        status: t.status,
        riskLevel: t.riskLevel,
        fraudScore: t.fraudScore,
        mlScore: ml,
        ruleScore: rule,
        ruleFloor: Boolean(t.scoring?.ruleFloor),
        mlBand: riskLevelForScore(ml, bands),
        ruleBand: Number.isFinite(rule) ? riskLevelForScore(rule, bands) : null,
      };
    })
    .filter((d) => d.ruleBand && d.mlBand !== d.ruleBand)
    .sort((a, b) => Math.abs(b.mlScore - b.ruleScore) - Math.abs(a.mlScore - a.ruleScore))
    .slice(0, DISAGREEMENT_LIMIT);

  // Outcomes of closed cases, by the engine that scored the payment, and against the customer's answer.
  const txIds = closedCases.map((c) => c.transactionId).filter(Boolean);
  const caseTx = txIds.length
    ? await TransactionModel.find({ _id: { $in: txIds } })
      .select('scoring.engine customerResponse.answer isSimulated scoring.mlScore scoring.challenger.mlScore payeeSignals.watchlisted stepUp.escalated')
      .lean()
    : [];
  const byId = new Map(caseTx.map((t) => [String(t._id), t]));
  const outcomes = { ML: { confirmed: 0, dismissed: 0 }, RULES: { confirmed: 0, dismissed: 0 }, LEGACY: { confirmed: 0, dismissed: 0 } };
  const answers = { DISPUTED: { confirmed: 0, dismissed: 0 }, CONFIRMED: { confirmed: 0, dismissed: 0 }, NONE: { confirmed: 0, dismissed: 0 } };
  for (const c of closedCases) {
    const t = byId.get(String(c.transactionId));
    const key = c.status === 'RESOLVED' ? 'confirmed' : 'dismissed';
    outcomes[t?.scoring?.engine ?? 'LEGACY'][key] += 1;
    answers[t?.customerResponse?.answer ?? 'NONE'][key] += 1;
  }

  // TEJAS step 2b: the challenger model and the watchlist hold, real and demo payments apart
  const casesWithTx = closedCases.map((c) => ({ status: c.status, tx: byId.get(String(c.transactionId)) }));
  const challengerDisagreements = challengerSample
    .map((t) => ({
      id: t._id,
      publicId: t.publicId,
      amount: t.amount,
      merchantName: t.merchantName,
      timestamp: t.timestamp,
      status: t.status,
      riskLevel: t.riskLevel,
      demo: t.isSimulated === true,
      v1Score: t.scoring.mlScore,
      v2Score: t.scoring.challenger.mlScore,
      v1Band: riskLevelForScore(t.scoring.mlScore, bands),
      v2Band: riskLevelForScore(t.scoring.challenger.mlScore, bands),
    }))
    .filter((d) => d.v1Band !== d.v2Band)
    .sort((a, b) => Number(a.demo) - Number(b.demo) || Math.abs(b.v2Score - b.v1Score) - Math.abs(a.v2Score - a.v1Score))
    .slice(0, DISAGREEMENT_LIMIT);
  const challenger = {
    modelVersions: challengerVersions
      .filter(({ _id }) => _id)
      .map(({ _id, count }) => ({ modelVersion: _id, payments: count }))
      .sort((a, b) => b.payments - a.payments),
    agreement: challengerAgreement(
      challengerRows.map(({ _id, count }) => ({ v1: _id.v1, v2: _id.v2, isSimulated: _id.sim, count })),
      bands,
    ),
    disagreements: challengerDisagreements,
    outcomes: challengerOutcomes(casesWithTx, bands),
  };
  const watchlistHold = watchlistHoldSummary(
    watchRows.map(({ _id, count }) => ({ isSimulated: _id.sim, status: _id.status, hold: _id.hold, count })),
    casesWithTx,
  );
  const paymentControls = paymentControlSummary(
    freezeRows.map(({ _id, count }) => ({ method: _id, count })),
    new Set(freezeRows.flatMap(({ users }) => users.map(String))).size,
    freezeAudit.map(({ _id, count }) => ({ action: _id, count })),
  );
  const stepUp = stepUpSummary(
    stepUpRows.map(({ _id, count }) => ({ isSimulated: _id.sim, outcome: _id.outcome, count })),
    casesWithTx,
  );

  return {
    windowDays: days,
    since,
    bands,
    engines,
    fallbacks,
    floorRaised: floorCount,
    agreement,
    disagreements,
    influence: meanAbsShap(sample),
    outcomes,
    customerAnswers: answers,
    challenger,
    watchlistHold,
    stepUp,
    paymentControls,
  };
};
