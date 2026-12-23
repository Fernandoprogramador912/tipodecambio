const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const {
  computeBrechaPct,
  computeBrechaMonto,
  parseCclQuote,
  buildBrechasPayload,
  trackBrechas,
  _resetBrechaSessionState,
  _injectBrechaSamples,
} = require('../src/services/brechaService');

describe('brechaService', () => {
  beforeEach(() => {
    _resetBrechaSessionState();
  });

  it('parsea cotización CCL de DolarApi', () => {
    const q = parseCclQuote({
      compra: 1754.9,
      venta: 1755.6,
      fechaActualizacion: '2026-12-23T16:05:00.000Z',
      nombre: 'Contado con liquidación',
    }, 'DolarApi.com');

    assert.equal(q.compra, 1754.9);
    assert.equal(q.venta, 1755.6);
    assert.equal(q.fuente, 'DolarApi.com');
    assert.match(q.nombre, /CCL/);
  });

  it('rechaza CCL inválido / vacío', () => {
    assert.equal(parseCclQuote(null, 'x'), null);
    assert.equal(parseCclQuote({}, 'x'), null);
    assert.equal(parseCclQuote({ compra: 'na', venta: 'na' }, 'x'), null);
  });

  it('calcula brecha % y monto vs mayorista', () => {
    assert.equal(computeBrechaPct(1100, 1000), 10);
    assert.equal(computeBrechaMonto(1100, 1000), 100);
    assert.equal(computeBrechaPct(null, 1000), null);
    assert.equal(computeBrechaPct(1100, 0), null);
  });

  it('arma payload de brechas con Δ sesión', () => {
    const first = buildBrechasPayload({
      mepCompra: 1100,
      cclCompra: 1200,
      mayoristaVenta: 1000,
      nowMs: 1_000_000,
    });
    assert.equal(first.mep.pct, 10);
    assert.equal(first.ccl.pct, 20);
    assert.equal(first.mep.deltaPct, 0);
    assert.equal(first.ccl.deltaPct, 0);
    assert.equal(first.mepVsCclPct, 9.09);

    const second = buildBrechasPayload({
      mepCompra: 1110,
      cclCompra: 1220,
      mayoristaVenta: 1000,
      nowMs: 1_000_000 + 60_000,
    });
    assert.equal(second.mep.pct, 11);
    assert.equal(second.ccl.pct, 22);
    assert.equal(second.mep.deltaPct, 1);
    assert.equal(second.ccl.deltaPct, 2);
    assert.equal(second.mep.openPct, 10);
  });

  it('detecta velocidad y aceleración intradiaria', () => {
    const t0 = Date.parse('2026-12-23T13:00:00Z');
    _injectBrechaSamples([
      { ts: t0, mep: 10, ccl: 20 },
      { ts: t0 + 60_000, mep: 10.2, ccl: 20.1 },
      { ts: t0 + 120_000, mep: 10.5, ccl: 20.3 },
      { ts: t0 + 180_000, mep: 11.0, ccl: 20.8 },
      { ts: t0 + 240_000, mep: 11.8, ccl: 21.5 },
      { ts: t0 + 300_000, mep: 13.0, ccl: 22.5 },
    ], { mep: 10, ccl: 20 });

    const dyn = trackBrechas(14.5, 24, t0 + 360_000);
    assert.ok(dyn.velocityMepPpPerMin != null);
    assert.ok(dyn.velocityMepPpPerMin > 0);
    assert.ok(dyn.accelMepPpPerMin2 != null);
    // Aceleración positiva: la ventana corta sube más rápido que la larga
    assert.ok(dyn.accelMepPpPerMin2 > 0);
    assert.equal(dyn.deltaBrechaMepPct, 4.5);
  });

  it('usa venta CCL si falta compra', () => {
    const p = buildBrechasPayload({
      mepCompra: 1100,
      cclCompra: null,
      cclVenta: 1200,
      mayoristaVenta: 1000,
      nowMs: 2_000_000,
    });
    assert.equal(p.ccl.pct, 20);
  });
});
