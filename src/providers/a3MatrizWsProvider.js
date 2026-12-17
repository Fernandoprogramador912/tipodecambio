/**
 * Cotización "Últ" del encabezado Dólar USA en A3 (visordeprecios.a3mercados.com.ar).
 * No es DLR/MAY26: es el instrumento DLR/SPOT (security id rx_DDF_DLR_SPOT).
 *
 * El host viejo matbarofex.primary.ventures/ws responde 301 hacia este visor.
 * El cliente `ws` no sigue redirects: hay que usar la URL nueva o perseguir el Location.
 *
 * Protocolo Matriz DMA (mismo que la web):
 *   enviar: { _req:"S", topicType:"md", topics:["md.rx_DDF_DLR_SPOT"], replace:false }
 *   en rueda: último en el campo 6
 *   fuera de rueda: cierre del día en el campo 15 y cierre anterior en el 19
 *   ej. M:rx_DDF_DLR_SPOT|...|1618|2026-12-16|||1625|2026-12-15
 */

const WebSocket = require('ws');
const axios = require('axios');

const DEFAULT_WS = 'wss://visordeprecios.a3mercados.com.ar/ws';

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

function parseMarketDataTick(line) {
  if (!line || !line.startsWith('M:')) return null;
  const parts = line.split('|');
  const topic = parts[0].slice(2);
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
  if (price == null) return null;

  const fromClose = live == null;
  const asOf = live
    ? (liveAsOf || null)
    : (todaySettle?.date || prev?.date || null);

  return {
    topic,
    price,
    asOf,
    closePrice: prev?.price ?? null,
    closeDate: prev?.date ?? null,
    fromClose,
  };
}

function applyTick(tick) {
  const topicId = MD_TOPIC.replace(/^md\./, '');
  if (!tick || tick.topic !== topicId) return;

  cache = {
    price: tick.price,
    bid: cache.bid,
    ask: cache.ask,
    asOf: tick.asOf,
    closePrice: tick.closePrice ?? cache.closePrice,
    closeDate: tick.closeDate ?? cache.closeDate,
    fromClose: Boolean(tick.fromClose),
    topic: MD_TOPIC,
    updatedAt: Date.now(),
  };

  if (!tick.fromClose) {
    try {
      const { maybeRecordTick } = require('../services/tcIntradayRecorderService');
      maybeRecordTick(tick.price, tick.asOf);
    } catch { /* noop */ }
  }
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

function handleMessage(raw) {
  touchActivity();
  const text = raw.toString().trim();
  if (!text) return;

  const topicId = MD_TOPIC.replace(/^md\./, '');

  // Snapshot inicial: ["M:rx_DDF_DLR_SPOT|..."]
  if (text.startsWith('[')) {
    try {
      for (const line of JSON.parse(text)) {
        applyTick(parseMarketDataTick(line));
      }
    } catch { /* ignore */ }
    return;
  }

  // Actualizaciones en vivo: M:rx_DDF_DLR_SPOT|... (sin array)
  if (text.startsWith('M:')) {
    applyTick(parseMarketDataTick(text));
    return;
  }

  // A veces viene prefijado (ej. en reenvíos)
  const line = text.includes('M:') ? text.slice(text.indexOf('M:')) : null;
  if (line?.startsWith(`M:${topicId}`)) {
    applyTick(parseMarketDataTick(line.split('\n')[0]));
  }
}

function scheduleReconnect(ms = 5000) {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, ms);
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
    const url = `${wsBase}?session_id=&conn_id=`;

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
        topics: [MD_TOPIC],
        replace: false,
      }));
      console.log(`[A3-WS] Suscrito a ${MD_TOPIC} (Últ Dólar USA en pantalla)`);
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

function isConnected() {
  return ws?.readyState === WebSocket.OPEN;
}

function getLastMessageAgeMs() {
  return lastMessageAt > 0 ? Date.now() - lastMessageAt : null;
}

if (ENABLED) connect();

module.exports = {
  getDolarUsaUlt,
  isConnected,
  getLastMessageAgeMs,
  forceReconnect,
  MD_TOPIC,
};
