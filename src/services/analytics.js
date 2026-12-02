import { db } from '../db.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Helper to inject an optional app_id filter into a SQL fragment.
 * Returns { sql, params } where the caller can do `WHERE x = ? ${sql}`.
 *
 * If `appId` is null/undefined → no filter is applied (= all apps).
 */
function appFilter(appId, table = '') {
  if (!appId) return { sql: '', params: [] };
  const col = table ? `${table}.app_id` : 'app_id';
  return { sql: ` AND ${col} = ?`, params: [appId] };
}

/**
 * Helper to inject an environment filter (Production / Sandbox).
 *
 *  - env === 'all' or '*'           → no filter (combined totals)
 *  - env === 'sandbox'              → WHERE environment = 'SANDBOX'
 *  - any other value (incl. omitted)→ WHERE environment = 'PRODUCTION'
 *
 * Defaulting to PRODUCTION matches user expectations: dashboards should not
 * conflate test transactions with real revenue. Callers that explicitly want
 * the combined view must pass env='all'.
 */
function envFilter(env, table = '') {
  const e = (env == null ? '' : String(env)).toLowerCase().trim();
  if (e === 'all' || e === '*') return { sql: '', params: [] };
  const target = e === 'sandbox' ? 'SANDBOX' : 'PRODUCTION';
  const col = table ? `${table}.environment` : 'environment';
  return { sql: ` AND ${col} = ?`, params: [target] };
}

/** Normalize whatever the API received → canonical token. */
export function normalizeEnv(env) {
  const e = (env == null ? '' : String(env)).toLowerCase().trim();
  if (e === 'all' || e === '*') return 'all';
  if (e === 'sandbox') return 'sandbox';
  return 'production';
}

/** Period_type'e göre aylık normalize edilmiş gelir (USD). */
function monthlyNormalizedUsd(row) {
  const price = row.current_price_usd || 0;
  if (!price) return 0;
  switch (row.period_type) {
    case 'NORMAL':
    case 'MONTHLY':
      return price;
    case 'ANNUAL':
    case 'YEARLY':
      return price / 12;
    case 'WEEKLY':
      return (price * 52) / 12;
    case 'LIFETIME':
      return 0;
    case 'TRIAL':
    case 'INTRO':
      return 0;
    default:
      return price;
  }
}

/** Güncel KPI'lar (opsiyonel app_id + env filtresiyle). */
export function kpis(appId = null, env = 'production', mrrSeries = null) {
  const now = Date.now();
  const fSubsApp = appFilter(appId);
  const fSubsEnv = envFilter(env);
  const fEvApp = appFilter(appId);
  const fEvEnv = envFilter(env);

  const subsWhere = `${fSubsApp.sql}${fSubsEnv.sql}`;
  const subsParamsTail = [...fSubsApp.params, ...fSubsEnv.params];
  const evWhere = `${fEvApp.sql}${fEvEnv.sql}`;
  const evParamsTail = [...fEvApp.params, ...fEvEnv.params];

  const activeSubs = db.prepare(`
    SELECT * FROM subscribers
    WHERE status IN ('active','paused','billing_issue')
      AND (expiration_ms IS NULL OR expiration_ms > ?)
      ${subsWhere}
  `).all(now, ...subsParamsTail);

  const payingActive = activeSubs.filter(s => s.period_type !== 'TRIAL' && (s.current_price_usd || 0) > 0);

  const history = mrrSeries || mrrHistory(30, appId, env);
  const mrr = history.length ? history[history.length - 1].mrr : 0;
  const mrrPrev = history.length ? history[0].mrr : 0;
  const arr = mrr * 12;
  const trials = activeSubs.filter(s => s.period_type === 'TRIAL').length;

  const last30 = utcDayStart(now) - 29 * DAY_MS;
  const prev30 = last30 - 30 * DAY_MS;
  const nextDay = last30 + 30 * DAY_MS;

  const firstApp = appFilter(appId, 'e');
  const firstEnv = envFilter(env, 'e');
  const countFirst = (fromMs, toMs) => db.prepare(`
    WITH firsts AS (
      SELECT e.app_id AS app_id, e.app_user_id AS app_user_id, MIN(e.event_timestamp_ms) AS first_ms
      FROM events e
      WHERE e.type = 'INITIAL_PURCHASE' AND e.event_timestamp_ms > 0
        ${firstApp.sql}${firstEnv.sql}
      GROUP BY e.app_id, e.app_user_id
    )
    SELECT COUNT(*) AS c FROM firsts
    WHERE first_ms >= ? ${toMs == null ? '' : 'AND first_ms < ?'}
  `).get(...firstApp.params, ...firstEnv.params, ...(toMs == null ? [fromMs] : [fromMs, toMs])).c;

  const newSubs30 = countFirst(last30, nextDay);
  const newSubsPrev = countFirst(prev30, last30);

  const churned30 = db.prepare(`
    SELECT COUNT(DISTINCT app_id || '|' || IFNULL(app_user_id, '')) AS c FROM events
    WHERE type = 'EXPIRATION' AND event_timestamp_ms >= ? AND event_timestamp_ms < ? ${evWhere}
  `).get(last30, nextDay, ...evParamsTail).c;

  const revenue30 = db.prepare(`
    SELECT COALESCE(SUM(price_usd),0) AS s FROM events
    WHERE type IN ('INITIAL_PURCHASE','RENEWAL','NON_RENEWING_PURCHASE')
      AND event_timestamp_ms >= ? AND event_timestamp_ms < ? ${evWhere}
  `).get(last30, nextDay, ...evParamsTail).s;

  const refunds30 = db.prepare(`
    SELECT COALESCE(SUM(ABS(price_usd)),0) AS s FROM events
    WHERE type = 'REFUND' AND event_timestamp_ms >= ? AND event_timestamp_ms < ? ${evWhere}
  `).get(last30, nextDay, ...evParamsTail).s;

  const starting30 = activeSubs.length + churned30 - newSubs30;
  const churnRate = starting30 > 0 ? (churned30 / starting30) * 100 : 0;

  const trialEver = db.prepare(`SELECT COUNT(*) AS c FROM subscribers WHERE ever_trial = 1 ${subsWhere}`).get(...subsParamsTail).c;
  const trialConverted = db.prepare(`SELECT COUNT(*) AS c FROM subscribers WHERE trial_converted = 1 ${subsWhere}`).get(...subsParamsTail).c;
  const trialConversionRate = trialEver > 0 ? (trialConverted / trialEver) * 100 : 0;

  const avgLtv = db.prepare(`SELECT COALESCE(AVG(ltv_usd),0) AS a FROM subscribers WHERE 1=1 ${subsWhere}`).get(...subsParamsTail).a;

  const totalRevenue = db.prepare(`
    SELECT COALESCE(SUM(price_usd),0) AS s FROM events
    WHERE type IN ('INITIAL_PURCHASE','RENEWAL','NON_RENEWING_PURCHASE') ${evWhere}
  `).get(...evParamsTail).s;
  const totalRefunds = db.prepare(`
    SELECT COALESCE(SUM(ABS(price_usd)),0) AS s FROM events WHERE type = 'REFUND' ${evWhere}
  `).get(...evParamsTail).s;

  return {
    app_id: appId || null,
    environment: normalizeEnv(env),
    mrr: Number(mrr.toFixed(2)),
    mrr_delta_pct: mrrPrev ? Number((((mrr - mrrPrev) / mrrPrev) * 100).toFixed(1)) : null,
    arr: Number(arr.toFixed(2)),
    active_subscribers: activeSubs.length,
    paying_subscribers: payingActive.length,
    trial_subscribers: trials,
    new_subs_30d: newSubs30,
    new_subs_growth_pct: newSubsPrev > 0 ? Number((((newSubs30 - newSubsPrev) / newSubsPrev) * 100).toFixed(1)) : null,
    churned_30d: churned30,
    churn_rate_30d_pct: Number(churnRate.toFixed(2)),
    revenue_30d: Number(revenue30.toFixed(2)),
    refunds_30d: Number(refunds30.toFixed(2)),
    net_revenue_30d: Number((revenue30 - refunds30).toFixed(2)),
    avg_ltv_usd: Number(avgLtv.toFixed(2)),
    trial_conversion_pct: Number(trialConversionRate.toFixed(2)),
    total_revenue: Number(totalRevenue.toFixed(2)),
    total_refunds: Number(totalRefunds.toFixed(2)),
    updated_at: now,
  };
}

