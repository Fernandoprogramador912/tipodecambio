const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  DIRECTION_LATERAL_PCT,
  DIRECTION_REF,
  classifyDirection,
  verdict,
  packBiasBucket,
  tallyScores,
} = require('../src/services/directionUtils');

describe('directionUtils', () => {
  it('usa referencia canónica prev_close y banda lateral 0.1%', () => {
    assert.equal(DIRECTION_REF, 'prev_close');
    assert.equal(DIRECTION_LATERAL_PCT, 0.1);
  });

  it('clasifica alcista / bajista / lateral vs cierre anterior', () => {
    assert.deepEqual(classifyDirection(1000, 1002), { direction: 'alcista', pct: 0.2 });
    assert.deepEqual(classifyDirection(1000, 998), { direction: 'bajista', pct: -0.2 });
    assert.equal(classifyDirection(1000, 1000.5).direction, 'lateral'); // 0.05% < 0.1%
    assert.equal(classifyDirection(1000, 999.5).direction, 'lateral');
    assert.equal(classifyDirection(null, 1000).direction, null);
    assert.equal(classifyDirection(0, 1000).direction, null);
  });

  it('veredicto hard vs soft (parcial)', () => {
    assert.equal(verdict('alcista', 'alcista'), 'acierto');
    assert.equal(verdict('bajista', 'alcista'), 'error');
    assert.equal(verdict('lateral', 'alcista'), 'parcial');
    assert.equal(verdict('bajista', 'lateral'), 'parcial');
    assert.equal(verdict('alcista', null), 'pendiente');
  });

  it('packBiasBucket expone hardHitPct y softHitPct', () => {
    const bucket = packBiasBucket([
      { verdict: 'acierto', changePct: 0.2 },
      { verdict: 'parcial', changePct: 0.05 },
      { verdict: 'error', changePct: -0.2 },
      { verdict: 'acierto', changePct: 0.3 },
    ]);
    assert.equal(bucket.n, 4);
    assert.equal(bucket.acierto, 2);
    assert.equal(bucket.parcial, 1);
    assert.equal(bucket.error, 1);
    assert.equal(bucket.hardHitPct, 50); // 2/4
    assert.equal(bucket.softHitPct, 63); // (2+0.5)/4 = 62.5 → 63
    assert.equal(bucket.hitPct, bucket.softHitPct);
  });

  it('tallyScores incluye hard/soft y breakdown por bias', () => {
    const rows = [
      { todayBias: 'bajista', score: { today: { verdict: 'error', changePct: 0.2 }, nextDays: { verdict: 'pendiente' } } },
      { todayBias: 'bajista', score: { today: { verdict: 'parcial', changePct: 0.05 }, nextDays: { verdict: 'acierto' } } },
      { todayBias: 'alcista', score: { today: { verdict: 'acierto', changePct: 0.3 }, nextDays: { verdict: 'error' } } },
      { todayBias: 'lateral', score: { today: { verdict: 'pendiente' }, nextDays: { verdict: 'pendiente' } } },
    ];
    const st = tallyScores(rows);
    assert.equal(st.today.acierto, 1);
    assert.equal(st.today.parcial, 1);
    assert.equal(st.today.error, 1);
    assert.equal(st.todayEvaluated, 3);
    assert.equal(st.todayHardPct, 33); // 1/3
    assert.equal(st.todaySoftPct, 50); // (1+0.5)/3
    assert.equal(st.todayPct, st.todaySoftPct);
    assert.equal(st.byBias.bajista.n, 2);
    assert.equal(st.byBias.bajista.hardHitPct, 0);
    assert.equal(st.byBias.alcista.hardHitPct, 100);
    assert.equal(st.directionRef, 'prev_close');
  });

  it('open→close vs prevClose no se mezclan: misma banda, distinta referencia', () => {
    // Día que abre abajo y cierra cerca del prev: open→close alcista, vs prev lateral
    const prev = 1000;
    const open = 997;
    const close = 1000.5;
    const vsPrev = classifyDirection(prev, close);
    const vsOpen = classifyDirection(open, close);
    assert.equal(vsPrev.direction, 'lateral');
    assert.equal(vsOpen.direction, 'alcista');
  });
});
