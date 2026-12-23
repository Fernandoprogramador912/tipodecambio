/**
 * TNA implícita de futuros DLR (Matba Rofex) vs spot Mayorista.
 *
 * Convención:
 *  - Vencimiento = último día hábil del mes del contrato (lun–vie; sin feriados AR).
 *  - TNA simple anualizada: ((F / S) - 1) * (365 / días_calendario) * 100
 *  - ΔTNA = TNA actual − baseline de la sesión (primera observación válida del día ART).
 *
 * Todo el estado de sesión vive en memoria (no toca Supabase).
 */

const MONTH_MAP = {
  ENE: 0, FEB: 1, MAR: 2, ABR: 3, MAY: 4, JUN: 5,
  JUL: 6, AGO: 7, SEP: 8, OCT: 9, NOV: 10, DIC: 11,
};

/** @type {Map<string, { sessionDate: string, baselineTna: number, lastTna: number, samples: Array<{ ts: number, tna: number }> }>} */
const sessionState = new Map();

const SHORT_SAMPLE_LIMIT = 12;

function artNow(nowMs = Date.now()) {
  return new Date(nowMs - 3 * 60 * 60 * 1000);
}

function sessionDateART(nowMs = Date.now()) {
  return artNow(nowMs).toISOString().slice(0, 10);
}

/**
 * Último día hábil (lun–vie) del mes del contrato DLR/MMMYY.
 * @param {string} symbol
 * @returns {Date|null} Date en UTC a medianoche del vencimiento
 */
function parseContractExpiry(symbol) {
  if (!symbol || typeof symbol !== 'string') return null;
  const match = symbol.match(/^DLR\/([A-Z]{3})(\d{2})$/);
  if (!match) return null;
  const month = MONTH_MAP[match[1]];
  if (month === undefined) return null;
  const year = 2000 + parseInt(match[2], 10);
  const d = new Date(Date.UTC(year, month + 1, 0));
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) {
    d.setUTCDate(d.getUTCDate() - 1);
  }
  return d;
}

/**
 * Días calendario hasta el vencimiento (ART), incluyendo hoy si aún no venció.
 * 0 si ya venció o vence hoy al cierre (edge: se trata aparte en TNA).
 */
function calendarDaysUntil(expiryDate, nowMs = Date.now()) {
  if (!expiryDate) return null;
  const today = artNow(nowMs);
  today.setUTCHours(0, 0, 0, 0);
  const target = new Date(expiryDate);
  target.setUTCHours(0, 0, 0, 0);
  const diffMs = target.getTime() - today.getTime();
  return Math.round(diffMs / 86400000);
}

/**
 * Precio de futuro preferido para TNA: lastPrice → ask → bid.
 */
function pickFuturePrice(contract) {
  if (!contract) return null;
  const candidates = [contract.lastPrice, contract.ask, contract.bid];
  for (const v of candidates) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

/**
 * TNA implícita anualizada (%).
 * @returns {{ tna: number|null, daysToExpiry: number|null, expiry: string|null, futurePrice: number|null, reason?: string }}
 */
function computeImpliedTna(spot, futurePrice, daysToExpiry, expiryIso = null) {
  const spotN = Number(spot);
  const futN = Number(futurePrice);
  const days = daysToExpiry == null ? null : Number(daysToExpiry);

  if (!Number.isFinite(spotN) || spotN <= 0) {
    return { tna: null, daysToExpiry: days, expiry: expiryIso, futurePrice: Number.isFinite(futN) ? futN : null, reason: 'sin_spot' };
  }
  if (!Number.isFinite(futN) || futN <= 0) {
    return { tna: null, daysToExpiry: days, expiry: expiryIso, futurePrice: null, reason: 'sin_futuro' };
  }
  if (days == null || !Number.isFinite(days)) {
    return { tna: null, daysToExpiry: null, expiry: expiryIso, futurePrice: futN, reason: 'sin_vencimiento' };
  }
  // Cerca / en vencimiento: evitar división por 0 → NaN/Infinity
  if (days <= 0) {
    return { tna: null, daysToExpiry: days, expiry: expiryIso, futurePrice: futN, reason: 'vencido_o_hoy' };
  }

  const tna = ((futN / spotN) - 1) * (365 / days) * 100;
  if (!Number.isFinite(tna)) {
    return { tna: null, daysToExpiry: days, expiry: expiryIso, futurePrice: futN, reason: 'no_finito' };
  }

  return {
    tna: +tna.toFixed(4),
    daysToExpiry: days,
    expiry: expiryIso,
    futurePrice: futN,
  };
}

function resetSessionIfNeeded(symbol, nowMs = Date.now()) {
  const day = sessionDateART(nowMs);
  const prev = sessionState.get(symbol);
  if (!prev || prev.sessionDate !== day) {
    sessionState.set(symbol, {
      sessionDate: day,
      baselineTna: null,
      lastTna: null,
      samples: [],
    });
  }
  return sessionState.get(symbol);
}

/**
 * Registra TNA y calcula Δ vs baseline de sesión + Δ corto (última muestra).
 */
function trackDeltaTna(symbol, tna, nowMs = Date.now()) {
  if (!symbol || tna == null || !Number.isFinite(tna)) {
    return { deltaTna: null, deltaTnaShort: null, baselineTna: null };
  }

  const state = resetSessionIfNeeded(symbol, nowMs);
  if (state.baselineTna == null) {
    state.baselineTna = tna;
  }

  const deltaTna = +(tna - state.baselineTna).toFixed(4);
  const deltaTnaShort = state.lastTna != null
    ? +(tna - state.lastTna).toFixed(4)
    : 0;

  state.lastTna = tna;
  state.samples.push({ ts: nowMs, tna });
  if (state.samples.length > SHORT_SAMPLE_LIMIT) {
    state.samples.shift();
  }

  return {
    deltaTna,
    deltaTnaShort,
    baselineTna: state.baselineTna,
  };
}

/**
 * Enriquece un contrato con campos TNA / ΔTNA (backwards-compatible: campos nuevos).
 */
function enrichContractWithTna(contract, spot, nowMs = Date.now()) {
  const expiry = parseContractExpiry(contract?.symbol);
  const expiryIso = expiry ? expiry.toISOString().slice(0, 10) : null;
  const days = calendarDaysUntil(expiry, nowMs);
  const futurePrice = pickFuturePrice(contract);
  const computed = computeImpliedTna(spot, futurePrice, days, expiryIso);
  const deltas = trackDeltaTna(contract?.symbol, computed.tna, nowMs);

  return {
    ...contract,
    expiry: expiryIso,
    daysToExpiry: computed.daysToExpiry,
    tnaPrice: computed.futurePrice,
    tna: computed.tna,
    deltaTna: deltas.deltaTna,
    deltaTnaShort: deltas.deltaTnaShort,
    tnaBaseline: deltas.baselineTna,
    tnaReason: computed.reason || null,
  };
}

function enrichContractsWithTna(contracts, spot, nowMs = Date.now()) {
  const list = Array.isArray(contracts) ? contracts : [];
  return list.map(c => enrichContractWithTna(c, spot, nowMs));
}

/** Solo tests / reinicio de proceso. */
function _resetTnaSessionState() {
  sessionState.clear();
}

module.exports = {
  parseContractExpiry,
  calendarDaysUntil,
  pickFuturePrice,
  computeImpliedTna,
  trackDeltaTna,
  enrichContractWithTna,
  enrichContractsWithTna,
  sessionDateART,
  _resetTnaSessionState,
};