/** Son N gün için günlük seri (env filter ile). */
export function daily(days = 30, appId = null, env = 'production') {
  const now = new Date();
  const result = [];
  const start = new Date(now.getTime() - (days - 1) * DAY_MS);
  start.setUTCHours(0, 0, 0, 0);
  const fA = appFilter(appId);
  const fE = envFilter(env);

  const revenueRows = db.prepare(`
    SELECT
      CAST((event_timestamp_ms / 86400000) AS INTEGER) AS day,
      SUM(CASE WHEN type IN ('INITIAL_PURCHASE','RENEWAL','NON_RENEWING_PURCHASE') THEN price_usd ELSE 0 END) AS revenue,
      SUM(CASE WHEN type = 'REFUND' THEN ABS(price_usd) ELSE 0 END) AS refunds,
      SUM(CASE WHEN type IN ('INITIAL_PURCHASE','RENEWAL','NON_RENEWING_PURCHASE') AND environment = 'PRODUCTION' THEN price_usd ELSE 0 END) AS prod_revenue,
      SUM(CASE WHEN type = 'REFUND' AND environment = 'PRODUCTION' THEN ABS(price_usd) ELSE 0 END) AS prod_refunds,
      SUM(CASE WHEN type IN ('INITIAL_PURCHASE','RENEWAL','NON_RENEWING_PURCHASE') AND environment = 'SANDBOX' THEN price_usd ELSE 0 END) AS sandbox_revenue,
      SUM(CASE WHEN type = 'REFUND' AND environment = 'SANDBOX' THEN ABS(price_usd) ELSE 0 END) AS sandbox_refunds,
      SUM(CASE WHEN type = 'INITIAL_PURCHASE' THEN 1 ELSE 0 END) AS new_subs,
      SUM(CASE WHEN type = 'RENEWAL' THEN 1 ELSE 0 END) AS renewals,
      SUM(CASE WHEN type IN ('EXPIRATION','BILLING_ISSUE') THEN 1 ELSE 0 END) AS churned,
      SUM(CASE WHEN type = 'CANCELLATION' THEN 1 ELSE 0 END) AS cancellations
    FROM events
    WHERE event_timestamp_ms >= ? ${fA.sql}${fE.sql}
    GROUP BY day
  `).all(start.getTime(), ...fA.params, ...fE.params);

  const map = new Map(revenueRows.map(r => [r.day, r]));
  const firstApp = appFilter(appId, 'e');
  const firstEnv = envFilter(env, 'e');
  const firstRows = db.prepare(`
    WITH firsts AS (
      SELECT e.app_id AS app_id, e.app_user_id AS app_user_id, MIN(e.event_timestamp_ms) AS first_ms
      FROM events e
      WHERE e.type = 'INITIAL_PURCHASE' AND e.event_timestamp_ms > 0
        ${firstApp.sql}${firstEnv.sql}
      GROUP BY e.app_id, e.app_user_id
    )
    SELECT CAST(first_ms / 86400000 AS INTEGER) AS day, COUNT(*) AS c
    FROM firsts
    WHERE first_ms >= ?
    GROUP BY day
  `).all(...firstApp.params, ...firstEnv.params, start.getTime());
  const firstByDay = new Map(firstRows.map((row) => [row.day, row.c]));
  const churnRows = db.prepare(`
    SELECT CAST(event_timestamp_ms / 86400000 AS INTEGER) AS day,
           COUNT(DISTINCT app_id || '|' || IFNULL(app_user_id, '')) AS c
    FROM events
    WHERE type = 'EXPIRATION' AND event_timestamp_ms >= ? ${fA.sql}${fE.sql}
    GROUP BY day
  `).all(start.getTime(), ...fA.params, ...fE.params);
  const churnByDay = new Map(churnRows.map((row) => [row.day, row.c]));

  for (let i = 0; i < days; i++) {
    const d = new Date(start.getTime() + i * DAY_MS);
    const dayKey = Math.floor(d.getTime() / DAY_MS);
    const row = map.get(dayKey) || {};
    result.push({
      date: d.toISOString().slice(0, 10),
      revenue: Number((row.revenue || 0).toFixed(2)),
      refunds: Number((row.refunds || 0).toFixed(2)),
      net_revenue: Number(((row.revenue || 0) - (row.refunds || 0)).toFixed(2)),
      production_revenue: Number((row.prod_revenue || 0).toFixed(2)),
      production_refunds: Number((row.prod_refunds || 0).toFixed(2)),
      production_net_revenue: Number(((row.prod_revenue || 0) - (row.prod_refunds || 0)).toFixed(2)),
      sandbox_revenue: Number((row.sandbox_revenue || 0).toFixed(2)),
      sandbox_refunds: Number((row.sandbox_refunds || 0).toFixed(2)),
      sandbox_net_revenue: Number(((row.sandbox_revenue || 0) - (row.sandbox_refunds || 0)).toFixed(2)),
      new_subs: firstByDay.get(dayKey) || 0,
      renewals: row.renewals || 0,
      churned: churnByDay.get(dayKey) || 0,
      cancellations: row.cancellations || 0,
    });
  }

  return result;
}

/**
 * Daily revenue grouped by app — useful for the multi-app dashboard breakdown
 * view that shows each app's per-day net revenue side by side.
 *
 * Returns:
 *   {
 *     days:  ['2026-04-01', '2026-04-02', ...],
 *     apps:  [{ id, name, bundle_id, environment }, ...],
 *     rows:  [
 *       { date, total_net, by_app: { <app_id>: { revenue, refunds, net }, ... } },
 *       ...
 *     ],
 *     totals_by_app: { <app_id>: { revenue, refunds, net } },
 *     grand_total:   { revenue, refunds, net },
 *   }
 *
 * Days without activity are still emitted so the table can render a complete
 * timeline. Apps with zero activity in the window are NOT pruned — they show
 * up as `$0.00` columns to make multi-app comparison fair.
 */
export function dailyByApp(days = 30, env = 'production') {
  const now = new Date();
  const start = new Date(now.getTime() - (days - 1) * DAY_MS);
  start.setUTCHours(0, 0, 0, 0);
  const startMs = start.getTime();
  const fE = envFilter(env);

  const rows = db.prepare(`
    SELECT
      app_id,
      CAST((event_timestamp_ms / 86400000) AS INTEGER) AS day,
      SUM(CASE WHEN type IN ('INITIAL_PURCHASE','RENEWAL','NON_RENEWING_PURCHASE') THEN price_usd ELSE 0 END) AS revenue,
      SUM(CASE WHEN type = 'REFUND' THEN ABS(price_usd) ELSE 0 END) AS refunds
    FROM events
    WHERE event_timestamp_ms >= ? ${fE.sql}
    GROUP BY app_id, day
  `).all(startMs, ...fE.params);

  // Pull app metadata so we can render names, even if some apps had no events.
  const apps = db.prepare(`
    SELECT id, name, bundle_id, environment FROM apps ORDER BY id
  `).all();

  // Index rows by `${app_id}|${day}` for fast lookup.
  const idx = new Map();
  for (const r of rows) {
    idx.set(`${r.app_id || ''}|${r.day}`, r);
  }

  const totalsByApp = {};
  for (const a of apps) totalsByApp[a.id] = { revenue: 0, refunds: 0, net: 0 };

  const result = [];
  let grandRev = 0, grandRef = 0;

  for (let i = 0; i < days; i++) {
    const d = new Date(startMs + i * DAY_MS);
    const dayKey = Math.floor(d.getTime() / DAY_MS);
    const date = d.toISOString().slice(0, 10);
    const byApp = {};
    let totalNet = 0;

    for (const a of apps) {
      const r = idx.get(`${a.id}|${dayKey}`) || { revenue: 0, refunds: 0 };
      const revenue = Number((r.revenue || 0).toFixed(2));
      const refunds = Number((r.refunds || 0).toFixed(2));
      const net = Number((revenue - refunds).toFixed(2));
      byApp[a.id] = { revenue, refunds, net };
      totalsByApp[a.id].revenue = Number((totalsByApp[a.id].revenue + revenue).toFixed(2));
      totalsByApp[a.id].refunds = Number((totalsByApp[a.id].refunds + refunds).toFixed(2));
      totalsByApp[a.id].net     = Number((totalsByApp[a.id].net     + net    ).toFixed(2));
      grandRev += revenue;
      grandRef += refunds;
      totalNet += net;
    }

    result.push({
      date,
      total_net: Number(totalNet.toFixed(2)),
      by_app: byApp,
    });
  }

  return {
    days: result.map(r => r.date),
    apps,
    rows: result,
    totals_by_app: totalsByApp,
    grand_total: {
      revenue: Number(grandRev.toFixed(2)),
      refunds: Number(grandRef.toFixed(2)),
      net: Number((grandRev - grandRef).toFixed(2)),
    },
  };
}

