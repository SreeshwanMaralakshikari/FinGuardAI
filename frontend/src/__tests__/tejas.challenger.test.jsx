// TEJAS D5 step 2b-2 (frontend): the challenger note for analysts, the Model Insights sections for v2 and the
// watchlist hold, and the model card's v2 section (numbers checked against the ML service's own reports).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderApp, ok } from '../tests/utils.jsx';

vi.mock('../api/serverHealth.js', async (orig) => ({ ...(await orig()), waitForServer: vi.fn(), pingServer: vi.fn() }));
vi.mock('../api/axios.js', () => ({ default: { get: vi.fn(), post: vi.fn(), patch: vi.fn() } }));
import api from '../api/axios.js';
import MlExplanation from '../components/common/MlExplanation.jsx';
import ModelInsights from '../pages/admin/ModelInsights.jsx';
import ModelCard from '../pages/public/ModelCard.jsx';
import {
  MODEL, CHALLENGER, CHALLENGER_METRICS, CHALLENGER_SCENARIOS, CHALLENGER_PAYEE_IMPORTANCE,
} from '../components/modelcard/modelFacts.js';

beforeEach(() => { vi.clearAllMocks(); });

const mlFile = (rel) => {
  const path = resolve(process.cwd(), '..', 'ml-service', rel);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
};

const SCORING = {
  engine: 'ML', modelVersion: 'fg-xgb-1.1.0', mlScore: 3, ruleScore: 0,
  shapValues: [{ feature: 'amount', label: 'Payment amount', value: '₹500', shap: 0.2 }],
};
const CHALLENGER_OPINION = {
  modelVersion: 'fg-xgb-2.0.0', mlScore: 62, fraudProbability: 0.62,
  reasons: ['First payment to this payee', 'The payee is a new account', 'Amount is 8.0× the usual average', 'Fourth reason'],
  reasonFeatures: ['firstTimePayee', 'payeeAgeDays', 'amountToAvgRatio', 'amount'],
};

describe('MlExplanation: the challenger note (analysts)', () => {
  it('shows v2\'s score and its first three reasons, and says it does not decide', () => {
    render(<MlExplanation scoring={{ ...SCORING, challenger: CHALLENGER_OPINION }} />);
    const note = screen.getByTestId('ml-challenger');
    expect(note).toHaveTextContent('Challenger model fg-xgb-2.0.0 would give 62/100.');
    expect(note).toHaveTextContent('it does not decide');
    expect(note).toHaveTextContent('Its main reasons: First payment to this payee; The payee is a new account; Amount is 8.0× the usual average.');
    expect(note).not.toHaveTextContent('Fourth reason');
    // the bars still explain the deciding model
    expect(screen.getByText(/Scored by the ML model \(fg-xgb-1\.1\.0\): 3\/100/)).toBeInTheDocument();
  });

  it('no note without a challenger (customers never get one) or with a broken one', () => {
    const { rerender } = render(<MlExplanation scoring={SCORING} />);
    expect(screen.queryByTestId('ml-challenger')).toBeNull();
    rerender(<MlExplanation scoring={{ ...SCORING, challenger: { modelVersion: 'x' } }} />);
    expect(screen.queryByTestId('ml-challenger')).toBeNull();
    rerender(<MlExplanation scoring={{ ...SCORING, challenger: { ...CHALLENGER_OPINION, reasons: [] } }} />);
    expect(screen.getByTestId('ml-challenger')).not.toHaveTextContent('Its main reasons');
  });
});

