/**
 * Cotización A3 Matriz (visordeprecios.a3mercados.com.ar):
 * - DLR/SPOT (encabezado Dólar USA) para el mayorista
 * - Futuros DLR a 12 meses (bid/ask/último) para el panel del dashboard
 *
 * El host viejo matbarofex.primary.ventures/ws responde 301 hacia este visor.
 * El cliente `ws` no sigue redirects: hay que usar la URL nueva o perseguir el Location.
 *
 * Protocolo Matriz DMA (mismo que la web):
 *   enviar: { _req:"S", topicType:"md", topics:[...], replace:false }
 *   campos tick M: (pipe-separated):
 *     3 = bid (BI), 4 = ask (OF), 6 = último, 7 = fecha último
 *     fuera de rueda: cierre del día en 15/16 y cierre anterior en 19/20
 *   ej. M:rx_DDF_DLR_DIC26|...|1629|1629.5|...|1629.5|2026-12-23T16:14:10Z|...
 *
 * En Vercel (serverless) no hay WS persistente: getFutures usa fetchFuturesSnapshot()
 * (conexión corta por request). En Render/local el WS largo mantiene el cache.
 */

const WebSocket = require('ws');
const axios = require('axios');
const { nearestContracts } = require('./dlrUtils');

const DEFAULT_WS = 'wss://visordeprecios.a3mercados.com.ar/ws';
const FUTURES_MONTHS = 12;

function normalizeWsBase(raw) {
  if (!raw) return DEFAULT_WS;
  let url = String(raw).trim();
  if (url.startsWith('https://')) url = `wss://${url.slice('https://'.length)}`;
  else if (url.startsWith('http://')) url = `ws://${url.slice('http://'.length)}`;
  return url.replace(/\?.*$/, '');
}

let wsBase = normalizeWsBase(process.env.A3_MATRIZ_WS_URL || DEFAULT_WS);
const MD_TOPIC = process.env.A3_MD_TOPIC || 'md.rx_DDF_DLR_SPOT';
const ENABLED = process.env.ENABLE_FUTURES === 'true';

let cache = {
  price: null,
  bid: null,
  ask: null,
  asOf: null,
  closePrice: null,
  closeDate: null,
  fromClose: false,
  topic: MD_TOPIC,
  updatedAt: 0,
};

/** @type {Map<string, { symbol: string, lastPrice: number|null, bid: number|null, ask: number|null, asOf: string|null, updatedAt: number }>} */
const futuresCache = new Map();

let ws = null;
let reconnectTimer = null;
let connecting = false;
let watchdogTimer = null;
let lastMessageAt = 0;
let connectedAt = 0;

/** Sin mensajes WS → reconectar (A3 también se “traba” hasta F5). */
const WS_STALE_MS = Number(process.env.A3_WS_STALE_MS) || 90_000;
const WS_WATCHDOG_MS = 30_000;
/** Reconexión preventiva periódica (similar a refrescar la pestaña de A3). */
const WS_MAX_SESSION_MS = Number(process.env.A3_WS_MAX_SESSION_MS) || 20 * 60_000;

/** Campos en tick M: (pipe-separated). Índices verificados con A3 en vivo. */
const BID_FIELD_INDEX = 3;
const ASK_FIELD_INDEX = 4;
const LST_FIELD_INDEX = 6;
const LSTD_FIELD_INDEX = 7;
/** Fuera de rueda el último operado viene vacío y el cierre del día está acá. */
const SETTLE_FIELDS = [
  { price: 15, date: 16 },
  { price: 19, date: 20 },
];