export function mrrHistory(days = 30, appId = null, env = 'production') {
  const span = Math.min(365, Math.max(1, days));
  const tomorrow = utcDayStart(Date.now()) + DAY_MS;
  const start = tomorrow - span * DAY_MS;
  const snapsByUser = groupReplay(loadReplayEvents(tomorrow, appId, env))
    .map((group) => paidSnapshots(group.events).snaps);
  const series = [];
  for (let i = 0; i < span; i += 1) {
    const dayStart = start + i * DAY_MS;
    const at = dayStart + DAY_MS - 1;
    let mrr = 0;
    let active = 0;
    for (const snaps of snapsByUser) {
      mrr += mrrFromSnaps(snaps, at);
      if (entitledFromSnaps(snaps, at)) active += 1;
    }
    series.push({ date: isoDay(dayStart), mrr: money(mrr), active });
  }
  return series;
}

function entitledSql() {
  return `status IN ('active','paused','billing_issue') AND (expiration_ms IS NULL OR expiration_ms > ?)`;
}

export function productBreakdown(appId = null, env = 'production') {
  const fA = appFilter(appId);
  const fE = envFilter(env);
  const rows = db.prepare(`
    SELECT current_product_id AS product_id, period_type, current_price_usd
    FROM subscribers
    WHERE ${entitledSql()} AND current_product_id IS NOT NULL ${fA.sql}${fE.sql}
  `).all(Date.now(), ...fA.params, ...fE.params);
  const byProduct = new Map();
  for (const row of rows) {
    const acc = byProduct.get(row.product_id) || { product_id: row.product_id, subscribers: 0, gross_usd: 0 };
    acc.subscribers += 1;
    acc.gross_usd += monthlyNormalizedUsd(row);
    byProduct.set(row.product_id, acc);
  }
  return [...byProduct.values()]
    .map((row) => ({
      product_id: row.product_id,
      subscribers: row.subscribers,
      gross_usd: Number(row.gross_usd.toFixed(2)),
      avg_price_usd: Number((row.gross_usd / row.subscribers).toFixed(2)),
    }))
    .sort((a, b) => b.subscribers - a.subscribers);
}

export function countryBreakdown(appId = null, env = 'production') {
  const fA = appFilter(appId);
  const fE = envFilter(env);
  return db.prepare(`
    SELECT
      COALESCE(country_code,'??') AS country,
      COUNT(*) AS subscribers,
      COALESCE(SUM(ltv_usd),0) AS revenue_usd
    FROM subscribers
    WHERE ${entitledSql()} ${fA.sql}${fE.sql}
    GROUP BY country
    ORDER BY subscribers DESC
    LIMIT 25
  `).all(Date.now(), ...fA.params, ...fE.params).map(r => ({ ...r, revenue_usd: Number(r.revenue_usd.toFixed(2)) }));
}

export function churnReasons(days = 90, appId = null, env = 'production') {
  const since = Date.now() - days * DAY_MS;
  const fA = appFilter(appId);
  const fE = envFilter(env);
  return db.prepare(`
    SELECT
      COALESCE(cancel_reason, expiration_reason, 'UNKNOWN') AS reason,
      COUNT(*) AS count
    FROM events
    WHERE type IN ('CANCELLATION','EXPIRATION')
      AND event_timestamp_ms >= ? ${fA.sql}${fE.sql}
    GROUP BY reason
    ORDER BY count DESC
  `).all(since, ...fA.params, ...fE.params);
}

export function topSubscribers(limit = 10, appId = null, env = 'production') {
  const fA = appFilter(appId);
  const fE = envFilter(env);
  return db.prepare(`
    SELECT app_id, app_user_id, ltv_usd, renewals_count, current_product_id, status, country_code, first_seen_ms
    FROM subscribers
    WHERE 1=1 ${fA.sql}${fE.sql}
    ORDER BY ltv_usd DESC
    LIMIT ?
  `).all(...fA.params, ...fE.params, limit);
}

export function storeBreakdown(appId = null, env = 'production') {
  const fA = appFilter(appId);
  const fE = envFilter(env);
  return db.prepare(`
    SELECT COALESCE(store,'UNKNOWN') AS store, COUNT(*) AS subscribers,
           COALESCE(SUM(current_price_usd),0) AS gross_usd
    FROM subscribers
    WHERE ${entitledSql()} ${fA.sql}${fE.sql}
    GROUP BY store
    ORDER BY subscribers DESC
  `).all(Date.now(), ...fA.params, ...fE.params).map(r => ({ ...r, gross_usd: Number(r.gross_usd.toFixed(2)) }));
}

const REVENUE_TYPES = `('INITIAL_PURCHASE','RENEWAL','NON_RENEWING_PURCHASE')`;
const money = (v) => Number((Number(v) || 0).toFixed(2));

function utcDayStart(ms) {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function isoDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function parseIsoDay(iso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso || '')) return null;
  const ms = Date.parse(`${iso}T00:00:00Z`);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Resolve an inclusive date window. `to` is the last day included;
 * the returned `toExclusive` is the following midnight UTC.
 */
function resolveRange({ preset, from, to }) {
  const todayStart = utcDayStart(Date.now());
  const tomorrow = todayStart + DAY_MS;
  const key = String(preset || '30d').toLowerCase();

  if (key === 'custom') {
    let start = parseIsoDay(from);
    let end = parseIsoDay(to);
    if (start == null || end == null) return resolveRange({ preset: '30d' });
    if (end < start) [start, end] = [end, start];
    const maxSpan = 1825 * DAY_MS;
    if (end + DAY_MS - start > maxSpan) start = end + DAY_MS - maxSpan;
    return { preset: 'custom', fromMs: start, toExclusive: end + DAY_MS };
  }

  if (key === 'today') {
    return { preset: 'today', fromMs: todayStart, toExclusive: tomorrow };
  }

  if (key === 'mtd') {
    const d = new Date(todayStart);
    return { preset: 'mtd', fromMs: Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1), toExclusive: tomorrow };
  }

  if (key === 'ytd') {
    const year = new Date(todayStart).getUTCFullYear();
    return { preset: 'ytd', fromMs: Date.UTC(year, 0, 1), toExclusive: tomorrow };
  }

  if (key === 'all') {
    const min = db.prepare(`
      SELECT MIN(event_timestamp_ms) AS m FROM events WHERE event_timestamp_ms > 0
    `).get().m;
    const fromMs = min ? utcDayStart(min) : todayStart;
    return { preset: 'all', fromMs, toExclusive: tomorrow };
  }

  const days = { '7d': 7, '30d': 30, '90d': 90, '365d': 365 }[key] || 30;
  return { preset: days === 7 ? '7d' : days === 90 ? '90d' : days === 365 ? '365d' : '30d', fromMs: tomorrow - days * DAY_MS, toExclusive: tomorrow };
}

function bucketUnit(spanMs) {
  const days = spanMs / DAY_MS;
  if (days <= 62) return 'day';
  if (days <= 200) return 'week';
  return 'month';
}