const zero = () => ({ LOW: 0, MEDIUM: 0, HIGH: 0, CRITICAL: 0 });
const emptyMatrix = () => ({ LOW: zero(), MEDIUM: zero(), HIGH: zero(), CRITICAL: zero() });
const BASE = {
  windowDays: 30,
  since: '2026-11-05T00:00:00.000Z',
  bands: { mediumMin: 25, highMin: 50, criticalMin: 75 },
  engines: { ML: 4, RULES: 0, LEGACY: 0 },
  fallbacks: {},
  floorRaised: 1,
  agreement: { matrix: emptyMatrix(), total: 0, agree: 0, mlHigher: 0, rulesHigher: 0 },
  disagreements: [],
  influence: { payments: 0, features: [] },
  outcomes: { ML: { confirmed: 0, dismissed: 0 }, RULES: { confirmed: 0, dismissed: 0 }, LEGACY: { confirmed: 0, dismissed: 0 } },
  customerAnswers: { DISPUTED: { confirmed: 0, dismissed: 0 }, CONFIRMED: { confirmed: 0, dismissed: 0 }, NONE: { confirmed: 0, dismissed: 0 } },
};
const WITH_V2 = {
  ...BASE,
  challenger: {
    modelVersions: [{ modelVersion: 'fg-xgb-2.0.0', payments: 5 }],
    agreement: {
      real: { payments: 4, agree: 3, v2Higher: 1, v1Higher: 0, meanAbsDifference: 15.3, matrix: { ...emptyMatrix(), LOW: { ...zero(), LOW: 2 }, HIGH: { ...zero(), LOW: 1 }, CRITICAL: { ...zero(), CRITICAL: 1 } } },
      demo: { payments: 6, agree: 3, v2Higher: 3, v1Higher: 0, meanAbsDifference: 40, matrix: emptyMatrix() },
    },
    disagreements: [
      { id: 'a', publicId: 'TXN-2026-00010', amount: 9000, merchantName: 'New Friend', timestamp: '2026-12-04T10:00:00.000Z', status: 'APPROVED', riskLevel: 'LOW', demo: false, v1Score: 10, v2Score: 66, v1Band: 'LOW', v2Band: 'HIGH' },
      { id: 'b', publicId: 'TXN-2026-00011', amount: 500, merchantName: 'Sim Shop', timestamp: '2026-12-04T11:00:00.000Z', status: 'APPROVED', riskLevel: 'LOW', demo: true, v1Score: 5, v2Score: 70, v1Band: 'LOW', v2Band: 'HIGH' },
    ],
    outcomes: {
      real: { cases: 3, confirmedFraud: { total: 2, v1Flagged: 1, v2Flagged: 2 }, falseAlarm: { total: 1, v1Flagged: 1, v2Flagged: 0 } },
      demo: { cases: 0, confirmedFraud: { total: 0, v1Flagged: 0, v2Flagged: 0 }, falseAlarm: { total: 0, v1Flagged: 0, v2Flagged: 0 } },
    },
  },
  watchlistHold: {
    real: { payments: 4, raisedByHold: 3, held: 3, blocked: 1, approved: 0, confirmedFraud: 1, falseAlarm: 3 },
    demo: { payments: 9, raisedByHold: 9, held: 9, blocked: 0, approved: 0, confirmedFraud: 0, falseAlarm: 0 },
  },
};

