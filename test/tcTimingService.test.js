const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  decideAction,
  computeRecommendationFromState,
  stateStats,
  dayTilt,
  marketTilt,
  pBearFromEstimate,
  pBearFromNews,
  WAIT_P,
  CLOSE_P,
  MIN_WAIT_GAIN,
  MAX_WAIT_COST,
} = require('../src/services/tcTimingService');

describe('tcTimingService thresholds', () => {
  it('umbrales simétricos (ESPERAR y CERRAR con evidencia parecida)', () => {
    assert.ok(WAIT_P > 0.5 && WAIT_P < 0.7);
    assert.ok(CLOSE_P < 0.5 && CLOSE_P > 0.3);
    assert.equal(+(WAIT_P + CLOSE_P).toFixed(2), 1); // simétricos alrededor de 0.5
    assert.equal(MIN_WAIT_GAIN, Math.abs(MAX_WAIT_COST));
  });

  it('decideAction: ESPERAR en escenario bajista intradiario claro', () => {
    assert.equal(decideAction(0.7, 0.4), 'esperar');
    assert.equal(decideAction(WAIT_P, MIN_WAIT_GAIN), 'esperar');
  });

  it('decideAction: CERRAR en escenario alcista / caro de esperar', () => {
    assert.equal(decideAction(0.3, -0.4), 'cerrar');
    assert.equal(decideAction(CLOSE_P, MAX_WAIT_COST), 'cerrar');
  });

  it('decideAction: indiferente en zona media (bullish, flat y bearish débiles)', () => {
    assert.equal(decideAction(0.5, 0.1), 'indiferente'); // flat
    assert.equal(decideAction(0.52, 0.2), 'indiferente'); // bearish débil
    assert.equal(decideAction(0.48, -0.2), 'indiferente'); // bullish débil
    assert.equal(decideAction(0.7, 0.1), 'indiferente'); // P alta pero ahorro chico
    assert.equal(decideAction(0.3, -0.1), 'indiferente'); // P baja pero costo chico
  });

  it('no dispara ESPERAR/CERRAR con umbrales viejos asimétricos intermedios', () => {
    // Antes: WAIT 0.6 + gain 0.5 era muy estricto; CLOSE 0.4 + cost -0.3 disparaba fácil.
    // Con umbrales nuevos, un caso "casi cerrar" del régimen viejo cae en indiferente o se equilibra.
    assert.equal(decideAction(0.42, -0.28), 'cerrar'); // aún claro
    assert.equal(decideAction(0.48, -0.22), 'indiferente');
    assert.equal(decideAction(0.58, 0.3), 'esperar');
  });
});

describe('tcTimingService tilts y estado', () => {
  it('pBearFromEstimate es simétrico alcista/bajista', () => {
    assert.equal(pBearFromEstimate({ todayBias: 'bajista', confidence: 70 }), 0.7);
    assert.ok(Math.abs(pBearFromEstimate({ todayBias: 'alcista', confidence: 70 }) - 0.3) < 1e-9);
    assert.equal(pBearFromEstimate({ todayBias: 'lateral', confidence: 70 }), 0.5);
  });

  it('pBearFromNews refleja newsScore', () => {
    assert.ok(pBearFromNews({ newsScore: -0.5 }) > 0.55);
    assert.ok(pBearFromNews({ newsScore: 0.5 }) < 0.45);
    assert.equal(pBearFromNews(null), null);
  });

  it('dayTilt está acotado y favorece ESPERAR si el día es bajista', () => {
    const t = dayTilt(0.8, 10 * 60 + 30);
    assert.ok(t > 0);
    assert.ok(Math.abs(t) <= 0.12);
    assert.ok(dayTilt(0.2, 10 * 60 + 30) < 0);
  });

  it('marketTilt: brecha/TNA subiendo favorece CERRAR (tilt negativo)', () => {
    const t = marketTilt({ brechaVelocityMep: 0.05, deltaTnaShort: 1 });
    assert.ok(t < 0);
    assert.equal(marketTilt({}), 0);
  });

  it('marketTilt no rompe con señales null/NaN', () => {
    assert.equal(marketTilt({ brechaVelocityMep: null, deltaTnaShort: undefined }), 0);
    assert.ok(Number.isFinite(marketTilt({ brechaVelocityMep: NaN })));
  });

  it('stateStats pondera días similares', () => {
    const samples = [
      { vsPrevPct: 0.1, lower: true, lateral: false, saving: 1, upRisk: 0.5, bestDrop: 1.2, minAt: '11:00', date: '2026-01-01' },
      { vsPrevPct: 0.12, lower: true, lateral: false, saving: 0.8, upRisk: 0.4, bestDrop: 1.0, minAt: '11:10', date: '2026-01-02' },
      { vsPrevPct: 1.5, lower: false, lateral: false, saving: -1, upRisk: 2, bestDrop: 0.1, minAt: '14:00', date: '2026-01-03' },
    ];
    const st = stateStats(samples, 0.11);
    assert.ok(st.pLower > 0.5);
    assert.ok(st.similar.n >= 2);
    assert.ok(st.saving > 0);
  });

  it('computeRecommendationFromState: escenario bajista → ESPERAR', () => {
    const st = {
      pLower: 0.62,
      saving: 0.5,
      scale: 0.6,
      upRisk: 0.8,
      similar: { n: 5, lower: 4, lateral: 1, dates: [] },
      total: 20,
    };
    const r = computeRecommendationFromState({ st, pDayBear: 0.65, artMin: 11 * 60 });
    assert.equal(r.action, 'esperar');
  });

  it('computeRecommendationFromState: escenario alcista → CERRAR', () => {
    const st = {
      pLower: 0.35,
      saving: -0.5,
      scale: 0.6,
      upRisk: 1.2,
      similar: { n: 5, lower: 1, lateral: 1, dates: [] },
      total: 20,
    };
    const r = computeRecommendationFromState({ st, pDayBear: 0.35, artMin: 11 * 60 });
    assert.equal(r.action, 'cerrar');
  });

  it('computeRecommendationFromState: flat → indiferente', () => {
    const st = {
      pLower: 0.5,
      saving: 0.05,
      scale: 0.4,
      upRisk: 0.6,
      similar: { n: 8, lower: 4, lateral: 3, dates: [] },
      total: 20,
    };
    const r = computeRecommendationFromState({ st, pDayBear: 0.5, artMin: 12 * 60 });
    assert.equal(r.action, 'indiferente');
  });
});