function bucketStart(ms, unit, rangeStart) {
  if (unit === 'day') return utcDayStart(ms);
  if (unit === 'week') {
    const idx = Math.floor((utcDayStart(ms) - rangeStart) / (7 * DAY_MS));
    return rangeStart + Math.max(0, idx) * 7 * DAY_MS;
  }
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

function countryClause(country) {
  if (!country) return { sql: '', params: [] };
  if (country === '??') return { sql: ` AND (country_code IS NULL OR country_code = '')`, params: [] };
  return { sql: ` AND country_code = ?`, params: [String(country).toUpperCase().slice(0, 8)] };
}

function sumWindow(fromMs, toExclusive, extraSql, extraParams) {
  return db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN type IN ${REVENUE_TYPES} THEN COALESCE(price_usd,0) ELSE 0 END), 0) AS revenue,
      COALESCE(SUM(CASE WHEN type = 'REFUND' THEN ABS(COALESCE(price_usd,0)) ELSE 0 END), 0) AS refunds,
      COALESCE(SUM(CASE WHEN type = 'INITIAL_PURCHASE' THEN COALESCE(price_usd,0) ELSE 0 END), 0) AS new_revenue,
      COALESCE(SUM(CASE WHEN type = 'RENEWAL' THEN COALESCE(price_usd,0) ELSE 0 END), 0) AS renewal_revenue,
      COALESCE(SUM(CASE WHEN type = 'NON_RENEWING_PURCHASE' THEN COALESCE(price_usd,0) ELSE 0 END), 0) AS onetime_revenue,
      COALESCE(SUM(CASE WHEN type IN ${REVENUE_TYPES} THEN 1 ELSE 0 END), 0) AS transactions,
      COALESCE(SUM(CASE WHEN type = 'REFUND' THEN 1 ELSE 0 END), 0) AS refund_count
    FROM events
    WHERE event_timestamp_ms >= ? AND event_timestamp_ms < ? ${extraSql}
  `).get(fromMs, toExclusive, ...extraParams);
}

function withShare(rows) {
  const total = rows.reduce((sum, row) => sum + row.net, 0);
  return rows.map((row) => ({
    ...row,
    share_pct: total ? Number(((row.net / total) * 100).toFixed(1)) : 0,
  }));
}

/**
 * Revenue for an arbitrary window, with the same window before it for comparison.
 * App and country filters apply to the headline numbers. The app table ignores
 * the app filter, and the country table ignores the country filter, so both
 * breakdowns stay usable as drill-downs.
 */
export function revenueReport({ preset, from, to, appId = null, env = 'production', country = null } = {}) {
  const range = resolveRange({ preset, from, to });
  const span = range.toExclusive - range.fromMs;
  const unit = bucketUnit(span);
  const prevFrom = range.fromMs - span;
  const prevTo = range.fromMs;

  const fApp = appFilter(appId);
  const fEnv = envFilter(env);
  const fCountry = countryClause(country);
  const scopedSql = `${fApp.sql}${fEnv.sql}${fCountry.sql}`;
  const scopedParams = [...fApp.params, ...fEnv.params, ...fCountry.params];

  const current = sumWindow(range.fromMs, range.toExclusive, scopedSql, scopedParams);
  const previous = sumWindow(prevFrom, prevTo, scopedSql, scopedParams);
  const net = money(current.revenue - current.refunds);
  const prevNet = money(previous.revenue - previous.refunds);
  const delta = prevNet !== 0 ? Number((((net - prevNet) / Math.abs(prevNet)) * 100).toFixed(1)) : null;

  const dayRows = db.prepare(`
    SELECT
      CAST(event_timestamp_ms / 86400000 AS INTEGER) AS day,
      COALESCE(SUM(CASE WHEN type IN ${REVENUE_TYPES} THEN COALESCE(price_usd,0) ELSE 0 END), 0) AS revenue,
      COALESCE(SUM(CASE WHEN type = 'REFUND' THEN ABS(COALESCE(price_usd,0)) ELSE 0 END), 0) AS refunds
    FROM events
    WHERE event_timestamp_ms >= ? AND event_timestamp_ms < ? ${scopedSql}
    GROUP BY day
  `).all(range.fromMs, range.toExclusive, ...scopedParams);

  const byBucket = new Map();
  for (const row of dayRows) {
    const start = bucketStart(row.day * DAY_MS, unit, range.fromMs);
    const acc = byBucket.get(start) || { revenue: 0, refunds: 0 };
    acc.revenue += row.revenue || 0;
    acc.refunds += row.refunds || 0;
    byBucket.set(start, acc);
  }
  const series = [];
  if (unit === 'month') {
    let cursor = Date.UTC(new Date(range.fromMs).getUTCFullYear(), new Date(range.fromMs).getUTCMonth(), 1);
    while (cursor < range.toExclusive) {
      const acc = byBucket.get(cursor) || { revenue: 0, refunds: 0 };
      series.push({
        date: isoDay(cursor).slice(0, 7),
        revenue: money(acc.revenue),
        refunds: money(acc.refunds),
        net: money(acc.revenue - acc.refunds),
      });
      cursor = Date.UTC(new Date(cursor).getUTCFullYear(), new Date(cursor).getUTCMonth() + 1, 1);
    }
  } else {
    const step = unit === 'week' ? 7 * DAY_MS : DAY_MS;
    for (let cursor = range.fromMs; cursor < range.toExclusive; cursor += step) {
      const acc = byBucket.get(cursor) || { revenue: 0, refunds: 0 };
      series.push({
        date: isoDay(cursor),
        revenue: money(acc.revenue),
        refunds: money(acc.refunds),
        net: money(acc.revenue - acc.refunds),
      });
    }
  }

  const appNames = new Map(db.prepare(`SELECT id, name FROM apps`).all().map((a) => [a.id, a.name]));
  const appRows = db.prepare(`
    SELECT
      COALESCE(app_id, '') AS app_id,
      COALESCE(SUM(CASE WHEN type IN ${REVENUE_TYPES} THEN COALESCE(price_usd,0) ELSE 0 END), 0) AS revenue,
      COALESCE(SUM(CASE WHEN type = 'REFUND' THEN ABS(COALESCE(price_usd,0)) ELSE 0 END), 0) AS refunds,
      COALESCE(SUM(CASE WHEN type IN ${REVENUE_TYPES} THEN 1 ELSE 0 END), 0) AS transactions
    FROM events
    WHERE event_timestamp_ms >= ? AND event_timestamp_ms < ? ${fEnv.sql}${fCountry.sql}
    GROUP BY app_id
  `).all(range.fromMs, range.toExclusive, ...fEnv.params, ...fCountry.params);
  const byApp = withShare(appRows.map((row) => ({
    app_id: row.app_id,
    name: appNames.get(row.app_id) || row.app_id || 'Unknown',
    revenue: money(row.revenue),
    refunds: money(row.refunds),
    net: money(row.revenue - row.refunds),
    transactions: row.transactions || 0,
  })).sort((a, b) => b.net - a.net));

  const countryRows = db.prepare(`
    SELECT
      CASE WHEN country_code IS NULL OR country_code = '' THEN '??' ELSE country_code END AS country,
      COALESCE(SUM(CASE WHEN type IN ${REVENUE_TYPES} THEN COALESCE(price_usd,0) ELSE 0 END), 0) AS revenue,
      COALESCE(SUM(CASE WHEN type = 'REFUND' THEN ABS(COALESCE(price_usd,0)) ELSE 0 END), 0) AS refunds,
      COALESCE(SUM(CASE WHEN type IN ${REVENUE_TYPES} THEN 1 ELSE 0 END), 0) AS transactions
    FROM events
    WHERE event_timestamp_ms >= ? AND event_timestamp_ms < ? ${fApp.sql}${fEnv.sql}
    GROUP BY country
  `).all(range.fromMs, range.toExclusive, ...fApp.params, ...fEnv.params);
  const byCountry = withShare(countryRows.map((row) => ({
    country: row.country,
    revenue: money(row.revenue),
    refunds: money(row.refunds),
    net: money(row.revenue - row.refunds),
    transactions: row.transactions || 0,
  })).sort((a, b) => b.net - a.net).slice(0, 40));

  const productRows = db.prepare(`
    SELECT
      COALESCE(NULLIF(product_id, ''), '(none)') AS product_id,
      COALESCE(SUM(CASE WHEN type IN ${REVENUE_TYPES} THEN COALESCE(price_usd,0) ELSE 0 END), 0) AS revenue,
      COALESCE(SUM(CASE WHEN type = 'REFUND' THEN ABS(COALESCE(price_usd,0)) ELSE 0 END), 0) AS refunds,
      COALESCE(SUM(CASE WHEN type IN ${REVENUE_TYPES} THEN 1 ELSE 0 END), 0) AS transactions
    FROM events
    WHERE event_timestamp_ms >= ? AND event_timestamp_ms < ? ${scopedSql}
    GROUP BY product_id
  `).all(range.fromMs, range.toExclusive, ...scopedParams);
  const byProduct = withShare(productRows.map((row) => ({
    product_id: row.product_id,
    revenue: money(row.revenue),
    refunds: money(row.refunds),
    net: money(row.revenue - row.refunds),
    transactions: row.transactions || 0,
  })).sort((a, b) => b.net - a.net).slice(0, 30));

  return {
    preset: range.preset,
    bucket: unit,
    range: {
      from: isoDay(range.fromMs),
      to: isoDay(range.toExclusive - DAY_MS),
      days: Math.round(span / DAY_MS),
    },
    previous: {
      from: isoDay(prevFrom),
      to: isoDay(prevTo - DAY_MS),
      revenue: money(previous.revenue),
      refunds: money(previous.refunds),
      net: prevNet,
    },
    totals: {
      revenue: money(current.revenue),
      refunds: money(current.refunds),
      net,
      transactions: current.transactions || 0,
      refund_count: current.refund_count || 0,
      new_revenue: money(current.new_revenue),
      renewal_revenue: money(current.renewal_revenue),
      onetime_revenue: money(current.onetime_revenue),
      delta_pct: delta,
    },
    series,
    by_app: byApp,
    by_country: byCountry,
    by_product: byProduct,
    filters: { app_id: appId || null, country: country || null, env: normalizeEnv(env) },
  };
}

const PAYING_TYPES = new Set([
  'INITIAL_PURCHASE', 'RENEWAL', 'PRODUCT_CHANGE', 'UNCANCELLATION',
  'NON_RENEWING_PURCHASE', 'SUBSCRIPTION_EXTENDED', 'TEMPORARY_ENTITLEMENT_GRANT',
]);
const PRICE_RESET_TYPES = new Set(['INITIAL_PURCHASE', 'NON_RENEWING_PURCHASE']);
const RENEWAL_GRACE_MS = 48 * 60 * 60 * 1000;
const COHORT_HORIZONS = [0, 1, 2, 3, 4, 5, 6];

function mrrOf(price, period) {
  return monthlyNormalizedUsd({ current_price_usd: Number(price) || 0, period_type: period });
}

function blankReplay() {
  return { mrr: 0, expiration: null, everPaid: false, status: 'none', product: null, ts: null };
}

function foldEvent(state, ev) {
  const type = ev.type;
  if (PAYING_TYPES.has(type)) {
    const priced = Number(ev.price_usd) > 0;
    if (priced || PRICE_RESET_TYPES.has(type)) state.mrr = mrrOf(ev.price_usd, ev.period_type);
    if (ev.expiration_at_ms) state.expiration = ev.expiration_at_ms;
    if (ev.product_id) state.product = ev.product_id;
    if (state.mrr > 0) state.everPaid = true;
    state.status = 'active';
  } else if (type === 'EXPIRATION') {
    state.mrr = 0;
    state.status = 'expired';
    if (ev.expiration_at_ms) state.expiration = ev.expiration_at_ms;
  } else if (type === 'SUBSCRIPTION_PAUSED') {
    state.mrr = 0;
    state.status = 'paused';
  } else if (type === 'BILLING_ISSUE') {
    state.status = 'billing_issue';
  }
  state.ts = ev.event_timestamp_ms;
  return state;
}

function mrrNow(state, atMs) {
  if (!state || state.ts == null) return 0;
  if (state.expiration && state.expiration <= atMs) return 0;
  if (state.status === 'paused' || state.status === 'expired') return 0;
  return state.mrr || 0;
}

function loadReplayEvents(toExclusive, appId, env) {
  const fA = appFilter(appId);
  const fE = envFilter(env);
  return db.prepare(`
    SELECT app_id, app_user_id, type, period_type, price_usd,
           event_timestamp_ms, expiration_at_ms, product_id
    FROM events
    WHERE event_timestamp_ms > 0 AND event_timestamp_ms < ?
      ${fA.sql}${fE.sql}
    ORDER BY app_id, app_user_id, event_timestamp_ms, id
  `).all(toExclusive, ...fA.params, ...fE.params);
}

function groupReplay(rows) {
  const groups = [];
  let cur = null;
  for (const ev of rows) {
    const key = `${ev.app_id || ''}\0${ev.app_user_id || ''}`;
    if (!cur || cur.key !== key) {
      cur = { key, appId: ev.app_id || '', userId: ev.app_user_id || '', events: [] };
      groups.push(cur);
    }
    cur.events.push(ev);
  }
  return groups;
}

function appNameMap() {
  return new Map(db.prepare(`SELECT id, name FROM apps`).all().map((a) => [a.id, a.name]));
}

function emptyMove() {
  return {
    opening: 0, closing: 0, new: 0, reactivation: 0, expansion: 0, contraction: 0, churn: 0,
    counts: { new: 0, reactivation: 0, expansion: 0, contraction: 0, churn: 0 },
  };
}

function presentMove(raw) {
  const out = {
    opening: money(raw.opening),
    closing: money(raw.closing),
    new: money(raw.new),
    reactivation: money(raw.reactivation),
    expansion: money(raw.expansion),
    contraction: money(raw.contraction),
    churn: money(raw.churn),
    counts: raw.counts,
  };
  const summed = money(out.opening + out.new + out.reactivation + out.expansion - out.contraction - out.churn);
  const drift = money(out.closing - summed);
  if (drift > 0) {
    const plus = ['expansion', 'new', 'reactivation'].find((name) => out[name] > 0);
    if (plus) out[plus] = money(out[plus] + drift);
    else {
      const minus = ['churn', 'contraction'].find((name) => out[name] > 0);
      if (minus) out[minus] = money(out[minus] - drift);
      else out.opening = money(out.opening + drift);
    }
  } else if (drift < 0) {
    const minus = ['churn', 'contraction'].find((name) => out[name] > 0);
    if (minus) out[minus] = money(out[minus] - drift);
    else {
      const plus = ['opening', 'new', 'reactivation', 'expansion']
        .filter((name) => out[name] > 0)
        .sort((a, b) => out[b] - out[a])[0];
      if (plus) out[plus] = money(out[plus] + drift);
    }
  }
  out.net = money(out.closing - out.opening);
  return out;
}

function movementPoints(events, fromMs, toExclusive) {
  const state = blankReplay();
  let index = 0;
  while (index < events.length && events[index].event_timestamp_ms < fromMs) {
    foldEvent(state, events[index]);
    index += 1;
  }
  const everAtStart = !!state.everPaid;
  const points = [{ atMs: fromMs, mrr: mrrNow(state, fromMs) }];
  const push = (atMs, mrr) => {
    if (points[points.length - 1].mrr !== mrr) points.push({ atMs, mrr });
  };
  for (; index < events.length; index += 1) {
    const ev = events[index];
    if (ev.event_timestamp_ms >= toExclusive) break;
    const lastAt = points[points.length - 1].atMs;
    const expiredBeforeEvent = state.expiration
      && state.expiration > lastAt
      && state.expiration <= ev.event_timestamp_ms;
    const seamlessRenewal = expiredBeforeEvent
      && PAYING_TYPES.has(ev.type)
      && ev.event_timestamp_ms - state.expiration <= RENEWAL_GRACE_MS;
    if (expiredBeforeEvent && !seamlessRenewal) push(state.expiration, 0);
    foldEvent(state, ev);
    push(ev.event_timestamp_ms, mrrNow(state, ev.event_timestamp_ms));
  }
  const lastAt = points[points.length - 1].atMs;
  if (state.expiration && state.expiration > lastAt && state.expiration < toExclusive && points[points.length - 1].mrr !== 0) {
    push(state.expiration, 0);
  }
  return { points, everAtStart };
}

function addMovement(bucket, points, everAtStart) {
  let ever = everAtStart || points[0].mrr > 0;
  bucket.opening += points[0].mrr;
  bucket.closing += points[points.length - 1].mrr;
  for (let i = 1; i < points.length; i += 1) {
    const prev = points[i - 1].mrr;
    const next = points[i].mrr;
    if (prev === 0 && next > 0) {
      if (ever) {
        bucket.reactivation += next;
        bucket.counts.reactivation += 1;
      } else {
        bucket.new += next;
        bucket.counts.new += 1;
      }
      ever = true;
    } else if (prev > 0 && next === 0) {
      bucket.churn += prev;
      bucket.counts.churn += 1;
    } else if (next > prev) {
      bucket.expansion += next - prev;
      bucket.counts.expansion += 1;
    } else if (next < prev) {
      bucket.contraction += prev - next;
      bucket.counts.contraction += 1;
    }
  }
}

/**
 * MRR bridge reconstructed by replaying events. Cancellation does not remove
 * MRR; expiration does. Trials and lifetime purchases contribute 0.
 */
export function mrrMovement({ preset, from, to, appId = null, env = 'production' } = {}) {
  const range = resolveRange({ preset, from, to });
  const groups = groupReplay(loadReplayEvents(range.toExclusive, appId, env));
  const total = emptyMove();
  const byApp = new Map();
  for (const group of groups) {
    const { points, everAtStart } = movementPoints(group.events, range.fromMs, range.toExclusive);
    if (points[0].mrr === 0 && points[points.length - 1].mrr === 0 && points.length === 1) continue;
    addMovement(total, points, everAtStart);
    if (!byApp.has(group.appId)) byApp.set(group.appId, emptyMove());
    addMovement(byApp.get(group.appId), points, everAtStart);
  }
  const names = appNameMap();
  const apps = [...byApp.entries()]
    .map(([id, raw]) => ({ app_id: id, name: names.get(id) || id || 'Unknown', ...presentMove(raw) }))
    .sort((a, b) => b.closing - a.closing || b.opening - a.opening);
  return {
    preset: range.preset,
    range: {
      from: isoDay(range.fromMs),
      to: isoDay(range.toExclusive - DAY_MS),
      days: Math.round((range.toExclusive - range.fromMs) / DAY_MS),
    },
    ...presentMove(total),
    by_app: apps,
    basis: 'Replayed from events. Cancellation keeps MRR until expiration. Trials and lifetime purchases are not MRR.',
  };
}

function summarizeCash(rows, names, now, horizonMs) {
  const until = now + horizonMs;
  const subset = rows.filter((row) => row.expiration_ms <= until);
  const byApp = new Map();
  let amount = 0;
  for (const row of subset) {
    const price = Number(row.price) || 0;
    amount += price;
    const acc = byApp.get(row.app_id) || { amount: 0, count: 0 };
    acc.amount += price;
    acc.count += 1;
    byApp.set(row.app_id, acc);
  }
  return {
    amount: money(amount),
    count: subset.length,
    by_app: [...byApp.entries()]
      .map(([id, acc]) => ({
        app_id: id,
        name: names.get(id) || id || 'Unknown',
        amount: money(acc.amount),
        count: acc.count,
      }))
      .sort((a, b) => b.amount - a.amount),
  };
}

/** Next charge amount for subscribers set to renew, not monthly-normalized MRR. */
export function expectedCash({ appId = null, env = 'production' } = {}) {
  const now = Date.now();
  const until = now + 30 * DAY_MS;
  const fA = appFilter(appId);
  const fE = envFilter(env);
  const rows = db.prepare(`
    SELECT app_id, current_price_usd AS price, expiration_ms
    FROM subscribers
    WHERE will_renew = 1
      AND status = 'active'
      AND expiration_ms > ?
      AND expiration_ms <= ?
      AND COALESCE(current_price_usd, 0) > 0
      AND COALESCE(period_type, '') NOT IN ('TRIAL', 'INTRO', 'LIFETIME')
      ${fA.sql}${fE.sql}
  `).all(now, until, ...fA.params, ...fE.params);
  const names = appNameMap();
  const today = utcDayStart(now);
  const byDay = new Map();
  for (let i = 0; i < 30; i += 1) {
    const start = today + i * DAY_MS;
    byDay.set(isoDay(start), { date: isoDay(start), amount: 0, count: 0 });
  }
  for (const row of rows) {
    const key = isoDay(row.expiration_ms);
    const bucket = byDay.get(key);
    if (!bucket) continue;
    bucket.amount += Number(row.price) || 0;
    bucket.count += 1;
  }
  return {
    days_7: summarizeCash(rows, names, now, 7 * DAY_MS),
    days_30: summarizeCash(rows, names, now, 30 * DAY_MS),
    by_day: [...byDay.values()].map((day) => ({ ...day, amount: money(day.amount) })),
  };
}

function recoverableReason(row) {
  if (row.status === 'billing_issue') return 'billing_issue';
  if (row.status === 'paused') return 'paused';
  return 'cancelled';
}

/** Billing issues, pauses, and cancellations that have not expired yet. */
export function recoverable({ appId = null, env = 'production', limit = 200 } = {}) {
  const now = Date.now();
  const fA = appFilter(appId);
  const fE = envFilter(env);
  const cap = Math.min(500, Math.max(1, limit));
  const rows = db.prepare(`
    SELECT app_id, app_user_id, status, will_renew, current_product_id, period_type,
           current_price_usd, expiration_ms, country_code, last_event_ms
    FROM subscribers
    WHERE (
      status IN ('billing_issue', 'paused')
      OR (status = 'active' AND COALESCE(will_renew, 1) = 0 AND expiration_ms > ?)
    )
    ${fA.sql}${fE.sql}
  `).all(now, ...fA.params, ...fE.params);
  let price = 0;
  let mrr = 0;
  const mapped = rows.map((row) => {
    const rowPrice = Number(row.current_price_usd) || 0;
    const rowMrr = monthlyNormalizedUsd(row);
    price += rowPrice;
    mrr += rowMrr;
    const days = row.expiration_ms == null ? null : Math.ceil((row.expiration_ms - now) / DAY_MS);
    return {
      app_id: row.app_id,
      app_user_id: row.app_user_id,
      status: row.status,
      reason: recoverableReason(row),
      product_id: row.current_product_id,
      period_type: row.period_type,
      country: row.country_code || '',
      price: money(rowPrice),
      mrr: money(rowMrr),
      expiration_ms: row.expiration_ms,
      days_left: days,
      last_event_ms: row.last_event_ms,
    };
  });
  mapped.sort((a, b) => {
    const ae = a.expiration_ms == null ? Number.MAX_SAFE_INTEGER : a.expiration_ms;
    const be = b.expiration_ms == null ? Number.MAX_SAFE_INTEGER : b.expiration_ms;
    return ae - be;
  });
  const names = appNameMap();
  return {
    total: mapped.length,
    price_at_risk: money(price),
    mrr_at_risk: money(mrr),
    rows: mapped.slice(0, cap).map((row) => ({ ...row, app_name: names.get(row.app_id) || row.app_id || 'Unknown' })),
  };
}

function monthKey(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function monthStartFromKey(key) {
  const [year, month] = key.split('-').map(Number);
  return Date.UTC(year, month - 1, 1);
}

function addMonthsUTC(ms, count) {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + count, 1);
}

function emptyCohort(month) {
  return {
    month,
    size: 0,
    retained: COHORT_HORIZONS.map(() => 0),
    reached: COHORT_HORIZONS.map(() => 0),
  };
}

function paidSnapshots(events) {
  const state = blankReplay();
  const snaps = [];
  let firstPaidTs = null;
  let firstProduct = null;
  for (const ev of events) {
    foldEvent(state, ev);
    const mrr = mrrNow(state, ev.event_timestamp_ms);
    snaps.push({ ts: ev.event_timestamp_ms, mrr, expiration: state.expiration, status: state.status });
    if (firstPaidTs == null && mrr > 0) {
      firstPaidTs = ev.event_timestamp_ms;
      firstProduct = state.product || null;
    }
  }
  return { snaps, firstPaidTs, firstProduct };
}

function latestSnap(snaps, atMs) {
  let snap = null;
  for (const item of snaps) {
    if (item.ts > atMs) break;
    snap = item;
  }
  return snap;
}

function mrrFromSnaps(snaps, atMs) {
  const snap = latestSnap(snaps, atMs);
  if (!snap) return 0;
  if (snap.expiration && snap.expiration <= atMs) return 0;
  if (snap.status === 'paused' || snap.status === 'expired') return 0;
  return snap.mrr || 0;
}

function entitledFromSnaps(snaps, atMs) {
  const snap = latestSnap(snaps, atMs);
  if (!snap) return false;
  if (snap.expiration && snap.expiration <= atMs) return false;
  if (snap.status === 'expired') return false;
  return snap.status === 'active' || snap.status === 'paused' || snap.status === 'billing_issue';
}

function markCohort(bucket, snaps, firstPaidTs, now) {
  const start = monthStartFromKey(monthKey(firstPaidTs));
  bucket.size += 1;
  bucket.retained[0] += 1;
  bucket.reached[0] += 1;
  for (let k = 1; k < COHORT_HORIZONS.length; k += 1) {
    const checkpoint = addMonthsUTC(start, k);
    if (checkpoint > now) continue;
    bucket.reached[k] += 1;
    if (mrrFromSnaps(snaps, checkpoint) > 0) bucket.retained[k] += 1;
  }
}

function presentCohorts(map) {
  return [...map.values()]
    .filter((row) => row.size > 0)
    .sort((a, b) => a.month.localeCompare(b.month))
    .slice(-12)
    .map((row) => ({
      month: row.month,
      size: row.size,
      retained: row.retained,
      rates: row.reached.map((reached, i) => (reached ? Math.round((row.retained[i] / reached) * 1000) / 10 : null)),
    }));
}

/** Share of each first-paid month still paying at later month boundaries. */
export function cohortRetention({ appId = null, env = 'production', product = null } = {}) {
  const now = Date.now();
  const tomorrow = utcDayStart(now) + DAY_MS;
  const groups = groupReplay(loadReplayEvents(tomorrow, appId, env));
  const overall = new Map();
  const perApp = new Map();
  const productCounts = new Map();
  const selected = product ? String(product) : '';
  for (const group of groups) {
    const { snaps, firstPaidTs, firstProduct } = paidSnapshots(group.events);
    if (firstPaidTs == null) continue;
    const productId = firstProduct || 'unknown';
    productCounts.set(productId, (productCounts.get(productId) || 0) + 1);
    if (selected && productId !== selected) continue;
    const month = monthKey(firstPaidTs);
    if (!overall.has(month)) overall.set(month, emptyCohort(month));
    markCohort(overall.get(month), snaps, firstPaidTs, now);
    if (!perApp.has(group.appId)) perApp.set(group.appId, new Map());
    const appMap = perApp.get(group.appId);
    if (!appMap.has(month)) appMap.set(month, emptyCohort(month));
    markCohort(appMap.get(month), snaps, firstPaidTs, now);
  }
  const names = appNameMap();
  const products = [...productCounts.entries()]
    .map(([product_id, size]) => ({ product_id, size }))
    .sort((a, b) => b.size - a.size)
    .slice(0, 40);
  const byApp = [...perApp.entries()]
    .map(([id, map]) => ({ app_id: id, name: names.get(id) || id || 'Unknown', cohorts: presentCohorts(map) }))
    .filter((row) => row.cohorts.length)
    .sort((a, b) => a.name.localeCompare(b.name));
  return {
    horizons: COHORT_HORIZONS,
    product: selected || null,
    products,
    cohorts: presentCohorts(overall),
    by_app: byApp,
    basis: 'Cohort month is the first paid event. Month N is still paying on the 1st of that later month. Trials do not start a cohort.',
  };
}

function firstPurchaseQuery({ appId, env, kind, q }) {
  const fA = appFilter(appId, 'e');
  const fE = envFilter(env, 'e');
  const mode = kind === 'trial' || kind === 'paid' ? kind : 'all';
  const kindSql = mode === 'trial'
    ? ` AND COALESCE(e.period_type, '') = 'TRIAL'`
    : mode === 'paid'
      ? ` AND COALESCE(e.period_type, '') != 'TRIAL'`
      : '';
  const needle = String(q || '').trim().slice(0, 80);
  const qSql = needle ? ` AND e.app_user_id LIKE ?` : '';
  const sql = `
    WITH firsts AS (
      SELECT e.app_id AS app_id, e.app_user_id AS app_user_id, MIN(e.event_timestamp_ms) AS first_ms
      FROM events e
      WHERE e.type = 'INITIAL_PURCHASE' AND e.event_timestamp_ms > 0
        ${fA.sql}${fE.sql}
      GROUP BY e.app_id, e.app_user_id
    ),
    picked AS (
      SELECT MIN(e.id) AS id
      FROM firsts f
      JOIN events e
        ON e.app_id = f.app_id
       AND e.app_user_id = f.app_user_id
       AND e.type = 'INITIAL_PURCHASE'
       AND e.event_timestamp_ms = f.first_ms
      WHERE f.first_ms >= ? AND f.first_ms < ?
        ${kindSql}${qSql}
      GROUP BY f.app_id, f.app_user_id
    )
  `;
  return { sql, head: [...fA.params, ...fE.params], tail: needle ? [`%${needle}%`] : [], kind: mode };
}

/**
 * Subscribers whose first INITIAL_PURCHASE falls in the range.
 * A later resubscribe does not count again.
 */
export function newSubscribers({
  preset, from, to, appId = null, env = 'production', kind = 'all', q = '', limit = 50, offset = 0,
} = {}) {
  const range = resolveRange({ preset, from, to });
  const span = range.toExclusive - range.fromMs;
  const query = firstPurchaseQuery({ appId, env, kind, q });
  const bounds = [range.fromMs, range.toExclusive];
  const params = [...query.head, ...bounds, ...query.tail];
  const totals = db.prepare(`
    ${query.sql}
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN COALESCE(e.period_type, '') = 'TRIAL' THEN 1 ELSE 0 END) AS trials,
      SUM(CASE WHEN COALESCE(e.period_type, '') != 'TRIAL' THEN COALESCE(e.price_usd, 0) ELSE 0 END) AS revenue
    FROM picked p
    JOIN events e ON e.id = p.id
  `).get(...params);
  const prev = db.prepare(`
    ${query.sql}
    SELECT COUNT(*) AS total
    FROM picked p
    JOIN events e ON e.id = p.id
  `).get(...query.head, range.fromMs - span, range.fromMs, ...query.tail);

  const total = totals.total || 0;
  const trials = totals.trials || 0;
  const prevTotal = prev.total || 0;
  const names = appNameMap();
  const appRows = db.prepare(`
    ${query.sql}
    SELECT
      COALESCE(e.app_id, '') AS app_id,
      COUNT(*) AS total,
      SUM(CASE WHEN COALESCE(e.period_type, '') = 'TRIAL' THEN 1 ELSE 0 END) AS trials,
      SUM(CASE WHEN COALESCE(e.period_type, '') != 'TRIAL' THEN COALESCE(e.price_usd, 0) ELSE 0 END) AS revenue
    FROM picked p
    JOIN events e ON e.id = p.id
    GROUP BY e.app_id
  `).all(...params);

  const dayRows = db.prepare(`
    ${query.sql}
    SELECT
      CAST(e.event_timestamp_ms / 86400000 AS INTEGER) AS day,
      COUNT(*) AS total,
      SUM(CASE WHEN COALESCE(e.period_type, '') = 'TRIAL' THEN 1 ELSE 0 END) AS trials
    FROM picked p
    JOIN events e ON e.id = p.id
    GROUP BY day
  `).all(...params);
  const unit = bucketUnit(span);
  const byBucket = new Map();
  for (const row of dayRows) {
    const start = bucketStart(row.day * DAY_MS, unit, range.fromMs);
    const acc = byBucket.get(start) || { total: 0, trials: 0 };
    acc.total += row.total || 0;
    acc.trials += row.trials || 0;
    byBucket.set(start, acc);
  }
  const series = [];
  const pushPoint = (cursor, date) => {
    const acc = byBucket.get(cursor) || { total: 0, trials: 0 };
    series.push({ date, total: acc.total, trials: acc.trials, paid: acc.total - acc.trials });
  };
  if (unit === 'month') {
    let cursor = Date.UTC(new Date(range.fromMs).getUTCFullYear(), new Date(range.fromMs).getUTCMonth(), 1);
    while (cursor < range.toExclusive) {
      pushPoint(cursor, isoDay(cursor).slice(0, 7));
      cursor = Date.UTC(new Date(cursor).getUTCFullYear(), new Date(cursor).getUTCMonth() + 1, 1);
    }
  } else {
    const step = unit === 'week' ? 7 * DAY_MS : DAY_MS;
    for (let cursor = range.fromMs; cursor < range.toExclusive; cursor += step) {
      pushPoint(bucketStart(cursor, unit, range.fromMs), isoDay(cursor));
    }
  }

  const cap = Math.min(1000, Math.max(1, limit));
  const skip = Math.max(0, offset);
  const items = db.prepare(`
    ${query.sql}
    SELECT
      e.id, e.app_id, e.app_user_id, e.event_timestamp_ms, e.product_id, e.period_type,
      e.country_code, e.store, e.price_usd, e.price, e.currency,
      s.status, s.will_renew, s.expiration_ms, s.renewals_count, s.ltv_usd, s.trial_converted
    FROM picked p
    JOIN events e ON e.id = p.id
    LEFT JOIN subscribers s ON s.app_id = e.app_id AND s.app_user_id = e.app_user_id
    ORDER BY e.event_timestamp_ms DESC, e.id DESC
    LIMIT ? OFFSET ?
  `).all(...params, cap, skip).map((row) => ({
    ...row,
    started_as: row.period_type === 'TRIAL' ? 'trial' : 'paid',
    price_usd: money(row.price_usd),
    ltv_usd: money(row.ltv_usd),
  }));

  return {
    preset: range.preset,
    kind: query.kind,
    range: {
      from: isoDay(range.fromMs),
      to: isoDay(range.toExclusive - DAY_MS),
      days: Math.round(span / DAY_MS),
    },
    total,
    paid: total - trials,
    trials,
    revenue: money(totals.revenue),
    previous_total: prevTotal,
    delta_pct: prevTotal > 0 ? Number((((total - prevTotal) / prevTotal) * 100).toFixed(1)) : null,
    bucket: unit,
    by_app: appRows.map((row) => ({
      app_id: row.app_id,
      name: names.get(row.app_id) || row.app_id || 'Unknown',
      total: row.total || 0,
      trials: row.trials || 0,
      paid: (row.total || 0) - (row.trials || 0),
      revenue: money(row.revenue),
    })).sort((a, b) => b.total - a.total),
    series,
    items,
    limit: cap,
    offset: skip,
  };
}

const PLAN_ORDER = ['weekly', 'monthly', 'yearly'];
const PLAN_LABEL = { weekly: 'Weekly', monthly: 'Monthly', yearly: 'Yearly' };
const PLAN_CAP = { weekly: 16, monthly: 12, yearly: 18 };
const PAID_PLAN_TYPES = new Set(['INITIAL_PURCHASE', 'RENEWAL', 'NON_RENEWING_PURCHASE']);

function planOfPeriod(period) {
  if (period === 'WEEKLY') return 'weekly';
  if (period === 'MONTHLY') return 'monthly';
  if (period === 'ANNUAL' || period === 'YEARLY') return 'yearly';
  return null;
}

function keptPeriods(plan, startMs, endMs) {
  const elapsed = Math.max(0, endMs - startMs);
  if (plan === 'weekly') return Math.max(1, Math.floor(Math.max(0, elapsed - 1) / (7 * DAY_MS)) + 1);
  const end = new Date(endMs - 1);
  const start = new Date(startMs);
  let months = (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + (end.getUTCMonth() - start.getUTCMonth());
  if (end.getUTCDate() < start.getUTCDate()) months -= 1;
  return Math.max(1, months + 1);
}

function medianOf(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function emptyPlan(id) {
  return {
    id,
    label: PLAN_LABEL[id],
    timing: id === 'weekly' ? 'week' : 'month',
    subscriptions: 0,
    active: 0,
    stopped: 0,
    switched: 0,
    revenue: 0,
    stopped_revenue: 0,
    payments: 0,
    revenues: [],
    stopped_revenues: [],
    counts: new Map(),
  };
}

/**
 * When each plan is cancelled, and the cash collected per subscription.
 * Weekly timing is the week of the subscription. Monthly and yearly timing
 * are calendar months since that subscription started. Revenue is net of refunds.
 */
export function planLtv({ appId = null, env = 'production' } = {}) {
  const now = Date.now();
  const fA = appFilter(appId);
  const fE = envFilter(env);
  const rows = db.prepare(`
    SELECT app_id, app_user_id, type, period_type, price_usd, event_timestamp_ms, expiration_at_ms
    FROM events
    WHERE event_timestamp_ms > 0
      AND type IN ('INITIAL_PURCHASE','RENEWAL','NON_RENEWING_PURCHASE','REFUND','CANCELLATION','EXPIRATION')
      ${fA.sql}${fE.sql}
    ORDER BY app_id, app_user_id, event_timestamp_ms, id
  `).all(...fA.params, ...fE.params);

  const plans = new Map(PLAN_ORDER.map((id) => [id, emptyPlan(id)]));
  const byApp = new Map();
  let currentKey = null;
  let spell = null;
  const spells = [];

  const closeSpell = (reason, endMs) => {
    if (!spell) return;
    spell.reason = reason;
    spell.endMs = endMs || null;
    spells.push(spell);
    spell = null;
  };

  const flushUser = () => {
    if (!spell) return;
    if (spell.cancelMs) closeSpell('cancelled', spell.cancelMs);
    else if (spell.expiration && spell.expiration <= now) closeSpell('lapsed', spell.expiration);
    else closeSpell('active', null);
  };

  for (const ev of rows) {
    const key = `${ev.app_id || ''}\0${ev.app_user_id || ''}`;
    if (key !== currentKey) {
      flushUser();
      currentKey = key;
    }
    const plan = planOfPeriod(ev.period_type);
    if (PAID_PLAN_TYPES.has(ev.type) && plan) {
      if (spell && spell.plan !== plan) closeSpell('switched', ev.event_timestamp_ms);
      if (!spell) {
        spell = {
          plan,
          appId: ev.app_id || '',
          userKey: key,
          start: ev.event_timestamp_ms,
          revenue: 0,
          payments: 0,
          cancelMs: null,
          expiration: null,
        };
      }
      spell.payments += 1;
      spell.revenue += Number(ev.price_usd) || 0;
      if (ev.expiration_at_ms) spell.expiration = ev.expiration_at_ms;
    } else if (ev.type === 'REFUND') {
      const previous = spells[spells.length - 1];
      const target = spell?.userKey === key ? spell : (previous?.userKey === key ? previous : null);
      if (target) target.revenue -= Math.abs(Number(ev.price_usd) || 0);
    } else if (ev.type === 'CANCELLATION' && spell && !spell.cancelMs) {
      spell.cancelMs = ev.event_timestamp_ms;
    } else if (ev.type === 'EXPIRATION' && spell) {
      closeSpell(spell.cancelMs ? 'cancelled' : 'expired', spell.cancelMs || ev.event_timestamp_ms);
    }
  }
  flushUser();

  for (const item of spells) {
    const bucket = plans.get(item.plan);
    const revenue = Number(item.revenue) || 0;
    bucket.subscriptions += 1;
    bucket.revenue += revenue;
    bucket.payments += item.payments || 0;
    bucket.revenues.push(revenue);
    if (item.reason === 'active') bucket.active += 1;
    else if (item.reason === 'switched') bucket.switched += 1;
    else {
      bucket.stopped += 1;
      bucket.stopped_revenue += revenue;
      bucket.stopped_revenues.push(revenue);
      const period = keptPeriods(item.plan, item.start, item.endMs || item.start);
      const cap = PLAN_CAP[item.plan];
      const slot = Math.min(period, cap + 1);
      bucket.counts.set(slot, (bucket.counts.get(slot) || 0) + 1);
    }
    if (!byApp.has(item.appId)) byApp.set(item.appId, new Map(PLAN_ORDER.map((id) => [id, { subscriptions: 0, revenue: 0 }])));
    const appPlan = byApp.get(item.appId).get(item.plan);
    appPlan.subscriptions += 1;
    appPlan.revenue += revenue;
  }

  const names = appNameMap();
  const presentPlan = (bucket) => {
    const cap = PLAN_CAP[bucket.id];
    const unit = bucket.timing;
    let running = 0;
    const slots = [];
    for (let period = 1; period <= cap; period += 1) slots.push(period);
    if ((bucket.counts.get(cap + 1) || 0) > 0) slots.push(cap + 1);
    const buckets = slots.map((period) => {
      const count = bucket.counts.get(period) || 0;
      running += count;
      const overflow = period > cap;
      return {
        period,
        label: overflow ? `${unit === 'week' ? 'Week' : 'Month'} ${cap}+` : `${unit === 'week' ? 'Week' : 'Month'} ${period}`,
        count,
        share_pct: bucket.stopped ? Number(((count / bucket.stopped) * 100).toFixed(1)) : 0,
        cumulative_pct: bucket.stopped ? Number(((running / bucket.stopped) * 100).toFixed(1)) : 0,
      };
    });
    return {
      id: bucket.id,
      label: bucket.label,
      timing: bucket.timing,
      subscriptions: bucket.subscriptions,
      active: bucket.active,
      stopped: bucket.stopped,
      switched: bucket.switched,
      revenue: money(bucket.revenue),
      avg_ltv: bucket.subscriptions ? money(bucket.revenue / bucket.subscriptions) : 0,
      median_ltv: money(medianOf(bucket.revenues)),
      avg_stopped_ltv: bucket.stopped ? money(bucket.stopped_revenue / bucket.stopped) : 0,
      avg_payments: bucket.subscriptions ? Number((bucket.payments / bucket.subscriptions).toFixed(2)) : 0,
      buckets,
    };
  };

  return {
    basis: 'A subscription starts at its first paid charge. Week 1 or month 1 means it stopped before the first renewal. Yearly cancellations are counted in months. Average revenue is cash collected so far, after refunds, including subscriptions that are still paying.',
    plans: PLAN_ORDER.map((id) => presentPlan(plans.get(id))),
    by_app: [...byApp.entries()]
      .map(([id, planMap]) => ({
        app_id: id,
        name: names.get(id) || id || 'Unknown',
        plans: Object.fromEntries(PLAN_ORDER.map((planId) => {
          const row = planMap.get(planId);
          return [planId, {
            subscriptions: row.subscriptions,
            revenue: money(row.revenue),
            avg_ltv: row.subscriptions ? money(row.revenue / row.subscriptions) : 0,
          }];
        })),
      }))
      .filter((row) => PLAN_ORDER.some((id) => row.plans[id].subscriptions > 0))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

export function upcomingRenewals(hours = 168, appId = null, env = 'production') {
  const now = Date.now();
  const until = now + hours * 60 * 60 * 1000;
  const fA = appFilter(appId);
  const fE = envFilter(env);
  return db.prepare(`
    SELECT app_id, app_user_id, current_product_id, expiration_ms, current_price_usd, will_renew, period_type
    FROM subscribers
    WHERE will_renew = 1 AND expiration_ms BETWEEN ? AND ? ${fA.sql}${fE.sql}
    ORDER BY expiration_ms ASC
    LIMIT 50
  `).all(now, until, ...fA.params, ...fE.params);
}