function parsePositive(raw) {
  if (raw == null || String(raw).trim() === '') return null;
  const n = parseFloat(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseIsoDate(raw) {
  const m = String(raw || '').trim().match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
}

function todayART() {
  const art = new Date(Date.now() - 3 * 60 * 60 * 1000);
  return art.toISOString().slice(0, 10);
}

/** Fecha sola → 15:00 ART, para que el rótulo no caiga en el día anterior. */
function asOfIso(asOf) {
  if (!asOf) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(asOf)) return `${asOf}T18:00:00.000Z`;
  const d = new Date(asOf);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function topicIdOf(topic) {
  return String(topic || '').replace(/^md\./, '');
}

/** md.rx_DDF_DLR_DIC26 / rx_DDF_DLR_DIC26 → DLR/DIC26 */
function symbolFromSecurityId(securityId) {
  const id = topicIdOf(securityId);
  if (id === 'rx_DDF_DLR_SPOT') return 'DLR/SPOT';
  const m = id.match(/^rx_DDF_DLR_([A-Z]{3}\d{2})$/);
  return m ? `DLR/${m[1]}` : null;
}

function topicForSymbol(symbol) {
  if (symbol === 'DLR/SPOT') return 'md.rx_DDF_DLR_SPOT';
  const m = String(symbol || '').match(/^DLR\/([A-Z]{3}\d{2})$/);
  return m ? `md.rx_DDF_DLR_${m[1]}` : null;
}

function listFuturesSymbols() {
  return nearestContracts(FUTURES_MONTHS);
}

function futuresMdTopics() {
  return listFuturesSymbols().map(topicForSymbol).filter(Boolean);
}

function subscribeTopics() {
  const futures = futuresMdTopics().filter(t => t !== MD_TOPIC);
  return [MD_TOPIC, ...futures];
}

function parseMarketDataTick(line) {
  if (!line || !line.startsWith('M:')) return null;
  const parts = line.split('|');
  const topic = parts[0].slice(2);
  const bid = parsePositive(parts[BID_FIELD_INDEX]);
  const ask = parsePositive(parts[ASK_FIELD_INDEX]);
  const live = parsePositive(parts[LST_FIELD_INDEX]);
  const liveAsOf = parts[LSTD_FIELD_INDEX]?.trim() || null;
  const today = todayART();

  const settles = SETTLE_FIELDS
    .map(f => ({ price: parsePositive(parts[f.price]), date: parseIsoDate(parts[f.date]) }))
    .filter(s => s.price != null && s.date);

  const todaySettle = settles.find(s => s.date === today) || null;
  const prev = settles
    .filter(s => s.date < today)
    .sort((a, b) => b.date.localeCompare(a.date))[0] || null;

  const price = live ?? todaySettle?.price ?? prev?.price ?? null;
  if (price == null && bid == null && ask == null) return null;

  const fromClose = live == null && price != null;
  const asOf = live
    ? (liveAsOf || null)
    : (todaySettle?.date || prev?.date || null);

  return {
    topic,
    symbol: symbolFromSecurityId(topic),
    price,
    bid,
    ask,
    asOf,
    closePrice: prev?.price ?? null,
    closeDate: prev?.date ?? null,
    fromClose,
  };
}

function applyFuturesTick(tick) {
  if (!tick?.symbol || !/^DLR\/[A-Z]{3}\d{2}$/.test(tick.symbol)) return;
  const prev = futuresCache.get(tick.symbol);
  futuresCache.set(tick.symbol, {
    symbol: tick.symbol,
    lastPrice: tick.price ?? prev?.lastPrice ?? null,
    bid: tick.bid ?? prev?.bid ?? null,
    ask: tick.ask ?? prev?.ask ?? null,
    asOf: tick.asOf || prev?.asOf || null,
    updatedAt: Date.now(),
  });
}

function applySpotTick(tick) {
  const topicId = topicIdOf(MD_TOPIC);
  if (!tick || tick.topic !== topicId) return;

  cache = {
    price: tick.price,
    bid: tick.bid ?? cache.bid,
    ask: tick.ask ?? cache.ask,
    asOf: tick.asOf,
    closePrice: tick.closePrice ?? cache.closePrice,
    closeDate: tick.closeDate ?? cache.closeDate,
    fromClose: Boolean(tick.fromClose),
    topic: MD_TOPIC,
    updatedAt: Date.now(),
  };

  if (!tick.fromClose && tick.price != null) {
    try {
      const { maybeRecordTick } = require('../services/tcIntradayRecorderService');
      maybeRecordTick(tick.price, tick.asOf);
    } catch { /* noop */ }
  }
}

function applyTick(tick) {
  if (!tick) return;
  if (tick.symbol && /^DLR\/[A-Z]{3}\d{2}$/.test(tick.symbol)) {
    applyFuturesTick(tick);
  }
  applySpotTick(tick);
}

function touchActivity() {
  lastMessageAt = Date.now();
}

function stopWatchdog() {
  if (watchdogTimer) {
    clearInterval(watchdogTimer);
    watchdogTimer = null;
  }
}

function startWatchdog() {
  stopWatchdog();
  watchdogTimer = setInterval(() => {
    if (!ENABLED || !ws || ws.readyState !== WebSocket.OPEN) return;
    const now = Date.now();
    const silent = lastMessageAt > 0 && now - lastMessageAt > WS_STALE_MS;
    const sessionOld = connectedAt > 0 && now - connectedAt > WS_MAX_SESSION_MS;
    if (silent || sessionOld) {
      const reason = silent
        ? `sin mensajes ${Math.round((now - lastMessageAt) / 1000)}s`
        : `sesión > ${Math.round(WS_MAX_SESSION_MS / 60000)} min`;
      console.warn(`[A3-WS] Watchdog: ${reason} — reconectando…`);
      forceReconnect();
    }
  }, WS_WATCHDOG_MS);
}

let lastForceReconnectAt = 0;

function forceReconnect() {
  const now = Date.now();
  if (now - lastForceReconnectAt < 45_000) return;
  lastForceReconnectAt = now;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  stopWatchdog();
  connecting = false;
  connectedAt = 0;
  if (ws) {
    try {
      ws.removeAllListeners();
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.terminate();
      }
    } catch { /* noop */ }
    ws = null;
  }
  scheduleReconnect(500);
}

function ingestRawMessage(raw) {
  const text = raw.toString().trim();
  if (!text) return 0;

  let applied = 0;
  const lines = [];
  if (text.startsWith('[')) {
    try { lines.push(...JSON.parse(text)); } catch { /* ignore */ }
  } else if (text.startsWith('M:')) {
    lines.push(text);
  } else if (text.includes('M:')) {
    lines.push(text.slice(text.indexOf('M:')).split('\n')[0]);
  }

  for (const line of lines) {
    const tick = parseMarketDataTick(line);
    if (!tick) continue;
    applyTick(tick);
    applied += 1;
  }
  return applied;
}

function handleMessage(raw) {
  touchActivity();
  ingestRawMessage(raw);
}

function scheduleReconnect(ms = 5000) {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, ms);
}

