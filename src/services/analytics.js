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
export function kpis(appId = null, env = 'production') {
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
    WHERE status IN ('active','paused')
      AND (expiration_ms IS NULL OR expiration_ms > ?)
      ${subsWhere}
  `).all(now, ...subsParamsTail);

  const payingActive = activeSubs.filter(s => s.period_type !== 'TRIAL' && (s.current_price_usd || 0) > 0);

  const mrr = payingActive.reduce((sum, s) => sum + monthlyNormalizedUsd(s), 0);
  const arr = mrr * 12;
  const trials = activeSubs.filter(s => s.period_type === 'TRIAL').length;

  const last30 = now - 30 * DAY_MS;
  const prev30 = now - 60 * DAY_MS;

  const newSubs30 = db.prepare(`
    SELECT COUNT(*) AS c FROM events
    WHERE type = 'INITIAL_PURCHASE' AND event_timestamp_ms >= ? ${evWhere}
  `).get(last30, ...evParamsTail).c;

  const newSubsPrev = db.prepare(`
    SELECT COUNT(*) AS c FROM events
    WHERE type = 'INITIAL_PURCHASE' AND event_timestamp_ms >= ? AND event_timestamp_ms < ? ${evWhere}
  `).get(prev30, last30, ...evParamsTail).c;

  const churned30 = db.prepare(`
    SELECT COUNT(*) AS c FROM events
    WHERE type IN ('EXPIRATION','BILLING_ISSUE') AND event_timestamp_ms >= ? ${evWhere}
  `).get(last30, ...evParamsTail).c;

  const revenue30 = db.prepare(`
    SELECT COALESCE(SUM(price_usd),0) AS s FROM events
    WHERE type IN ('INITIAL_PURCHASE','RENEWAL','NON_RENEWING_PURCHASE') AND event_timestamp_ms >= ? ${evWhere}
  `).get(last30, ...evParamsTail).s;

  const refunds30 = db.prepare(`
    SELECT COALESCE(SUM(ABS(price_usd)),0) AS s FROM events
    WHERE type = 'REFUND' AND event_timestamp_ms >= ? ${evWhere}
  `).get(last30, ...evParamsTail).s;

  const activeStart30 = db.prepare(`
    SELECT COUNT(*) AS c FROM subscribers
    WHERE first_seen_ms < ? AND (expiration_ms IS NULL OR expiration_ms > ?) ${subsWhere}
  `).get(last30, last30, ...subsParamsTail).c;

  const churnRate = activeStart30 > 0 ? (churned30 / activeStart30) * 100 : 0;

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
      new_subs: row.new_subs || 0,
      renewals: row.renewals || 0,
      churned: row.churned || 0,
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
  const now = Date.now();
  const series = [];
  const fA = appFilter(appId);
  const fE = envFilter(env);

  const getActive = db.prepare(`
    SELECT period_type, current_price_usd FROM subscribers
    WHERE first_seen_ms <= ? AND (expiration_ms IS NULL OR expiration_ms > ?)
      AND status != 'expired' ${fA.sql}${fE.sql}
  `);

  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(now - i * DAY_MS);
    d.setUTCHours(23, 59, 59, 999);
    const endMs = d.getTime();
    const rows = getActive.all(endMs, endMs, ...fA.params, ...fE.params);
    const mrr = rows.reduce((sum, r) => sum + monthlyNormalizedUsd(r), 0);
    series.push({ date: d.toISOString().slice(0, 10), mrr: Number(mrr.toFixed(2)), active: rows.length });
  }
  return series;
}

export function productBreakdown(appId = null, env = 'production') {
  const fA = appFilter(appId);
  const fE = envFilter(env);
  return db.prepare(`
    SELECT
      current_product_id AS product_id,
      COUNT(*) AS subscribers,
      COALESCE(SUM(current_price_usd),0) AS gross_usd,
      COALESCE(AVG(current_price_usd),0) AS avg_price_usd
    FROM subscribers
    WHERE status IN ('active','paused') AND current_product_id IS NOT NULL ${fA.sql}${fE.sql}
    GROUP BY current_product_id
    ORDER BY subscribers DESC
  `).all(...fA.params, ...fE.params).map(r => ({
    ...r,
    gross_usd: Number(r.gross_usd.toFixed(2)),
    avg_price_usd: Number(r.avg_price_usd.toFixed(2)),
  }));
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
    WHERE status IN ('active','paused') ${fA.sql}${fE.sql}
    GROUP BY country
    ORDER BY subscribers DESC
    LIMIT 25
  `).all(...fA.params, ...fE.params).map(r => ({ ...r, revenue_usd: Number(r.revenue_usd.toFixed(2)) }));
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
    WHERE type IN ('CANCELLATION','EXPIRATION','BILLING_ISSUE')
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
    WHERE status IN ('active','paused') ${fA.sql}${fE.sql}
    GROUP BY store
    ORDER BY subscribers DESC
  `).all(...fA.params, ...fE.params).map(r => ({ ...r, gross_usd: Number(r.gross_usd.toFixed(2)) }));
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
