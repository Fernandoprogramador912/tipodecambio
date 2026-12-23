const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  applyEstimateGuardrails,
  classifyMove,
  verdict,
  packBiasBucket,
  tally,
} = require('../src/services/tcOutlookService');
const { classifyDirection } = require('../src/services/directionUtils');

describe('outlook guardrails y scoring unificado', () => {
  it('classifyMove coincide con directionUtils (prev_close)', () => {
    const a = classifyMove(1620, 1625);
    const b = classifyDirection(1620, 1625);
    assert.equal(a.bias, b.direction);
    assert.equal(a.pct, b.pct);
  });

  it('suaviza bajista sin newsScore fuerte', () => {
    const out = applyEstimateGuardrails(
      { todayBias: 'bajista', confidence: 75, nextDays: { bias: 'bajista', text: 'x' } },
      {
        morningNews: { newsScore: -0.1 },
        newsCalibration: { whenNewsBajista: { n: 8, hardHitPct: 25 } },
        estimateTrack: [
          { predicted: 'bajista', verdict: 'error' },
          { predicted: 'bajista', verdict: 'error' },
        ],
      }
    );
    assert.equal(out.todayBias, 'lateral');
    assert.ok(out.guardrails?.includes('bajista_sin_señal_fuerte'));
    assert.ok(out.confidence <= 58);
  });

  it('conserva bajista con newsScore ≤ -0.35 y sin racha de fallos', () => {
    const out = applyEstimateGuardrails(
      { todayBias: 'bajista', confidence: 70, nextDays: { bias: 'lateral' } },
      {
        morningNews: { newsScore: -0.5 },
        newsCalibration: { whenNewsBajista: { n: 8, hardHitPct: 50 } },
        estimateTrack: [],
      }
    );
    assert.equal(out.todayBias, 'bajista');
    assert.equal(out.guardrails, undefined);
  });

  it('suaviza alcista si calibración empírica es pobre y newsScore débil', () => {
    const out = applyEstimateGuardrails(
      { todayBias: 'alcista', confidence: 72, nextDays: { bias: 'alcista' } },
      {
        morningNews: { newsScore: 0.2 },
        newsCalibration: { whenNewsAlcista: { n: 16, hardHitPct: 30 } },
        estimateTrack: [
          { predicted: 'alcista', verdict: 'error' },
          { predicted: 'alcista', verdict: 'parcial' },
        ],
      }
    );
    assert.equal(out.todayBias, 'lateral');
    assert.ok(out.guardrails?.includes('alcista_calibracion_baja'));
  });

  it('tally reexportado incluye hard/soft y byBias balanceable', () => {
    const scored = [
      { todayBias: 'alcista', score: { today: { verdict: 'acierto' }, nextDays: { verdict: 'parcial' } } },
      { todayBias: 'bajista', score: { today: { verdict: 'error' }, nextDays: { verdict: 'error' } } },
      { todayBias: 'lateral', score: { today: { verdict: 'parcial' }, nextDays: { verdict: 'acierto' } } },
      { todayBias: 'alcista', score: { today: { verdict: 'parcial' }, nextDays: { verdict: 'pendiente' } } },
      { todayBias: 'bajista', score: { today: { verdict: 'acierto' }, nextDays: { verdict: 'parcial' } } },
      { todayBias: 'lateral', score: { today: { verdict: 'acierto' }, nextDays: { verdict: 'acierto' } } },
    ];
    const st = tally(scored);
    assert.equal(st.byBias.alcista.n, 2);
    assert.equal(st.byBias.bajista.n, 2);
    assert.equal(st.byBias.lateral.n, 2);
    assert.ok(st.todayHardPct != null);
    assert.ok(st.todaySoftPct != null);
    assert.ok(st.todaySoftPct >= st.todayHardPct);
  });

  it('packBiasBucket y verdict siguen consistentes vía outlook', () => {
    assert.equal(verdict('bajista', 'alcista'), 'error');
    const b = packBiasBucket([
      { verdict: 'acierto' },
      { verdict: 'error' },
    ]);
    assert.equal(b.hardHitPct, 50);
    assert.equal(b.softHitPct, 50);
  });
});