async function resolveSession() {
  const origin = wsBase.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:').replace(/\/ws$/, '');
  const profile = await axios.get(`${origin}/api/v2/profile`, {
    timeout: 8000,
    maxRedirects: 5,
  });
  const csrf = profile.data?.csrfToken || '';
  const finalOrigin = (() => {
    try {
      return new URL(profile.request?.res?.responseUrl || `${origin}/`).origin;
    } catch {
      return origin;
    }
  })();
  const redirectedBase = normalizeWsBase(`${finalOrigin}/ws`);
  if (redirectedBase !== wsBase) {
    console.warn(`[A3-WS] Host actualizado → ${redirectedBase}`);
    wsBase = redirectedBase;
  }
  return { csrf, finalOrigin };
}

async function connect() {
  if (!ENABLED || connecting) return;
  if (process.env.VERCEL) return;

  connecting = true;
  try {
    if (ws) {
      try { ws.close(); } catch { /* noop */ }
      ws = null;
    }

    const { csrf, finalOrigin } = await resolveSession();
    const url = `${wsBase}?session_id=&conn_id=`;
    const topics = subscribeTopics();

    ws = new WebSocket(url, {
      headers: {
        ...(csrf ? { 'X-CSRF-TOKEN': csrf } : {}),
        Origin: finalOrigin,
        'User-Agent': 'Mozilla/5.0',
      },
      handshakeTimeout: 10000,
    });

    ws.on('unexpected-response', (_req, res) => {
      const loc = res.headers?.location;
      if (loc && [301, 302, 307, 308].includes(res.statusCode)) {
        try {
          const next = normalizeWsBase(new URL(loc, finalOrigin).toString());
          if (next && next !== wsBase) {
            console.warn(`[A3-WS] Redirección ${res.statusCode} → ${next}`);
            wsBase = next;
          }
        } catch { /* noop */ }
      }
    });

    ws.on('open', () => {
      connecting = false;
      connectedAt = Date.now();
      touchActivity();
      startWatchdog();
      ws.send(JSON.stringify({
        _req: 'S',
        topicType: 'md',
        topics,
        replace: false,
      }));
      console.log(`[A3-WS] Suscrito a SPOT + ${topics.length - 1} futuros DLR`);
    });

    ws.on('message', handleMessage);

    ws.on('close', () => {
      connecting = false;
      stopWatchdog();
      scheduleReconnect(5000);
    });

    ws.on('error', () => {
      connecting = false;
      stopWatchdog();
      scheduleReconnect(10000);
    });
  } catch (err) {
    connecting = false;
    console.warn('[A3-WS] No se pudo conectar:', err.message);
    scheduleReconnect(15000);
  }
}

