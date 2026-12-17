const fs = require('fs');
const path = require('path');
const Parser = require('rss-parser');
const { filterAndRank, scoreItems } = require('./relevanceService');
const { dedupeNews, normalizeLink } = require('./newsDedupService');
const { enrichNewsWithImages } = require('./newsImageService');
const { extractRssImage, normalizeRssImageUrl } = require('../utils/rssImage');
const { fetchInfobaeNews } = require('../providers/infobaeProvider');
const { fetchIprofesionalNews } = require('../providers/iprofesionalProvider');
const { fetchCronistaNews } = require('../providers/cronistaProvider');

const parser = new Parser({
  timeout: 8000,
  headers: { 'User-Agent': 'DashboardTC/1.0 (news aggregator)' },
  customFields: {
    item: [
      ['media:content', 'mediaContent', { keepArray: true }],
      ['media:thumbnail', 'mediaThumbnail', { keepArray: true }],
      ['content:encoded', 'contentEncoded'],
    ],
  },
});

function stripHtml(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/\(function\s*\([\s\S]*$/g, ' ')
    .replace(/GoogleAnalyticsObject[\s\S]*$/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
}

const RSS_FEEDS = [
  { url: 'https://eleconomista.com.ar/economia/feed/', source: 'El Economista' },
  { url: 'https://eleconomista.com.ar/finanzas/feed/', source: 'El Economista Finanzas' },
  // economia.xml de Ámbito suele timeout; el home responde y se filtra por tema abajo
  { url: 'https://www.ambito.com/rss/pages/home.xml', source: 'Ámbito Financiero', economyOnly: true },
  { url: 'https://www.lanacion.com.ar/arc/outboundfeeds/rss/category/economia/?outputType=xml', source: 'La Nación Economía' },
  { url: 'https://www.clarin.com/rss/economia/', source: 'Clarín Economía' },
  { url: 'https://www.perfil.com/feed/economia', source: 'Perfil Economía' },
  { url: 'https://www.cronista.com/arc/outboundfeeds/rss/category/economia-politica/?outputType=xml', source: 'El Cronista Economía' },
];

const ECONOMY_TITLE_RE = /d[oó]lar|bcra|fmi|bonos?|riesgo\s*pa[ií]s|reservas|inflaci[oó]n|export|import|super[aá]vit|d[eé]ficit|caputo|milei|merval|mep|ccl|mayorista|deuda|desembolso|tipo de cambio|cepo|crawling|liquidaci[oó]n|agro|soja|mercado|econom[ií]a|finanzas/i;

const CACHE_TTL_MS = 5 * 60 * 1000;
const NEWS_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const BOARD_FILE = path.join(__dirname, '../../data/news-board.json');
const BOARD_LIMIT = 48;
const ROTATE_MS = 30 * 60 * 1000;
const WINDOW_START_MIN = 7 * 60;
const WINDOW_END_MIN = 19 * 60;

function parsePubDateMs(raw) {
  if (!raw) return null;
  const t = new Date(raw).getTime();
  return Number.isFinite(t) ? t : null;
}

/** Solo noticias publicadas en las últimas 24 horas (fecha RSS/HTML válida). */
function filterLast24Hours(items) {
  const cutoff = Date.now() - NEWS_MAX_AGE_MS;
  return items.filter(item => {
    const t = parsePubDateMs(item.pubDate);
    return t != null && t >= cutoff;
  });
}

let cache = {
  data: null,
  fetchedAt: 0,
};

async function fetchFeed(feed) {
  try {
    const parsed = await parser.parseURL(feed.url);
    let items = parsed.items.map(item => ({
      title: item.title || '',
      summary: stripHtml(item.contentSnippet || item.description || item.summary || ''),
      link: item.link || item.guid || '',
      pubDate: item.isoDate || item.pubDate || new Date().toISOString(),
      source: feed.source,
      rssImage: normalizeRssImageUrl(extractRssImage(item)),
    }));
    if (feed.economyOnly) {
      items = items.filter(i => ECONOMY_TITLE_RE.test(`${i.title} ${i.summary} ${i.link}`));
    }
    return items;
  } catch (err) {
    console.warn('[news-rss]', feed.source, err.message);
    return [];
  }
}

async function fetchAllNews() {
  const [rssResults, infobaeItems, iProItems, cronistaItems] = await Promise.all([
    Promise.allSettled(RSS_FEEDS.map(f => fetchFeed(f))),
    fetchInfobaeNews(),
    fetchIprofesionalNews(),
    fetchCronistaNews(),
  ]);

  const rssItems = rssResults.flatMap(r => (r.status === 'fulfilled' ? r.value : []));
  const allItems = [...rssItems, ...infobaeItems, ...iProItems, ...cronistaItems]
    .filter(item => item.link && item.title);
  const recentItems = filterLast24Hours(allItems);

  const scored = scoreItems(recentItems);
  const deduped = dedupeNews(scored);
  const ranked = filterAndRank(deduped, { minScore: 1, limit: 72, maxPerSource: 12 });
  return enrichNewsWithImages(ranked);
}

async function getNews({ force = false } = {}) {
  const now = Date.now();
  if (!force && cache.data && now - cache.fetchedAt < CACHE_TTL_MS) {
    return { items: cache.data, cached: true };
  }

  try {
    const items = await fetchAllNews();
    cache = { data: items, fetchedAt: now };
    return { items, cached: false };
  } catch (err) {
    if (cache.data) {
      return { items: cache.data, cached: true, stale: true, error: err.message };
    }
    throw err;
  }
}

function artClock(now = Date.now()) {
  const art = new Date(now - 3 * 60 * 60 * 1000);
  return {
    day: art.getUTCDay(),
    minutes: art.getUTCHours() * 60 + art.getUTCMinutes(),
    art,
  };
}

/** Semana editorial: lunes 07:00 ART hasta el lunes siguiente 07:00. */
function editionWeekId(now = Date.now()) {
  const { art, day, minutes } = artClock(now);
  let back = (day + 6) % 7;
  if (back === 0 && minutes < WINDOW_START_MIN) back = 7;
  const monday = new Date(art.getTime());
  monday.setUTCDate(monday.getUTCDate() - back);
  return monday.toISOString().slice(0, 10);
}

function inNewsWindow(now = Date.now()) {
  const { minutes } = artClock(now);
  return minutes >= WINDOW_START_MIN && minutes <= WINDOW_END_MIN;
}

function readBoard() {
  try {
    if (!fs.existsSync(BOARD_FILE)) return null;
    const data = JSON.parse(fs.readFileSync(BOARD_FILE, 'utf8'));
    if (!data || !Array.isArray(data.items)) return null;
    return data;
  } catch {
    return null;
  }
}

function writeBoard(board) {
  try {
    const dir = path.dirname(BOARD_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(BOARD_FILE, JSON.stringify(board, null, 2));
  } catch { /* disco de solo lectura */ }
}

function sameStory(a, b) {
  const la = normalizeLink(a?.link);
  const lb = normalizeLink(b?.link);
  if (la && lb && la === lb) return true;
  const ta = String(a?.title || '').trim().toLowerCase();
  const tb = String(b?.title || '').trim().toLowerCase();
  return ta.length > 24 && ta === tb;
}

function leadOf(items) {
  if (!items?.length) return null;
  return [...items].sort(byInterest)[0];
}

function byInterest(a, b) {
  const scoreDiff = (b.score ?? 0) - (a.score ?? 0);
  if (scoreDiff !== 0) return scoreDiff;
  return new Date(b.pubDate || 0) - new Date(a.pubDate || 0);
}

/** La nota nueva es la más interesante: pasa a portada. */
function shouldBeCover(item, lead) {
  if (!lead) return true;
  const score = item.score ?? 0;
  const leadScore = lead.score ?? 0;
  if (score > leadScore) return true;
  if (score === leadScore && item.impact === 'muy_alto') {
    return new Date(item.pubDate || 0) > new Date(lead.pubDate || 0);
  }
  return false;
}

function weakestIndex(items, protect) {
  let idx = -1;
  for (let i = 0; i < items.length; i++) {
    if (protect && sameStory(items[i], protect)) continue;
    if (idx < 0) {
      idx = i;
      continue;
    }
    const cur = items[i];
    const weak = items[idx];
    const curScore = cur.score ?? 0;
    const weakScore = weak.score ?? 0;
    const curHot = cur.impact === 'muy_alto' || cur.impact === 'alto';
    const weakHot = weak.impact === 'muy_alto' || weak.impact === 'alto';
    if (curScore < weakScore || (curScore === weakScore && weakHot && !curHot)) idx = i;
    else if (curScore === weakScore && curHot === weakHot && new Date(cur.pubDate || 0) < new Date(weak.pubDate || 0)) idx = i;
  }
  return idx;
}

/**
 * Mete notas nuevas en la edición.
 * - Más interesante que la portada → entra primera y el resto se reordena.
 * - Interesante pero no tanto → reemplaza a la más floja.
 * Las que siguen siendo interesantes no se borran salvo que la edición esté llena.
 */
function rotateBoard(items, newcomers, limit = BOARD_LIMIT) {
  const board = [...(items || [])];
  let promoted = null;
  let swapped = 0;

  const fresh = [...(newcomers || [])]
    .filter(n => n?.link && n?.title && !board.some(b => sameStory(b, n)))
    .sort(byInterest);

  for (const item of fresh) {
    const lead = leadOf(board);
    if (shouldBeCover(item, lead)) {
      board.push(item);
      promoted = item;
      while (board.length > limit) {
        const drop = weakestIndex(board, item);
        if (drop < 0) break;
        board.splice(drop, 1);
      }
      continue;
    }
    if (board.length < limit) {
      board.push(item);
      continue;
    }
    const weakAt = weakestIndex(board, null);
    if (weakAt >= 0 && (item.score ?? 0) > (board[weakAt].score ?? 0)) {
      board[weakAt] = item;
      swapped += 1;
    }
  }

  board.sort(byInterest);
  return { items: board, promoted, swapped };
}

/**
 * Portada de la semana (lunes a lunes).
 * Entre las 7:00 y las 19:00 ART se revisa cada 30 minutos.
 */
async function getNewsForDashboard() {
  const now = Date.now();
  const weekId = editionWeekId(now);
  const windowOpen = inNewsWindow(now);
  let stored = readBoard();
  const sameWeek = stored?.weekId === weekId;
  const due = !stored?.lastRotationAt || now - stored.lastRotationAt >= ROTATE_MS;
  const empty = !sameWeek || !stored.items?.length;

  if (!empty && !(windowOpen && due)) {
    const items = [...stored.items].sort(byInterest);
    return {
      items,
      cached: true,
      weekId,
      windowOpen,
      lastRotationAt: stored.lastRotationAt || null,
    };
  }

  let freshItems = [];
  try {
    const fresh = await getNews({ force: windowOpen && due });
    freshItems = fresh.items || [];
  } catch (err) {
    if (sameWeek && stored?.items?.length) {
      return {
        items: [...stored.items].sort(byInterest),
        cached: true,
        stale: true,
        error: err.message,
        weekId,
        windowOpen,
      };
    }
    throw err;
  }

  const base = sameWeek ? stored.items : [];
  const rotated = empty
    ? { items: [...freshItems].sort(byInterest).slice(0, BOARD_LIMIT), promoted: null, swapped: 0 }
    : rotateBoard(base, freshItems, BOARD_LIMIT);

  const board = {
    weekId,
    updatedAt: new Date(now).toISOString(),
    lastRotationAt: now,
    items: rotated.items,
  };
  writeBoard(board);

  if (rotated.promoted) {
    console.log(`[news-board] portada: ${String(rotated.promoted.title || '').slice(0, 80)}`);
  } else if (rotated.swapped) {
    console.log(`[news-board] ${rotated.swapped} nota(s) floja(s) reemplazada(s)`);
  }

  return {
    items: rotated.items,
    cached: false,
    weekId,
    windowOpen,
    promoted: Boolean(rotated.promoted),
    swapped: rotated.swapped,
    lastRotationAt: now,
  };
}

module.exports = { getNews, getNewsForDashboard, rotateBoard, editionWeekId, inNewsWindow };
