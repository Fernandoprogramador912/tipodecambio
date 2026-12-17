const axios = require('axios');
const { record } = require('./historyService');
const { getForexVsUsd } = require('./forexService');
const { getSpotRef, ENABLED: FUTURES_ENABLED } = require('../providers/futuresProvider');
const cierreStore = require('./mayoristaCierreStore');
require('../config/mayoristaSource');

const DOLAR_API_BASE = 'https://dolarapi.com/v1';
const AMBITO_BASE = 'https://mercados.ambito.com';
const CACHE_TTL_MS = FUTURES_ENABLED ? 2000 : 5000;
const EUR_VENTA_ADJUST_ARS = Number(process.env.EUR_VENTA_ADJUST_ARS) || 2;

/** EUR/ARS venta = último TC mayorista (USD) × EUR/USD (FX internacional) + ajuste fijo. */
function buildEurVenta(usd, forexGlobal) {
  const mayoristaVenta = usd?.venta;
  const eurUsd = forexGlobal?.pairs?.find(p => p.pair === 'EUR/USD')?.rate;
  if (mayoristaVenta == null || eurUsd == null) return null;

  const venta = +(mayoristaVenta * eurUsd + EUR_VENTA_ADJUST_ARS).toFixed(2);
  return {
    nombre: 'Euro',
    venta,
    mayoristaUsd: mayoristaVenta,
    eurUsd,
    ajusteARS: EUR_VENTA_ADJUST_ARS,
    fechaActualizacion: forexGlobal?.fetchedAt || new Date().toISOString(),
    fuente: 'Mayorista × EUR/USD + $2',
  };
}

let cierreCache = { valor: null, fecha: null, fuente: null, fetchedAt: 0 };
const CIERRE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

function parseAmbitoNum(str) {
  if (str == null) return null;
  const n = parseFloat(String(str).replace(/\./g, '').replace(',', '.'));
  return Number.isNaN(n) ? null : n;
}

let cache = {
  data: null,
  fetchedAt: 0,
};

function isChartSessionART() {
  const art = new Date(Date.now() - 3 * 60 * 60 * 1000);
  const m = art.getUTCHours() * 60 + art.getUTCMinutes();
  return m >= 10 * 60 && m <= 15 * 60;
}

let lastExchangeRecordAt = 0;
const EXCHANGE_RECORD_THROTTLE_MS = 5 * 60 * 1000; // 5 min

function maybeRecord(usd) {
  if (!usd?.venta) return;
  if (usd._fromCierre || usd._fromClose) return;
  if (!isChartSessionART()) return;
  const now = Date.now();
  if (now - lastExchangeRecordAt < EXCHANGE_RECORD_THROTTLE_MS) return;
  lastExchangeRecordAt = now;
  record(usd.venta, usd.venta, usd.fechaActualizacion || new Date().toISOString());
}

const CIERRE_MAX_AGE_DAYS = 6;