/**
 * Último de A3 (encabezado Dólar USA / DLR SPOT).
 */
/** Tick fresco (para lógica “en vivo”). */
const LIVE_FRESH_MS = 5 * 60 * 1000;
/** Último tick A3 aún válido para mostrar en rueda aunque no haya operaciones nuevas. */
const LIVE_RETAIN_MS = 6 * 60 * 60 * 1000;
const FUTURES_CACHE_MAX_AGE_MS = 3 * 60 * 1000;

function getDolarUsaUlt() {
  const age = cache.updatedAt > 0 ? Date.now() - cache.updatedAt : Infinity;
  const hasTick = cache.price != null && age <= LIVE_RETAIN_MS;

  if (hasTick) {
    return {
      symbol: 'DLR/SPOT',
      price: cache.price,
      bid: cache.bid,
      ask: cache.ask,
      asOf: asOfIso(cache.asOf) || new Date(cache.updatedAt).toISOString(),
      closePrice: cache.closePrice,
      closeDate: cache.closeDate,
      fuente: cache.fromClose ? 'A3 Matriz (cierre)' : 'A3 Matriz (DLR/SPOT)',
      _stale: cache.fromClose ? false : age > LIVE_FRESH_MS,
      _fromClose: Boolean(cache.fromClose),
    };
  }

  if (cache.closePrice != null) {
    return {
      symbol: 'DLR/SPOT',
      price: cache.closePrice,
      bid: cache.bid,
      ask: cache.ask,
      asOf: asOfIso(cache.closeDate),
      closePrice: cache.closePrice,
      closeDate: cache.closeDate,
      fuente: 'A3 Matriz (cierre)',
      _stale: true,
      _fromClose: true,
    };
  }

  return null;
}

function mapFuturesEntry(symbol, entry, { staleOk = false } = {}) {
  if (!entry) {
    return { symbol, lastPrice: null, bid: null, ask: null, error: 'Sin cotización aún' };
  }
  const age = Date.now() - (entry.updatedAt || 0);
  if (!staleOk && age > FUTURES_CACHE_MAX_AGE_MS) {
    return { symbol, lastPrice: null, bid: null, ask: null, error: 'Sin cotización aún' };
  }
  const hasPx = entry.ask != null || entry.bid != null || entry.lastPrice != null;
  return {
    symbol,
    lastPrice: entry.lastPrice ?? null,
    bid: entry.bid ?? null,
    ask: entry.ask ?? null,
    error: hasPx ? null : 'Sin cotización aún',
  };
}

/** Cache del WS persistente (Render/local). */
function getCachedFuturesContracts(maxAgeMs = FUTURES_CACHE_MAX_AGE_MS) {
  return listFuturesSymbols().map(symbol => {
    const entry = futuresCache.get(symbol);
    if (!entry) return { symbol, lastPrice: null, bid: null, ask: null, error: 'Sin cotización aún' };
    const age = Date.now() - entry.updatedAt;
    if (age > maxAgeMs) {
      return { symbol, lastPrice: null, bid: null, ask: null, error: 'Sin cotización aún' };
    }
    return mapFuturesEntry(symbol, entry, { staleOk: true });
  });
}

