/**
 * Dirección de sesión unificada para estimación, evaluación y UI.
 *
 * Referencia canónica: cierre de la rueda hábil anterior → cierre de hoy.
 * (No se usa apertura → cierre: mezclar ambas definiciones inflaba el soft-hit
 * y ocultaba fallos duros, p. ej. bajista 0/8 en historial vs 2/8 en memoria.)
 *
 * Lateral: |var %| < DIRECTION_LATERAL_PCT.
 */

const DIRECTION_LATERAL_PCT = 0.1;
const DIRECTION_REF = 'prev_close';

/**
 * @param {number|null|undefined} from  referencia (cierre anterior)
 * @param {number|null|undefined} to    cierre (o precio a evaluar)
 * @returns {{ direction: 'alcista'|'bajista'|'lateral'|null, pct: number|null }}
 */
function classifyDirection(from, to) {
  if (from == null || to == null || !(Number(from) > 0)) {
    return { direction: null, pct: null };
  }
  const pct = +(((Number(to) - Number(from)) / Number(from)) * 100).toFixed(3);
  if (Math.abs(pct) < DIRECTION_LATERAL_PCT) return { direction: 'lateral', pct };
  return { direction: pct > 0 ? 'alcista' : 'bajista', pct };
}

/**
 * Acierto duro = misma dirección.
 * Parcial = uno de los dos es lateral (soft contribution).
 * Error = alcista vs bajista.
 */
function verdict(predicted, actual) {
  if (!predicted || !actual) return 'pendiente';
  if (predicted === actual) return 'acierto';
  if (predicted === 'lateral' || actual === 'lateral') return 'parcial';
  return 'error';
}

/**
 * Agrega métricas soft (hitPct: acierto + 0.5·parcial) y hard (hardHitPct: solo acierto).
 * @param {Array<{ verdict: string, changePct?: number|null }>} rows
 */
function packBiasBucket(rows) {
  const n = rows.length;
  if (!n) return null;
  const acierto = rows.filter(r => r.verdict === 'acierto').length;
  const parcial = rows.filter(r => r.verdict === 'parcial').length;
  const error = rows.filter(r => r.verdict === 'error').length;
  const pcts = rows.map(r => r.changePct).filter(v => v != null && Number.isFinite(Number(v)));
  const avg = pcts.length
    ? +((pcts.reduce((a, b) => a + Number(b), 0) / pcts.length).toFixed(2))
    : null;
  return {
    n,
    acierto,
    parcial,
    error,
    /** Soft: cuenta parciales a mitad */
    hitPct: Math.round(((acierto + parcial * 0.5) / n) * 100),
    softHitPct: Math.round(((acierto + parcial * 0.5) / n) * 100),
    /** Hard: solo coincidencia exacta de dirección */
    hardHitPct: Math.round((acierto / n) * 100),
    avgChangePct: avg,
  };
}

/**
 * Totales de veredictos + tasas soft/hard + breakdown por bias predicho.
 * @param {Array<{ todayBias?: string, score?: { today?: { verdict?: string }, nextDays?: { verdict?: string } } }>} rows
 */
function tallyScores(rows) {
  const acc = {
    today: { acierto: 0, parcial: 0, error: 0, pendiente: 0 },
    nextDays: { acierto: 0, parcial: 0, error: 0, pendiente: 0 },
  };
  const byPredicted = {
    alcista: [],
    bajista: [],
    lateral: [],
  };

  for (const r of rows) {
    const todayV = r.score?.today?.verdict || 'pendiente';
    const nextV = r.score?.nextDays?.verdict || 'pendiente';
    acc.today[todayV] = (acc.today[todayV] || 0) + 1;
    acc.nextDays[nextV] = (acc.nextDays[nextV] || 0) + 1;

    const bias = r.todayBias || r.analysis?.todayBias;
    if (bias && byPredicted[bias] && todayV !== 'pendiente') {
      byPredicted[bias].push({
        verdict: todayV,
        changePct: r.score?.today?.changePct ?? null,
      });
    }
  }

  const softRate = (g) => {
    const done = g.acierto + g.parcial + g.error;
    return done ? +(((g.acierto + g.parcial * 0.5) / done) * 100).toFixed(0) : null;
  };
  const hardRate = (g) => {
    const done = g.acierto + g.parcial + g.error;
    return done ? +((g.acierto / done) * 100).toFixed(0) : null;
  };

  const todayDone = acc.today.acierto + acc.today.parcial + acc.today.error;
  const nextDone = acc.nextDays.acierto + acc.nextDays.parcial + acc.nextDays.error;

  return {
    ...acc,
    /** Soft (legacy alias) */
    todayPct: softRate(acc.today),
    nextDaysPct: softRate(acc.nextDays),
    todaySoftPct: softRate(acc.today),
    nextDaysSoftPct: softRate(acc.nextDays),
    todayHardPct: hardRate(acc.today),
    nextDaysHardPct: hardRate(acc.nextDays),
    todayEvaluated: todayDone,
    nextDaysEvaluated: nextDone,
    todayPending: acc.today.pendiente,
    nextDaysPending: acc.nextDays.pendiente,
    total: rows.length,
    byBias: {
      alcista: packBiasBucket(byPredicted.alcista),
      bajista: packBiasBucket(byPredicted.bajista),
      lateral: packBiasBucket(byPredicted.lateral),
    },
    directionRef: DIRECTION_REF,
    lateralPct: DIRECTION_LATERAL_PCT,
  };
}

module.exports = {
  DIRECTION_LATERAL_PCT,
  DIRECTION_REF,
  classifyDirection,
  verdict,
  packBiasBucket,
  tallyScores,
};