function cierreAgeDays(fecha) {
  if (!fecha) return Infinity;
  const today = cierreStore.todayART();
  const a = Date.parse(`${fecha}T00:00:00Z`);
  const b = Date.parse(`${today}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return Infinity;
  return Math.round((b - a) / 86400000);
}

function yesterdayART() {
  const art = new Date(Date.now() - 3 * 60 * 60 * 1000);
  art.setUTCDate(art.getUTCDate() - 1);
  return art.toISOString().slice(0, 10);
}

/** Mayorista público (Ámbito / DolarApi) cuando A3 no tiene tick. */
async function fetchPublicMayorista() {
  const [ambitoRes, dolarRes] = await Promise.allSettled([
    axios.get(`${AMBITO_BASE}/dolar/mayorista/variacion`, { timeout: 5000 }),
    axios.get(`${DOLAR_API_BASE}/dolares/mayorista`, { timeout: 5000 }),
  ]);

  let venta = null;
  let fecha = null;
  let fuente = null;
  let cierreValor = null;
  let cierreFecha = null;

  if (ambitoRes.status === 'fulfilled') {
    const d = ambitoRes.value.data || {};
    const v = parseAmbitoNum(d.venta);
    const ant = parseAmbitoNum(d.valor_cierre_ant);
    if (v != null) {
      venta = v;
      fuente = 'Ámbito';
      const m = String(d.fecha || '').match(/(\d{2})\/(\d{2})\/(\d{4})(?:\s*-\s*(\d{2}):(\d{2}))?/);
      fecha = m
        ? `${m[3]}-${m[2]}-${m[1]}T${m[4] || '15'}:${m[5] || '00'}:00-03:00`
        : new Date().toISOString();
      if (m) cierreStore.recordClose(`${m[3]}-${m[2]}-${m[1]}`, v);
    }
    if (ant != null) {
      cierreValor = ant;
      cierreFecha = yesterdayART();
      cierreStore.recordClose(cierreFecha, ant);
    }
  }

  if ((venta == null || cierreValor == null) && dolarRes.status === 'fulfilled') {
    const d = dolarRes.value.data || {};
    const day = d.fechaActualizacion ? String(d.fechaActualizacion).slice(0, 10) : null;
    if (venta == null && d.venta != null) {
      venta = d.venta;
      fecha = d.fechaActualizacion || new Date().toISOString();
      fuente = 'DolarApi';
      if (day) cierreStore.recordClose(day, d.venta);
    }
  }

  return { venta, fecha, fuente, cierreValor, cierreFecha };
}

/** Último cierre de rueda anterior (día < hoy ART): A3 histórico o fallback Ámbito/DolarApi. */
async function fetchUltimoCierre(spot) {
  if (spot?.closePrice != null && spot?.closeDate) {
    cierreStore.recordClose(spot.closeDate, spot.closePrice);
  }
  if (spot?._fromClose && spot?.price != null && spot?.asOf) {
    const day = String(spot.asOf).slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(day)) cierreStore.recordClose(day, spot.price);
  }

  const stored = cierreStore.getCierreAnterior();
  if (stored.cierreValor != null && cierreAgeDays(stored.cierreFecha) <= CIERRE_MAX_AGE_DAYS) {
    return {
      cierreValor: stored.cierreValor,
      cierreFecha: stored.cierreFecha,
      cierreFuente: 'A3',
    };
  }

  const now = Date.now();
  if (cierreCache.valor != null && now - cierreCache.fetchedAt < CIERRE_CACHE_TTL_MS) {
    const cacheDate = cierreCache.fecha;
    const today = cierreStore.todayART();
    if (cacheDate && cacheDate >= today) {
      return { cierreValor: null, cierreFecha: null, cierreFuente: cierreCache.fuente };
    }
    return {
      cierreValor: cierreCache.valor,
      cierreFecha: cierreCache.fecha,
      cierreFuente: cierreCache.fuente,
    };
  }

  try {
    const [ambitoRes, dolarRes] = await Promise.allSettled([
      axios.get(`${AMBITO_BASE}/dolar/mayorista/variacion`, { timeout: 5000 }),
      axios.get(`${DOLAR_API_BASE}/dolares/mayorista`, { timeout: 5000 }),
    ]);

    if (ambitoRes.status === 'fulfilled') {
      const ant = parseAmbitoNum(ambitoRes.value.data?.valor_cierre_ant);
      if (ant != null) {
        const art = new Date(Date.now() - 3 * 60 * 60 * 1000);
        art.setUTCDate(art.getUTCDate() - 1);
        const ayer = art.toISOString().slice(0, 10);
        cierreStore.recordClose(ayer, ant);
        cierreCache = { valor: ant, fecha: ayer, fuente: 'Ámbito', fetchedAt: now };
        return { cierreValor: ant, cierreFecha: ayer, cierreFuente: 'Ámbito' };
      }
    }

    if (dolarRes.status === 'fulfilled') {
      const d = dolarRes.value.data;
      const fecha = d.fechaActualizacion ? d.fechaActualizacion.slice(0, 10) : null;
      const today = cierreStore.todayART();
      if (d.venta != null && fecha && fecha < today) {
        cierreStore.recordClose(fecha, d.venta);
        cierreCache = { valor: d.venta, fecha, fuente: 'DolarApi', fetchedAt: now };
        return { cierreValor: d.venta, cierreFecha: fecha, cierreFuente: 'DolarApi' };
      }
    }
  } catch { /* sin cierre auxiliar */ }

  return { cierreValor: null, cierreFecha: null, cierreFuente: null };
}

/** Dólar mayorista en UI = Últ A3 en rueda; fuera de rueda → cierre A3 o Ámbito/DolarApi. */
async function fetchMayoristaFromA3() {
  const spot = await getSpotRef();
  const cierre = await fetchUltimoCierre(spot);
  let venta = spot?.price ?? null;
  let publicQuote = null;

  if (venta == null || cierre.cierreValor == null) {
    publicQuote = await fetchPublicMayorista();
  }
  if (venta == null) venta = publicQuote?.venta ?? null;
  if (
    venta == null
    && cierre.cierreValor != null
    && cierreAgeDays(cierre.cierreFecha) <= CIERRE_MAX_AGE_DAYS
  ) {
    venta = cierre.cierreValor;
  }

  const cierreValor = cierre.cierreValor ?? publicQuote?.cierreValor ?? null;
  const cierreFecha = cierre.cierreFecha ?? publicQuote?.cierreFecha ?? null;
  const cierreFuente = cierre.cierreFuente || publicQuote?.fuente || null;

  if (venta == null) {
    throw new Error('Sin cotización mayorista (A3 ni cierre auxiliar disponible)');
  }

  const fromLive = spot?.price != null && !spot?._stale && !spot?._fromClose;
  const fromLastTick = spot?.price != null && spot?._stale && !spot?._fromClose;

  const usedPublic = spot?.price == null && publicQuote?.venta != null;

  return {
    nombre: 'Mayorista',
    venta,
    fechaActualizacion: spot?.asOf ?? publicQuote?.fecha ?? new Date().toISOString(),
    fuente: spot?.price != null
      ? (spot.fuente || 'A3')
      : (usedPublic ? (publicQuote.fuente || 'Ámbito') : (cierreFuente || 'Cierre')),
    cierreValor,
    cierreFecha,
    cierreFuente,
    _fromA3: fromLive || fromLastTick,
    _fromCierre: !fromLive && !fromLastTick,
    _stale: Boolean(spot?._stale && !fromLive && !usedPublic),
  };
}

async function fetchMayorista() {
  if (!FUTURES_ENABLED) {
    throw new Error('ENABLE_FUTURES=true requerido para cotización mayorista desde A3');
  }
  if (!process.env.FUTURES_USER || !process.env.FUTURES_PASSWORD) {
    throw new Error('FUTURES_USER y FUTURES_PASSWORD requeridos');
  }

  try {
    return await fetchMayoristaFromA3();
  } catch (err) {
    if (cache.data?.usd?._fromA3) {
      console.warn('[USD] A3 temporalmente sin dato nuevo:', err.message);
      return { ...cache.data.usd, _stale: true };
    }
    throw err;
  }
}

async function fetchRates() {
  const [usd, mep, forexGlobal] = await Promise.all([
    fetchMayorista(),
    axios.get(`${DOLAR_API_BASE}/dolares/bolsa`, { timeout: 5000 }).then(r => r.data).catch(() => null),
    getForexVsUsd().catch(() => null),
  ]);

  const mepCompra = mep?.compra ?? null;
  const mayoristaVenta = usd.venta ?? null;
  const spreadMonto = mepCompra && mayoristaVenta ? +(mepCompra - mayoristaVenta).toFixed(2) : null;
  const spreadPct = spreadMonto != null && mayoristaVenta
    ? +(spreadMonto / mayoristaVenta * 100).toFixed(2)
    : null;

  return {
    usd,
    eur: buildEurVenta(usd, forexGlobal),
    mep: mep ? {
      nombre: 'MEP (Bolsa)',
      compra: mep.compra,
      venta: mep.venta,
      fechaActualizacion: mep.fechaActualizacion,
      fuente: 'DolarApi.com',
    } : null,
    spreadMepMayorista: { montoARS: spreadMonto, pct: spreadPct },
    forexGlobal,
  };
}

async function getRates() {
  const now = Date.now();

  // USD siempre desde A3 en vivo (WebSocket); no reutilizar caché de hace N segundos
  let usd;
  try {
    usd = await fetchMayorista();
  } catch (err) {
    if (cache.data?.usd?._fromA3) {
      usd = { ...cache.data.usd, _stale: true };
    } else {
      throw err;
    }
  }

  if (cache.data && now - cache.fetchedAt < CACHE_TTL_MS) {
    const { usd: _u, ...rest } = cache.data;
    const eur = buildEurVenta(usd, rest.forexGlobal);
    const merged = { ...rest, usd, eur, cached: true };
    if (usd) maybeRecord(usd);
    return merged;
  }

  try {
    const [mep, forexGlobal] = await Promise.all([
      axios.get(`${DOLAR_API_BASE}/dolares/bolsa`, { timeout: 5000 }).then(r => r.data).catch(() => null),
      getForexVsUsd().catch(err => {
        console.warn('[forexGlobal]', err.message);
        return cache.data?.forexGlobal ?? null;
      }),
    ]);

    const mepCompra = mep?.compra ?? null;
    const mayoristaVenta = usd.venta ?? null;
    const spreadMonto = mepCompra && mayoristaVenta ? +(mepCompra - mayoristaVenta).toFixed(2) : null;
    const spreadPct = spreadMonto != null && mayoristaVenta
      ? +(spreadMonto / mayoristaVenta * 100).toFixed(2)
      : null;

    const rates = {
      usd,
      eur: buildEurVenta(usd, forexGlobal),
      mep: mep ? {
        nombre: 'MEP (Bolsa)',
        compra: mep.compra,
        venta: mep.venta,
        fechaActualizacion: mep.fechaActualizacion,
        fuente: 'DolarApi.com',
      } : null,
      spreadMepMayorista: { montoARS: spreadMonto, pct: spreadPct },
      forexGlobal,
    };

    cache = { data: rates, fetchedAt: now };

    if (usd) maybeRecord(usd);

    return { ...rates, cached: false };
  } catch (err) {
    if (cache.data) {
      return { ...cache.data, usd, cached: true, stale: true, error: err.message };
    }
    throw err;
  }
}

module.exports = { getRates };