function hasFreshFuturesQuotes(contracts) {
  return (contracts || []).some(c => c.ask != null || c.bid != null || c.lastPrice != null);
}

/**
 * Snapshot one-shot vía WS A3 (guest). Sirve en Vercel serverless donde no hay WS largo.
 * También como fallback si Primary REST/WS fallan.
 */
async function fetchFuturesSnapshot({ timeoutMs = 8_000 } = {}) {
  const symbols = listFuturesSymbols();
  const topics = symbols.map(topicForSymbol).filter(Boolean);
  if (!topics.length) return [];

  const { csrf, finalOrigin } = await resolveSession();
  const url = `${wsBase}?session_id=&conn_id=`;
  /** @type {Map<string, ReturnType<typeof parseMarketDataTick>>} */
  const ticks = new Map();

  const contracts = await new Promise((resolve, reject) => {
    let settled = false;
    let sock = null;
    const finish = (value, err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (sock) {
          sock.removeAllListeners();
          sock.terminate();
        }
      } catch { /* noop */ }
      if (err) reject(err);
      else resolve(value);
    };

    const timer = setTimeout(() => {
      finish(symbols.map(symbol => {
        const tick = ticks.get(symbol);
        if (!tick) return { symbol, lastPrice: null, bid: null, ask: null, error: 'Sin cotización aún' };
        applyFuturesTick(tick);
        return mapFuturesEntry(symbol, {
          symbol,
          lastPrice: tick.price,
          bid: tick.bid,
          ask: tick.ask,
          updatedAt: Date.now(),
        }, { staleOk: true });
      }));
    }, timeoutMs);

    try {
      sock = new WebSocket(url, {
        headers: {
          ...(csrf ? { 'X-CSRF-TOKEN': csrf } : {}),
          Origin: finalOrigin,
          'User-Agent': 'Mozilla/5.0',
        },
        handshakeTimeout: 10_000,
      });
    } catch (err) {
      finish(null, err);
      return;
    }

    sock.on('open', () => {
      sock.send(JSON.stringify({
        _req: 'S',
        topicType: 'md',
        topics,
        replace: true,
      }));
    });

    sock.on('message', raw => {
      const text = raw.toString().trim();
      const lines = [];
      if (text.startsWith('[')) {
        try { lines.push(...JSON.parse(text)); } catch { /* ignore */ }
      } else if (text.startsWith('M:')) {
        lines.push(text);
      }
      for (const line of lines) {
        const tick = parseMarketDataTick(line);
        if (!tick?.symbol || !symbols.includes(tick.symbol)) continue;
        ticks.set(tick.symbol, tick);
        applyFuturesTick(tick);
      }
      if (ticks.size >= symbols.length) {
        finish(symbols.map(symbol => {
          const tick = ticks.get(symbol);
          return mapFuturesEntry(symbol, {
            symbol,
            lastPrice: tick?.price ?? null,
            bid: tick?.bid ?? null,
            ask: tick?.ask ?? null,
            updatedAt: Date.now(),
          }, { staleOk: true });
        }));
      }
    });

    sock.on('error', err => finish(null, err));
    sock.on('unexpected-response', (_req, res) => {
      finish(null, new Error(`A3 WS HTTP ${res.statusCode}`));
    });
  });

  return contracts;
}

function isConnected() {
  return ws?.readyState === WebSocket.OPEN;
}

function getLastMessageAgeMs() {
  return lastMessageAt > 0 ? Date.now() - lastMessageAt : null;
}

if (ENABLED) connect();

module.exports = {
  getDolarUsaUlt,
  getCachedFuturesContracts,
  fetchFuturesSnapshot,
  hasFreshFuturesQuotes,
  isConnected,
  getLastMessageAgeMs,
  forceReconnect,
  MD_TOPIC,
};
