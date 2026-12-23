const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const {
  parseContractExpiry,
  calendarDaysUntil,
  computeImpliedTna,
  trackDeltaTna,
  enrichContractWithTna,
  pickFuturePrice,
  _resetTnaSessionState,
} = require('../src/services/tnaService');

describe('tnaService', () => {
  beforeEach(() => {
    _resetTnaSessionState();
  });

  it('parsea vencimiento DLR al último día hábil del mes', () => {
    // DIC26 → 31/12/2026 es jueves
    const dic = parseContractExpiry('DLR/DIC26');
    assert.ok(dic);
    assert.equal(dic.toISOString().slice(0, 10), '2026-12-31');

    // MAY26 → 31/05/2026 es domingo → viernes 29
    const may = parseContractExpiry('DLR/MAY26');
    assert.equal(may.toISOString().slice(0, 10), '2026-05-29');
  });

  it('rechaza símbolos inválidos', () => {
    assert.equal(parseContractExpiry('FOO'), null);
    assert.equal(parseContractExpiry('DLR/XX26'), null);
    assert.equal(parseContractExpiry(null), null);
  });

  it('calcula TNA implícita simple anualizada', () => {
    // F=1100, S=1000, 365 días → ((1.1)-1)*(365/365)*100 = 10%
    const r = computeImpliedTna(1000, 1100, 365, '2027-12-31');
    assert.equal(r.tna, 10);
    assert.equal(r.daysToExpiry, 365);
    assert.equal(r.futurePrice, 1100);
  });

  it('maneja edge cases sin NaN/Infinity (0 días, spot 0, sin futuro)', () => {
    const zeroDays = computeImpliedTna(1000, 1100, 0);
    assert.equal(zeroDays.tna, null);
    assert.equal(zeroDays.reason, 'vencido_o_hoy');

    const negDays = computeImpliedTna(1000, 1100, -3);
    assert.equal(negDays.tna, null);

    const noSpot = computeImpliedTna(0, 1100, 30);
    assert.equal(noSpot.tna, null);
    assert.equal(noSpot.reason, 'sin_spot');

    const noFut = computeImpliedTna(1000, null, 30);
    assert.equal(noFut.tna, null);
    assert.equal(noFut.reason, 'sin_futuro');

    // Ningún resultado debe ser NaN/Infinity
    for (const r of [zeroDays, negDays, noSpot, noFut]) {
      assert.equal(Number.isFinite(r.tna) || r.tna === null, true);
    }
  });

  it('trackea ΔTNA vs baseline de sesión', () => {
    const a = trackDeltaTna('DLR/DIC26', 40);
    assert.equal(a.deltaTna, 0);
    assert.equal(a.baselineTna, 40);

    const b = trackDeltaTna('DLR/DIC26', 42.5);
    assert.equal(b.deltaTna, 2.5);
    assert.equal(b.deltaTnaShort, 2.5);
    assert.equal(b.baselineTna, 40);
  });

  it('elige precio de futuro: lastPrice → ask → bid', () => {
    assert.equal(pickFuturePrice({ lastPrice: 10, ask: 11, bid: 9 }), 10);
    assert.equal(pickFuturePrice({ lastPrice: null, ask: 11, bid: 9 }), 11);
    assert.equal(pickFuturePrice({ ask: null, bid: 9 }), 9);
    assert.equal(pickFuturePrice({}), null);
  });

  it('enriquece contrato con campos TNA sin romper campos existentes', () => {
    // Fijar "hoy" ART = 2026-01-15 → DIC26 = 2026-12-31 → 350 días
    const nowMs = Date.parse('2026-01-15T15:00:00Z') + 3 * 60 * 60 * 1000;
    const days = calendarDaysUntil(parseContractExpiry('DLR/DIC26'), nowMs);
    assert.equal(days, 350);

    const enriched = enrichContractWithTna(
      { symbol: 'DLR/DIC26', lastPrice: 1100, bid: 1099, ask: 1101 },
      1000,
      nowMs
    );

    assert.equal(enriched.symbol, 'DLR/DIC26');
    assert.equal(enriched.bid, 1099);
    assert.equal(enriched.ask, 1101);
    assert.equal(enriched.expiry, '2026-12-31');
    assert.equal(enriched.daysToExpiry, 350);
    assert.ok(enriched.tna != null);
    assert.equal(enriched.deltaTna, 0);
    assert.ok(Number.isFinite(enriched.tna));
  });
});