describe('Model Insights: challenger and watchlist hold', () => {
  it('compares v1 and v2 on real payments, keeps demo payments apart, and lists disagreements', async () => {
    api.get.mockResolvedValue(ok(WITH_V2));
    renderApp(<ModelInsights />);
    const section = (await screen.findByRole('heading', { name: 'Challenger model (v2) vs current model (v1)' })).closest('section');
    expect(section).toHaveTextContent('fg-xgb-2.0.0 also looks at who receives the money');
    const matrix = within(section).getByRole('table', { name: /v2 risk band \(rows\) and v1 risk band/ });
    expect(within(within(matrix).getByRole('row', { name: /^HIGH/ })).getAllByRole('cell').map((c) => c.textContent)).toEqual(['1', '0', '0', '0']);
    expect(section).toHaveTextContent('Same band on 75 % of 4 real payments. v2 rated 1 higher and 0 lower; the scores differ by 15.3 points on average.');

    const outcomes = within(section).getByRole('table', { name: /Closed cases: which model alone would have flagged them \(score ≥ 50\)/ });
    expect(within(outcomes).getByRole('row', { name: /Fraud confirmed \(2\)/ })).toHaveTextContent('12');
    expect(within(outcomes).getByRole('row', { name: /False alarm \(1\)/ })).toHaveTextContent('10');
    expect(screen.getByTestId('challenger-demo')).toHaveTextContent('Demo generator payments, not counted above: 6 compared, 50 % in the same band.');

    const disagreements = within(section).getByRole('table', { name: 'Biggest disagreements between v1 and v2' });
    expect(within(disagreements).getByText('10 · LOW')).toBeInTheDocument();
    expect(within(disagreements).getByText('66 · HIGH')).toBeInTheDocument();
    expect(within(within(disagreements).getByText('TXN-2026-00011').closest('tr')).getByText('demo')).toBeInTheDocument();
    expect(within(within(disagreements).getByText('TXN-2026-00010').closest('tr')).queryByText('demo')).toBeNull();
  });

  it('reports what the watchlist hold did on real payments', async () => {
    api.get.mockResolvedValue(ok(WITH_V2));
    renderApp(<ModelInsights />);
    const section = (await screen.findByRole('heading', { name: 'Payee watchlist hold' })).closest('section');
    const value = (label) => within(section).getByText(label).nextElementSibling.textContent;
    expect(value('Payments to a listed payee')).toBe('4');
    expect(value('Held only because of the list')).toBe('3');
    expect(value('Held / blocked / approved')).toBe('3 / 1 / 0');
    expect(value('Closed: fraud / false alarm')).toBe('1 / 3');
    expect(screen.getByTestId('watchlist-demo')).toHaveTextContent('Demo generator payments, not counted above: 9. Of the real cases closed, 25 % were fraud.');
  });

  it('empty sections say so; an older backend without these fields shows neither section', async () => {
    const empty = {
      ...WITH_V2,
      challenger: { modelVersions: [], disagreements: [], agreement: { real: { ...WITH_V2.challenger.agreement.demo, payments: 0 }, demo: { ...WITH_V2.challenger.agreement.demo, payments: 0 } }, outcomes: WITH_V2.challenger.outcomes },
      watchlistHold: { real: { ...WITH_V2.watchlistHold.real, payments: 0, confirmedFraud: 0, falseAlarm: 0 }, demo: { ...WITH_V2.watchlistHold.demo, payments: 0 } },
    };
    api.get.mockResolvedValueOnce(ok(empty));
    const { unmount } = renderApp(<ModelInsights />);
    expect(await screen.findByText(/No real payment has a challenger score in this period yet/)).toBeInTheDocument();
    expect(screen.getByText('No real payment went to a watchlisted payee in this period.')).toBeInTheDocument();
    expect(screen.getByTestId('challenger-demo')).toHaveTextContent('0 compared. They follow');
    unmount();

    api.get.mockResolvedValueOnce(ok(BASE));
    renderApp(<ModelInsights />);
    await screen.findByRole('heading', { level: 1, name: 'Model insights' });
    expect(screen.queryByRole('heading', { name: /Challenger model/ })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Payee watchlist hold' })).toBeNull();
  });
});

describe('model card: the challenger section', () => {
  it('shows v1 next to v2, per fraud type, and says it does not decide', () => {
    renderApp(<ModelCard />);
    const section = screen.getByRole('heading', { level: 2, name: `Challenger model ${CHALLENGER.version} (being compared, not deciding)` }).closest('section');
    expect(section).toHaveTextContent('its score changes nothing');
    const table = within(section).getByRole('table', { name: 'Current model and challenger model on the same test set' });
    expect(within(table).getByRole('row', { name: /PR-AUC/ })).toHaveTextContent('0.7680.798');
    expect(within(table).getByRole('row', { name: /recall at HIGH/ })).toHaveTextContent('68 %71 %');
    expect(within(table).getByRole('row', { name: /Honest payments held or blocked/ })).toHaveTextContent('4747');
    expect(within(section).getByRole('list', { name: /current model then challenger/ })).toHaveTextContent('Social engineering (41 payments)2 % → 20 %');
    expect(section).toHaveTextContent('99.9 % of test payments in the same risk band');
    expect(section).toHaveTextContent('first payment to this payee and how new the payee is');
  });

  it('every challenger number matches the ML service\'s own reports (when the ml-service folder is present)', () => {
    const meta = mlFile('model/model_meta_v2.json');
    const metrics = mlFile('reports/metrics_v2.json');
    const cmp = mlFile('reports/model_comparison.json');
    if (!meta || !metrics || !cmp) return; // frontend checked out alone
    expect(CHALLENGER).toMatchObject({
      version: meta.modelVersion, trees: meta.bestIteration + 1, inputs: meta.contract.length, modelColumns: meta.modelColumns.length,
      sameRiskLevelShare: cmp.v1VsV2Agreement.sameRiskLevelShare,
    });
    expect(meta.trainedAt.startsWith(CHALLENGER.trainedAt)).toBe(true);
    const { ml } = metrics;
    expect(CHALLENGER_METRICS).toEqual({
      rocAuc: ml.rocAuc, prAuc: ml.prAuc, brier: ml.brier,
      high: { precision: ml.atHigh.precision, recall: ml.atHigh.recall, fp: ml.atHigh.fp },
      mediumFlaggedShare: ml.atMedium.flaggedShare,
    });
    expect(cmp.engines.v2.prAuc).toBe(ml.prAuc);
    expect(cmp.engines.v1.prAuc).toBe(mlFile('reports/metrics.json').ml.prAuc);
    expect(CHALLENGER_SCENARIOS).toHaveLength(Object.keys(cmp.perScenarioCaughtAtHigh.v2).length);
    for (const s of CHALLENGER_SCENARIOS) {
      expect(s.v1).toBe(cmp.perScenarioCaughtAtHigh.v1[s.key].caughtShare);
      expect(s.v2).toBe(cmp.perScenarioCaughtAtHigh.v2[s.key].caughtShare);
      expect(s.payments).toBe(cmp.perScenarioCaughtAtHigh.v2[s.key].payments);
    }
    for (const f of CHALLENGER_PAYEE_IMPORTANCE) expect(f.value).toBe(metrics.meanAbsShap[f.feature]);
    expect(MODEL.version).toBe(mlFile('model/model_meta.json').modelVersion); // v1 still deciding
  });
});
