/**
 * Brechas MEP/CCL vs Mayorista + aceleración intradiaria.
 *
 * Persistencia: solo memoria de proceso (no escribe columnas tipadas en Supabase).
 * Compatible con Render (proceso largo) y Vercel (estado por invocación / warm).
 */

const SAMPLE_LIMIT = 36; // ~6 min si refresca cada 10s
const VELOCITY_WINDOW_MS = 3 * 60 * 1000; // ~3 min
const ACCEL_WINDOW_MS = 6 * 60 * 1000; // ~6 min

/** @type {{ sessionDate: string|null, open: { mep: number|null, ccl: number|null }, samples: Array<{ ts: number, mep: number|null, ccl: number|null }> }} */
let session = {
  sessionDate: null,
  open: { mep: null, ccl: null },
  samples: [],
};

function artNow(nowMs = Date.now()) {
  return new Date(nowMs - 3 * 60 * 60 * 1000);
}

function sessionDateART(nowMs = Date.now()) {
  return artNow(nowMs).toISOString().slice(0, 10);
}

function round2(n) {
  return n == null || !Number.isFinite(n) ? null : +n.toFixed(2);
}

function round4(n) {
  return n == null || !Number.isFinite(n) ? null : +n.toFixed(4);
}

function toPositiveNumber(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Brecha % = (dólar_financiero − mayorista) / mayorista * 100
 * Usa compra del financiero (MEP/CCL) vs venta mayorista (mismo criterio del spread actual).
 */
function computeBrechaPct(financialPrice, mayoristaVenta) {
  const f = toPositiveNumber(financialPrice);
  const m = toPositiveNumber(mayoristaVenta);
  if (f == null || m == null || m <= 0) return null;
  return round2(((f - m) / m) * 100);
}

function computeBrechaMonto(financialPrice, mayoristaVenta) {
  const f = toPositiveNumber(financialPrice);
  const m = toPositiveNumber(mayoristaVenta);
  if (f == null || m == null) return null;
  return round2(f - m);
}

function ensureSession(nowMs = Date.now()) {
  const day = sessionDateART(nowMs);
  if (session.sessionDate !== day) {
    session = {
      sessionDate: day,
      open: { mep: null, ccl: null },
      samples: [],
    };
  }
  return session;
}

function slopePerMinute(samples, key, nowMs, windowMs) {
  const cutoff = nowMs - windowMs;
  const pts = samples.filter(s => s.ts >= cutoff && s[key] != null && Number.isFinite(s[key]));
  if (pts.length < 2) return null;
  const first = pts[0];
  const last = pts[pts.length - 1];
  const dtMin = (last.ts - first.ts) / 60000;
  if (dtMin <= 0) return null;
  return (last[key] - first[key]) / dtMin;
}

/**
 * Aceleración ≈ cambio de velocidad reciente (pp/min²):
 * slope(ventana corta) − slope(ventana previa / más larga).
 */
function acceleration(samples, key, nowMs) {
  const recent = slopePerMinute(samples, key, nowMs, VELOCITY_WINDOW_MS);
  const longer = slopePerMinute(samples, key, nowMs, ACCEL_WINDOW_MS);
  if (recent == null || longer == null) return null;
  return round4(recent - longer);
}

function trackBrechas(brechaMepPct, brechaCclPct, nowMs = Date.now()) {
  const st = ensureSession(nowMs);

  if (brechaMepPct != null && st.open.mep == null) st.open.mep = brechaMepPct;
  if (brechaCclPct != null && st.open.ccl == null) st.open.ccl = brechaCclPct;

  st.samples.push({
    ts: nowMs,
    mep: brechaMepPct,
    ccl: brechaCclPct,
  });
  if (st.samples.length > SAMPLE_LIMIT) {
    st.samples.splice(0, st.samples.length - SAMPLE_LIMIT);
  }

  const deltaMep = st.open.mep != null && brechaMepPct != null
    ? round2(brechaMepPct - st.open.mep)
    : null;
  const deltaCcl = st.open.ccl != null && brechaCclPct != null
    ? round2(brechaCclPct - st.open.ccl)
    : null;

  const velocityMep = round4(slopePerMinute(st.samples, 'mep', nowMs, VELOCITY_WINDOW_MS));
  const velocityCcl = round4(slopePerMinute(st.samples, 'ccl', nowMs, VELOCITY_WINDOW_MS));
  const accelMep = acceleration(st.samples, 'mep', nowMs);
  const accelCcl = acceleration(st.samples, 'ccl', nowMs);

  return {
    sessionDate: st.sessionDate,
    openBrechaMepPct: st.open.mep,
    openBrechaCclPct: st.open.ccl,
    deltaBrechaMepPct: deltaMep,
    deltaBrechaCclPct: deltaCcl,
    velocityMepPpPerMin: velocityMep,
    velocityCclPpPerMin: velocityCcl,
    accelMepPpPerMin2: accelMep,
    accelCclPpPerMin2: accelCcl,
    sampleCount: st.samples.length,
  };
}

/**
 * Arma el bloque de brechas para /api/fx (campos nuevos; no rompe spreadMepMayorista).
 */
function buildBrechasPayload({ mepCompra, cclCompra, cclVenta, mayoristaVenta, nowMs = Date.now() }) {
  const mepRef = mepCompra;
  const cclRef = cclCompra != null ? cclCompra : cclVenta;

  const brechaMepPct = computeBrechaPct(mepRef, mayoristaVenta);
  const brechaCclPct = computeBrechaPct(cclRef, mayoristaVenta);
  const brechaMepMonto = computeBrechaMonto(mepRef, mayoristaVenta);
  const brechaCclMonto = computeBrechaMonto(cclRef, mayoristaVenta);

  const mepVsCclPct = (mepRef != null && cclRef != null && Number(cclRef) > 0)
    ? round2(((Number(cclRef) - Number(mepRef)) / Number(mepRef)) * 100)
    : null;

  const dynamics = trackBrechas(brechaMepPct, brechaCclPct, nowMs);

  return {
    mep: {
      montoARS: brechaMepMonto,
      pct: brechaMepPct,
      deltaPct: dynamics.deltaBrechaMepPct,
      velocityPpPerMin: dynamics.velocityMepPpPerMin,
      accelPpPerMin2: dynamics.accelMepPpPerMin2,
      openPct: dynamics.openBrechaMepPct,
    },
    ccl: {
      montoARS: brechaCclMonto,
      pct: brechaCclPct,
      deltaPct: dynamics.deltaBrechaCclPct,
      velocityPpPerMin: dynamics.velocityCclPpPerMin,
      accelPpPerMin2: dynamics.accelCclPpPerMin2,
      openPct: dynamics.openBrechaCclPct,
    },
    mepVsCclPct,
    sessionDate: dynamics.sessionDate,
    sampleCount: dynamics.sampleCount,
  };
}

/** Normaliza respuesta DolarApi / Ámbito-via-DolarApi a { compra, venta, fecha, fuente }. */
function parseCclQuote(raw, fuente) {
  if (!raw || typeof raw !== 'object') return null;
  const compra = raw.compra != null ? Number(raw.compra) : null;
  const venta = raw.venta != null ? Number(raw.venta) : null;
  if ((compra == null || !Number.isFinite(compra)) && (venta == null || !Number.isFinite(venta))) {
    return null;
  }
  return {
    nombre: 'CCL (Contado con liquidación)',
    compra: Number.isFinite(compra) ? compra : null,
    venta: Number.isFinite(venta) ? venta : null,
    fechaActualizacion: raw.fechaActualizacion || new Date().toISOString(),
    fuente,
    variacion: raw.variacion != null ? Number(raw.variacion) : null,
  };
}

function _resetBrechaSessionState() {
  session = {
    sessionDate: null,
    open: { mep: null, ccl: null },
    samples: [],
  };
}

/** Inyecta muestras sintéticas (tests). */
function _injectBrechaSamples(samples, open = {}) {
  ensureSession(samples[0]?.ts || Date.now());
  if (open.mep != null) session.open.mep = open.mep;
  if (open.ccl != null) session.open.ccl = open.ccl;
  session.samples = samples.slice();
}

module.exports = {
  computeBrechaPct,
  computeBrechaMonto,
  trackBrechas,
  buildBrechasPayload,
  parseCclQuote,
  sessionDateART,
  _resetBrechaSessionState,
  _injectBrechaSamples,
};
