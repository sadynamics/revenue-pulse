// Revenue Pulse Dashboard — Vanilla ES Module
// Pages: overview, subscribers, events, renewals, churn, products, geography, debug

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const fmtMoney = (n, d = 2) => '$' + (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });

// Currency symbol fallback for local-currency rendering (when we don't have
// a USD FX rate for the storefront's currency, e.g. KZT, GEL, AMD).
const CURRENCY_SYMBOLS = {
  USD:'$',EUR:'€',GBP:'£',JPY:'¥',CNY:'¥',KRW:'₩',INR:'₹',TRY:'₺',
  RUB:'₽',BRL:'R$',MXN:'Mex$',PLN:'zł',SEK:'kr',NOK:'kr',DKK:'kr',
  CHF:'CHF',AUD:'A$',CAD:'C$',NZD:'NZ$',HKD:'HK$',SGD:'S$',TWD:'NT$',
  THB:'฿',PHP:'₱',IDR:'Rp',VND:'₫',ZAR:'R',AED:'د.إ',SAR:'﷼',KZT:'₸',
  UAH:'₴',ILS:'₪',NGN:'₦',EGP:'E£',PKR:'₨',BDT:'৳',LKR:'Rs',
};
const NO_DECIMAL_CCY = new Set(['JPY','KRW','CLP','VND','IDR','ISK','HUF','PYG','XAF','XOF']);

/** Format a local-currency amount (when USD conversion is missing). */
function fmtLocal(amount, currency) {
  const v = Number(amount) || 0;
  const code = (currency || '').toUpperCase();
  const sym = CURRENCY_SYMBOLS[code];
  const d = NO_DECIMAL_CCY.has(code) ? 0 : 2;
  const fmt = Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  const sign = v < 0 ? '-' : '';
  return sym ? `${sign}${sym}${fmt}` : `${sign}${fmt} ${code}`;
}

/**
 * Pick the best representation for a row's price: USD when known, otherwise
 * local currency. Avoids showing "$2,990" for an unconverted KZT 2990.
 */
function fmtPriceRow(row) {
  if (row && row.price_usd != null && row.price_usd !== 0) return fmtMoney(row.price_usd);
  if (row && row.price && row.currency) return fmtLocal(row.price, row.currency);
  return '—';
}
const fmtNum = (n) => (Number(n) || 0).toLocaleString('en-US');
const fmtPct = (n, d = 1) => (n == null ? '—' : (Number(n).toFixed(d) + '%'));
const fmtDate = (ms) => ms ? new Date(ms).toLocaleString() : '—';
const fmtRel = (ms) => {
  if (!ms) return '—';
  const diff = Date.now() - ms;
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
};
const fmtCountdown = (ms) => {
  if (!ms) return '—';
  const diff = ms - Date.now();
  if (diff < 0) return 'expired';
  const d = Math.floor(diff / 86400000);
  const h = Math.floor((diff % 86400000) / 3600000);
  return `${d}d ${h}h`;
};
const truncate = (s, n = 12) => (!s ? '' : (s.length > n ? s.slice(0, n) + '…' : s));
const boolBadge = (v) => (v == null ? '—' : (v ? '<span class="badge badge-ok">yes</span>' : '<span class="badge badge-warn">no</span>'));

// Event type styles
const EVT_META = {
  INITIAL_PURCHASE:       { label: 'New',           cls: 'badge-ok'      },
  RENEWAL:                { label: 'Renewal',       cls: 'badge-ok'      },
  NON_RENEWING_PURCHASE:  { label: 'One-time',      cls: 'badge-info'    },
  PRODUCT_CHANGE:         { label: 'Plan change',   cls: 'badge-info'    },
  UNCANCELLATION:         { label: 'Resubscribed',  cls: 'badge-ok'      },
  CANCELLATION:           { label: 'Cancelled',     cls: 'badge-warn'    },
  EXPIRATION:             { label: 'Expired',       cls: 'badge-warn'    },
  BILLING_ISSUE:          { label: 'Billing issue', cls: 'badge-bad'     },
  SUBSCRIPTION_PAUSED:    { label: 'Paused',        cls: 'badge-warn'    },
  REFUND:                 { label: 'Refund',        cls: 'badge-bad'     },
  SUBSCRIPTION_EXTENDED:  { label: 'Extended',      cls: 'badge-info'    },
  TRANSFER:               { label: 'Transfer',      cls: 'badge-info'    },
  TEST:                   { label: 'Test',          cls: 'badge-neutral' },
};
const evBadge = (type) => {
  const m = EVT_META[type] || { label: type, cls: 'badge-neutral' };
  return `<span class="badge ${m.cls}">${m.label}</span>`;
};

// ============================================================
// APP SELECTION (multi-app support)
// ============================================================

const STATE = {
  appId: localStorage.getItem('rp.app_id') || '', // '' means "all apps"
  // Environment filter — defaults to production so sandbox transactions never
  // leak into real revenue numbers. User can opt into sandbox / all via the
  // top-bar selector; the choice is persisted across reloads.
  env: (localStorage.getItem('rp.env') || 'production').toLowerCase(),
  apps: [],
};

/**
 * Append app_id and env filters to a URL path.
 * Pass { appId: '' } to force an all-apps lookup instead of the selector.
 */
function withFilters(path, override = {}) {
  const params = [];
  const appId = Object.prototype.hasOwnProperty.call(override, 'appId') ? override.appId : STATE.appId;
  if (appId) params.push(`app_id=${encodeURIComponent(appId)}`);
  const env = override.env || STATE.env;
  if (env) params.push(`env=${encodeURIComponent(env)}`);
  if (!params.length) return path;
  const sep = path.includes('?') ? '&' : '?';
  return `${path}${sep}${params.join('&')}`;
}

async function readApiError(r) {
  try {
    const j = await r.json();
    return j.message || j.error || `Request failed (${r.status})`;
  } catch {
    return `Request failed (${r.status})`;
  }
}

// API helpers
async function api(path, override) {
  const r = await fetch('/api' + withFilters(path, override));
  if (!r.ok) throw new Error(await readApiError(r));
  return r.json();
}

/** POST helper that includes app_id + env in both query and body. */
async function apiPost(path, body = {}, override = {}) {
  const appId = Object.prototype.hasOwnProperty.call(override, 'appId') ? override.appId : STATE.appId;
  const finalBody = (body && typeof body === 'object' && !Array.isArray(body))
    ? {
        ...(appId ? { app_id: appId } : {}),
        ...(STATE.env ? { env: STATE.env } : {}),
        ...body,
      }
    : body;
  const r = await fetch('/api' + withFilters(path, override), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(finalBody),
  });
  return r.json();
}

async function loadApps() {
  try {
    const data = await fetch('/api/apps').then(r => r.json());
    STATE.apps = data.apps || [];
    const sel = $('#app-select');
    if (!sel) return;
    sel.innerHTML = `<option value="">All apps</option>` +
      STATE.apps
        .map(a => `<option value="${a.id}">${a.name} · ${a.bundle_id} (${a.environment})</option>`)
        .join('');

    // Validate persisted selection still exists; otherwise reset.
    if (STATE.appId && !STATE.apps.some(a => a.id === STATE.appId)) {
      STATE.appId = '';
      localStorage.removeItem('rp.app_id');
    }
    sel.value = STATE.appId;

    // Hide selector entirely when ≤1 app is configured (less clutter).
    sel.parentElement.style.display = STATE.apps.length > 1 ? '' : 'none';
  } catch (err) {
    console.warn('Failed to load apps:', err.message);
  }

  // Hydrate the env selector from persisted state.
  const envSel = $('#env-select');
  if (envSel) {
    if (!['production', 'sandbox', 'all'].includes(STATE.env)) {
      STATE.env = 'production';
      localStorage.setItem('rp.env', 'production');
    }
    envSel.value = STATE.env;
    applyEnvBodyClass();
  }
}

/** Reflect current env selection on <body> so CSS can decorate accent badges. */
function applyEnvBodyClass() {
  document.body.dataset.env = STATE.env;
}

// Chart palette
const PALETTE = ['#7c5cff','#34d399','#fbbf24','#f87171','#60a5fa','#f472b6','#2dd4bf','#eab308','#c084fc','#fb923c'];
Chart.defaults.color = '#9aa0b8';
Chart.defaults.borderColor = 'rgba(255,255,255,0.06)';
Chart.defaults.font.family = "'Plus Jakarta Sans', Inter, ui-sans-serif, system-ui";
Chart.defaults.elements.bar.borderRadius = 5;
Chart.defaults.elements.line.tension = 0.35;
Chart.defaults.plugins.legend.labels.boxWidth = 8;
Chart.defaults.plugins.legend.labels.boxHeight = 8;
Chart.defaults.plugins.legend.labels.usePointStyle = true;
Chart.defaults.plugins.tooltip.backgroundColor = '#161922';
Chart.defaults.plugins.tooltip.borderColor = 'rgba(255,255,255,0.08)';
Chart.defaults.plugins.tooltip.borderWidth = 1;
Chart.defaults.plugins.tooltip.padding = 10;
Chart.defaults.plugins.tooltip.cornerRadius = 10;

let charts = {};
function destroyCharts() {
  Object.values(charts).forEach(c => c && c.destroy());
  charts = {};
}

// ============================================================
// PAGES
// ============================================================

async function renderOverview() {
  setTitle('Overview', 'Realtime KPIs across your subscriptions');

  const showPerApp = !STATE.appId && STATE.apps.length > 1;
  const summaryReq   = api('/summary');
  const notifsReq    = api('/notifications?limit=15');
  const breakdownReq = showPerApp
    ? fetch('/api' + withFilters('/daily-by-app?days=30')).then(r => r.json()).catch(() => null)
    : Promise.resolve(null);
  const [s, notifs, breakdown] = await Promise.all([summaryReq, notifsReq, breakdownReq]);

  const k = s.kpis;
  const isAllEnv = STATE.env === 'all';
  const isSandbox = STATE.env === 'sandbox';
  // The prod/sandbox split is only meaningful when env='all' (otherwise the
  // server already filtered everything to one side and the other column is 0).
  const prodNet30 = s.daily.reduce((sum, d) => sum + (d.production_net_revenue || 0), 0);
  const sandboxNet30 = s.daily.reduce((sum, d) => sum + (d.sandbox_net_revenue || 0), 0);

  $('#page').innerHTML = `
    ${isSandbox ? envBanner('sandbox') : ''}
    ${isAllEnv  ? envBanner('all') : ''}
    <!-- KPI grid -->
    <section class="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-4">
      ${kpiCard('MRR',              fmtMoney(k.mrr),      k.mrr_delta_pct, 'vs 30d')}
      ${kpiCard('ARR',              fmtMoney(k.arr, 0))}
      ${kpiCard('Active subs',      fmtNum(k.active_subscribers))}
      ${kpiCard('Trials',           fmtNum(k.trial_subscribers))}
      ${kpiCard('Churn 30d',        fmtPct(k.churn_rate_30d_pct, 2))}
      ${kpiCard('Trial conv.',      fmtPct(k.trial_conversion_pct, 1))}
    </section>

    <section class="grid grid-cols-2 md:grid-cols-4 gap-4">
      ${kpiCard('Revenue 30d',      fmtMoney(k.revenue_30d))}
      ${kpiCard('Refunds 30d',      fmtMoney(k.refunds_30d))}
      ${kpiCard('Net rev. 30d',     fmtMoney(k.net_revenue_30d))}
      ${kpiCard('Avg LTV',          fmtMoney(k.avg_ltv_usd))}
    </section>
    ${isAllEnv ? `
      <section class="grid grid-cols-2 md:grid-cols-4 gap-4">
        ${kpiCard('Prod net 30d',     fmtMoney(prodNet30))}
        ${kpiCard('Sandbox net 30d',  fmtMoney(sandboxNet30))}
      </section>
    ` : ''}

    <!-- Charts -->
    <section class="grid grid-cols-1 xl:grid-cols-3 gap-6">
      <div class="card xl:col-span-2">
        <div class="flex items-center justify-between mb-3">
          <h3 class="font-semibold">MRR (30 days)</h3>
          <span class="text-xs text-ink-400">USD, normalized monthly</span>
        </div>
        <div class="h-64"><canvas id="mrrChart"></canvas></div>
      </div>
      <div class="card">
        <h3 class="font-semibold mb-3">Daily revenue vs refunds</h3>
        <div class="h-64"><canvas id="revenueChart"></canvas></div>
      </div>
    </section>

    <!-- Daily revenue breakdown (numeric) -->
    <section class="card">
      <div class="flex items-center justify-between mb-3 flex-wrap gap-2">
        <div>
          <h3 class="font-semibold">Daily revenue breakdown (last 30 days)</h3>
          <div class="text-xs text-ink-400 mt-0.5">${dailyBreakdownSubtitle(s.daily, breakdown)}</div>
        </div>
        <div class="text-xs text-ink-400">${
          showPerApp
            ? 'Showing all apps — switch to a single app via the App selector for a focused view.'
            : (STATE.appId
                ? `Filtered to <span class="text-ink-100">${escapeHtml(currentAppLabel())}</span>`
                : 'Net = revenue − refunds')
        }</div>
      </div>
      ${renderDailyBreakdown(s.daily, breakdown)}
    </section>

    <section class="grid grid-cols-1 xl:grid-cols-2 gap-6">
      <div class="card">
        <h3 class="font-semibold mb-3">New subscribers vs churn (30d)</h3>
        <div class="h-64"><canvas id="growthChart"></canvas></div>
      </div>
      <div class="card">
        <h3 class="font-semibold mb-3">Active subscribers trend</h3>
        <div class="h-64"><canvas id="activeChart"></canvas></div>
      </div>
    </section>

    <!-- Live feed + upcoming renewals -->
    <section class="grid grid-cols-1 xl:grid-cols-3 gap-6">
      <div class="card xl:col-span-2">
        <div class="flex items-center justify-between mb-3">
          <h3 class="font-semibold">Live activity</h3>
          <span class="text-xs text-ink-400">Auto-updates via SSE</span>
        </div>
        <div id="live-feed" class="space-y-2 max-h-[420px] overflow-y-auto">
          ${notifs.map(renderNotifRow).join('') || emptyState('No events yet')}
        </div>
      </div>
      <div class="card">
        <h3 class="font-semibold mb-3">Upcoming renewals (7d)</h3>
          <div class="scroll-pane space-y-1">
          ${s.upcoming_renewals.length ? s.upcoming_renewals.map(r => `
            <div class="renewal-row" ${openUserAttr(r.app_user_id, r.app_id)}>
              <div class="min-w-0">
                <div class="text-sm font-medium truncate">${escapeHtml(r.app_user_id)}</div>
                <div class="text-xs text-ink-400">${escapeHtml(r.current_product_id || '—')} · ${escapeHtml(r.period_type || '')}${showAppCol() ? ` · ${escapeHtml(appLabel(r.app_id))}` : ''}</div>
              </div>
              <div class="text-right shrink-0 ml-2">
                <div class="text-sm font-semibold">${fmtMoney(r.current_price_usd)}</div>
                <div class="text-xs text-ink-400">${fmtCountdown(r.expiration_ms)}</div>
              </div>
            </div>`).join('') : emptyState('No renewals in next 7 days')}
        </div>
      </div>
    </section>

    <!-- Top subscribers -->
    <section class="card">
      <h3 class="font-semibold mb-3">Top subscribers by LTV</h3>
      <table class="table">
        <thead><tr>
          <th>User</th>${showAppCol() ? '<th>App</th>' : ''}<th>Product</th><th>Status</th><th>Country</th><th>Renewals</th><th class="text-right">LTV</th>
        </tr></thead>
        <tbody>
          ${s.top_subscribers.map(u => `
            <tr ${openUserAttr(u.app_user_id, u.app_id)}>
              <td class="font-mono text-xs">${escapeHtml(truncate(u.app_user_id, 22))}</td>
              ${showAppCol() ? `<td>${escapeHtml(appLabel(u.app_id))}</td>` : ''}
              <td>${escapeHtml(u.current_product_id || '—')}</td>
              <td>${statusBadge(u.status)}</td>
              <td>${escapeHtml(u.country_code || '—')}</td>
              <td>${u.renewals_count}</td>
              <td class="text-right font-semibold">${fmtMoney(u.ltv_usd)}</td>
            </tr>`).join('') || `<tr><td colspan="${showAppCol() ? 7 : 6}">${emptyState('No subscribers')}</td></tr>`}
        </tbody>
      </table>
    </section>
  `;

  drawMrr(s.mrr_history);
  drawRevenueDaily(s.daily);
  drawGrowthDaily(s.daily);
  drawActiveTrend(s.mrr_history);
}

const SUB_STATUSES = [
  ['all', 'All'],
  ['active', 'Active'],
  ['expired', 'Expired'],
  ['billing_issue', 'Billing issue'],
  ['paused', 'Paused'],
  ['wont_renew', "Won't renew"],
];

async function renderSubscribers() {
  setTitle('Subscribers', 'All users and their subscription lifecycle');
  let offset = 0;
  const limit = 50;
  const saved = localStorage.getItem('rp.sub.status');
  let status = SUB_STATUSES.some(([id]) => id === saved) ? saved : 'all';

  $('#page').innerHTML = `
    <section class="card">
      <div id="sub-filters" class="flex flex-wrap gap-2"></div>
      <p class="note mt-3 mb-4">Active still has access and will renew. Expired also includes subscriptions whose end date has already passed.</p>
      <div class="flex flex-wrap gap-3 items-center mb-4">
        <input id="sub-q" type="search" placeholder="Search user id…" class="flex-1 min-w-64" />
        <button id="sub-refresh" class="btn-ghost" type="button">Refresh</button>
      </div>
      <div id="sub-table"></div>
      <div id="sub-pager"></div>
    </section>
  `;

  const load = async () => {
    const q = $('#sub-q').value.trim();
    const data = await api(`/subscribers?limit=${limit}&offset=${offset}&q=${encodeURIComponent(q)}&status=${encodeURIComponent(status)}`);
    const counts = data.counts || {};
    $('#sub-filters').innerHTML = SUB_STATUSES.map(([id, label]) => `
      <button type="button" class="btn-ghost range-btn ${status === id ? 'is-on' : ''}" data-sub-status="${id}">
        ${label} <span class="text-ink-400">${fmtNum(counts[id] || 0)}</span>
      </button>
    `).join('');
    $$('[data-sub-status]').forEach((btn) => {
      btn.addEventListener('click', () => {
        status = btn.dataset.subStatus;
        localStorage.setItem('rp.sub.status', status);
        offset = 0;
        load();
      });
    });
    $('#sub-table').innerHTML = renderSubscribersTable(data);
    $('#sub-pager').innerHTML = pagerHtml('sub', { total: data.total, offset, limit });
    $('#sub-prev')?.addEventListener('click', () => { offset = Math.max(0, offset - limit); load(); });
    $('#sub-next')?.addEventListener('click', () => { offset += limit; load(); });
  };

  $('#sub-q').addEventListener('input', debounce(() => { offset = 0; load(); }, 250));
  $('#sub-refresh').addEventListener('click', load);
  await load();

  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  if (params.get('u')) openSubscriber(params.get('u'), params.get('app') || '');
}

function renderSubscribersTable({ total, items }) {
  if (!items.length) return emptyState('No subscribers match your filters');
  return `
    <div class="text-xs text-ink-400 mb-2">${fmtNum(total)} subscribers</div>
    <table class="table">
      <thead><tr>
        <th>User</th>${showAppCol() ? '<th>App</th>' : ''}<th>Status</th><th>Product</th><th>Period</th><th>Country</th>
        <th>Renewals</th><th class="text-right">LTV</th><th>Expires</th><th>Last event</th>
      </tr></thead>
      <tbody>
        ${items.map(s => `
          <tr ${openUserAttr(s.app_user_id, s.app_id)}>
            <td class="font-mono text-xs">${escapeHtml(truncate(s.app_user_id, 24))}</td>
            ${showAppCol() ? `<td>${escapeHtml(appLabel(s.app_id))}</td>` : ''}
            <td>${statusBadge(effectiveStatus(s))}${effectiveStatus(s) !== 'expired' && s.will_renew === 0 ? ' <span class="badge badge-warn">won\'t renew</span>' : ''}</td>
            <td>${escapeHtml(s.current_product_id || '—')}</td>
            <td>${escapeHtml(s.period_type || '—')}</td>
            <td>${escapeHtml(s.country_code || '—')}</td>
            <td>${s.renewals_count || 0}</td>
            <td class="text-right font-semibold">${fmtMoney(s.ltv_usd)}</td>
            <td class="text-ink-400">${fmtCountdown(s.expiration_ms)}</td>
            <td class="text-ink-400">${fmtRel(s.last_event_ms)}</td>
          </tr>`).join('')}
      </tbody>
    </table>
  `;
}

function setNewQuery(next) {
  const q = new URLSearchParams();
  q.set('preset', next.preset || '30d');
  if (next.kind && next.kind !== 'all') q.set('kind', next.kind);
  if (next.q) q.set('q', next.q);
  const hash = `#new?${q}`;
  if (location.hash === hash) route();
  else location.hash = hash;
}

async function renderNewSubscribers() {
  const params = new URLSearchParams((location.hash.split('?')[1]) || '');
  const preset = params.get('preset') || localStorage.getItem('rp.new.preset') || '30d';
  const kind = params.get('kind') || 'all';
  const search = params.get('q') || '';
  localStorage.setItem('rp.new.preset', preset);
  let offset = Math.max(0, parseInt(params.get('offset'), 10) || 0);
  const limit = 50;
  const presets = [['today', 'Today'], ['7d', '7 days'], ['30d', '30 days'], ['90d', '90 days'], ['mtd', 'Month to date']];
  const kinds = [['all', 'All'], ['paid', 'Paid'], ['trial', 'Trials']];

  const load = async () => {
    destroyCharts();
    const query = new URLSearchParams({ preset, kind, limit: String(limit), offset: String(offset) });
    if (search) query.set('q', search);
    const data = await api(`/new-subscribers?${query}`);
    setTitle('New subscribers', `${data.range.from} → ${data.range.to} · first subscription only`);
    const appHead = showAppCol() ? '<th>App</th>' : '';
    $('#page').innerHTML = `
      <section class="card">
        <div class="flex flex-wrap items-center gap-2">
          ${presets.map(([id, label]) => `
            <button type="button" class="btn-ghost range-btn ${data.preset === id ? 'is-on' : ''}" data-new-preset="${id}">${label}</button>
          `).join('')}
          ${kinds.map(([id, label]) => `
            <button type="button" class="btn-ghost range-btn ${data.kind === id ? 'is-on' : ''}" data-new-kind="${id}">${label}</button>
          `).join('')}
          <input id="new-q" type="search" placeholder="Search user id…" value="${escapeHtml(search)}" class="flex-1 min-w-52" />
          <button type="button" class="btn-ghost" id="csv-new">CSV</button>
        </div>
        <p class="note mt-3">Each person appears once, on the day of their first subscription. A later renewal or resubscribe stays off this list.</p>
      </section>
      <section class="grid grid-cols-2 md:grid-cols-4 gap-4">
        ${kpiCard('First subscriptions', fmtNum(data.total), data.delta_pct)}
        ${kpiCard('Paid starts', fmtNum(data.paid))}
        ${kpiCard('Trial starts', fmtNum(data.trials))}
        ${kpiCard('First charge', fmtMoney(data.revenue))}
      </section>
      ${data.series.length ? `
        <section class="card">
          <h3 class="font-semibold mb-3">New subscribers ${data.bucket === 'month' ? 'per month' : data.bucket === 'week' ? 'per week' : 'per day'}</h3>
          <div class="h-56"><canvas id="newSeries"></canvas></div>
        </section>` : ''}
      ${data.by_app.length > 1 ? `
        <section class="card">
          <h3 class="font-semibold mb-3">By application</h3>
          <table class="table">
            <thead><tr><th>App</th><th class="text-right">Paid</th><th class="text-right">Trials</th><th class="text-right">Total</th><th class="text-right">First charge</th></tr></thead>
            <tbody>
              ${data.by_app.map((a) => `<tr>
                <td class="font-medium">${escapeHtml(a.name)}</td>
                <td class="text-right">${fmtNum(a.paid)}</td>
                <td class="text-right">${fmtNum(a.trials)}</td>
                <td class="text-right font-semibold">${fmtNum(a.total)}</td>
                <td class="text-right">${fmtMoney(a.revenue)}</td>
              </tr>`).join('')}
            </tbody>
          </table>
        </section>` : ''}
      <section class="card">
        ${data.items.length ? `
          <div class="text-xs text-ink-400 mb-2">${fmtNum(offset + 1)}–${fmtNum(Math.min(data.total, offset + data.items.length))} of ${fmtNum(data.total)}</div>
          <div class="overflow-x-auto">
            <table class="table">
              <thead><tr>
                <th>Started</th><th>User</th>${appHead}<th>Start</th><th>Product</th><th>Country</th><th class="text-right">Amount</th><th>Now</th><th class="text-right">Renewals</th>
              </tr></thead>
              <tbody>
                ${data.items.map((s) => `<tr ${openUserAttr(s.app_user_id, s.app_id)}>
                  <td class="text-ink-400">${fmtRel(s.event_timestamp_ms)}</td>
                  <td class="font-mono text-xs">${escapeHtml(truncate(s.app_user_id, 24))}</td>
                  ${showAppCol() ? `<td>${escapeHtml(appLabel(s.app_id))}</td>` : ''}
                  <td>${s.started_as === 'trial'
                    ? `<span class="badge badge-info">Trial</span>${s.trial_converted ? ' <span class="badge badge-ok">Converted</span>' : ''}`
                    : '<span class="badge badge-ok">Paid</span>'}</td>
                  <td>${escapeHtml(s.product_id || '—')}</td>
                  <td>${flag(s.country_code)} ${escapeHtml(s.country_code || '—')}</td>
                  <td class="text-right font-semibold">${fmtPriceRow(s)}</td>
                  <td>${statusBadge(s.status || '—')}</td>
                  <td class="text-right">${fmtNum(s.renewals_count || 0)}</td>
                </tr>`).join('')}
              </tbody>
            </table>
          </div>
          ${pagerHtml('new', { total: data.total, offset, limit })}
        ` : emptyState('No first-time subscribers in this range')}
      </section>
    `;

    $$('[data-new-preset]').forEach((btn) => {
      btn.addEventListener('click', () => setNewQuery({ preset: btn.dataset.newPreset, kind, q: search }));
    });
    $$('[data-new-kind]').forEach((btn) => {
      btn.addEventListener('click', () => setNewQuery({ preset, kind: btn.dataset.newKind, q: search }));
    });
    $('#new-q')?.addEventListener('input', debounce((e) => {
      setNewQuery({ preset, kind, q: e.target.value.trim() });
    }, 300));
    $('#new-prev')?.addEventListener('click', () => { offset = Math.max(0, offset - limit); load(); });
    $('#new-next')?.addEventListener('click', () => { offset += limit; load(); });
    $('#csv-new')?.addEventListener('click', async () => {
      const exportQuery = new URLSearchParams({ preset, kind, limit: '1000', offset: '0' });
      if (search) exportQuery.set('q', search);
      const all = await api(`/new-subscribers?${exportQuery}`);
      downloadCsv(
        `new-subscribers-${all.range.from}-${all.range.to}.csv`,
        ['started', 'app', 'user', 'start', 'converted', 'product', 'country', 'amount_usd', 'status', 'renewals'],
        all.items.map((s) => [
          new Date(s.event_timestamp_ms).toISOString(),
          appLabel(s.app_id),
          s.app_user_id,
          s.started_as,
          s.trial_converted ? 'yes' : '',
          s.product_id,
          s.country_code,
          s.price_usd,
          s.status,
          s.renewals_count || 0,
        ]),
      );
    });
    if (data.series.length && $('#newSeries')) {
      charts.newSeries = new Chart($('#newSeries'), {
        type: 'bar',
        data: {
          labels: data.series.map((d) => (d.date.length > 7 ? d.date.slice(5) : d.date)),
          datasets: [
            { label: 'Paid', data: data.series.map((d) => d.paid), backgroundColor: '#34d399' },
            { label: 'Trial', data: data.series.map((d) => d.trials), backgroundColor: '#60a5fa' },
          ],
        },
        options: chartBaseOpts({ stacked: true }),
      });
    }
  };

  await load();
}

async function renderEvents() {
  setTitle('Events', 'All webhook events received from RevenueCat');
  let offset = 0;
  const limit = 50;

  $('#page').innerHTML = `
    <section class="card">
      <div class="flex flex-wrap gap-3 items-center mb-4">
        <input id="ev-q" type="search" placeholder="Search user id…" class="flex-1 min-w-64" />
        <select id="ev-type">
          <option value="all">All types</option>
          ${Object.keys(EVT_META).map(t => `<option value="${t}">${EVT_META[t].label} (${t})</option>`).join('')}
        </select>
        <button id="ev-refresh" class="btn-ghost" type="button">Refresh</button>
      </div>
      <div id="ev-table"></div>
      <div id="ev-pager"></div>
    </section>
  `;

  const load = async () => {
    const type = $('#ev-type').value;
    const q = $('#ev-q').value.trim();
    const data = await api(`/events?limit=${limit}&offset=${offset}&type=${encodeURIComponent(type)}&q=${encodeURIComponent(q)}`);
    $('#ev-table').innerHTML = renderEventsTable(data);
    $('#ev-pager').innerHTML = pagerHtml('ev', { total: data.total, offset, limit });
    $('#ev-prev')?.addEventListener('click', () => { offset = Math.max(0, offset - limit); load(); });
    $('#ev-next')?.addEventListener('click', () => { offset += limit; load(); });
  };

  $('#ev-q').addEventListener('input', debounce(() => { offset = 0; load(); }, 250));
  $('#ev-type').addEventListener('change', () => { offset = 0; load(); });
  $('#ev-refresh').addEventListener('click', load);
  await load();

  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  if (params.get('e')) openEvent(params.get('e'));
}

function renderEventsTable({ total, items }) {
  if (!items.length) return emptyState('No events');
  return `
    <div class="text-xs text-ink-400 mb-2">${fmtNum(total)} events</div>
    <table class="table">
      <thead><tr>
        <th>When</th><th>Type</th><th>User</th>${showAppCol() ? '<th>App</th>' : ''}<th>Product</th><th>Period</th><th>Country</th><th>Store</th><th class="text-right">Amount</th>
      </tr></thead>
      <tbody>
        ${items.map(e => `
          <tr data-open-event="${e.id}" ${openUserAttr(e.app_user_id, e.app_id)}>
            <td class="text-ink-400">${fmtRel(e.event_timestamp_ms)}</td>
            <td>${evBadge(e.type)}</td>
            <td class="font-mono text-xs" ${openUserAttr(e.app_user_id, e.app_id)}>${escapeHtml(truncate(e.app_user_id || '—', 18))}</td>
            ${showAppCol() ? `<td>${escapeHtml(appLabel(e.app_id))}</td>` : ''}
            <td>${escapeHtml(e.product_id || '—')}</td>
            <td>${escapeHtml(e.period_type || '—')}</td>
            <td>${escapeHtml(e.country_code || '—')}</td>
            <td>${escapeHtml(e.store || '—')}</td>
            <td class="text-right font-semibold">${fmtPriceRow(e)}</td>
          </tr>`).join('')}
      </tbody>
    </table>
  `;
}

async function renderRenewals() {
  setTitle('Renewals', 'Full renewal history and revenue per cycle');
  const data = await api('/renewals?limit=300');
  $('#page').innerHTML = `
    <section class="grid grid-cols-4 gap-4">
      ${kpiCard('Total renewals', fmtNum(data.total))}
      ${kpiCard('Shown', fmtNum(data.items.length))}
      ${kpiCard('Renewal revenue', fmtMoney(data.items.reduce((s, i) => s + (i.price_usd || 0), 0)))}
      ${kpiCard('Avg value', fmtMoney(data.items.length ? data.items.reduce((s, i) => s + (i.price_usd || 0), 0) / data.items.length : 0))}
    </section>
    <section class="card">
      <table class="table">
        <thead><tr>
          <th>When</th><th>User</th><th>Product</th><th>Period</th><th>Country</th><th>Store</th><th>Next expiry</th><th class="text-right">Amount</th>
        </tr></thead>
        <tbody>
          ${data.items.map(e => `
            <tr data-open-event="${e.id}" ${openUserAttr(e.app_user_id, e.app_id)}>
              <td class="text-ink-400">${fmtRel(e.event_timestamp_ms)}</td>
              <td class="font-mono text-xs" ${openUserAttr(e.app_user_id, e.app_id)}>${escapeHtml(truncate(e.app_user_id, 20))}</td>
              <td>${escapeHtml(e.product_id || '—')}</td>
              <td>${e.period_type || '—'}</td>
              <td>${e.country_code || '—'}</td>
              <td>${e.store || '—'}</td>
              <td class="text-ink-400">${fmtDate(e.expiration_at_ms)}</td>
              <td class="text-right font-semibold">${fmtPriceRow(e)}</td>
            </tr>`).join('') || `<tr><td colspan="8">${emptyState('No renewals yet')}</td></tr>`}
        </tbody>
      </table>
    </section>
  `;
}

async function renderChurn() {
  setTitle('Churn', 'Understand why subscribers are leaving');
  const [reasons, daily] = await Promise.all([api('/churn-reasons'), api('/daily?days=90')]);

  $('#page').innerHTML = `
    <section class="grid grid-cols-1 xl:grid-cols-2 gap-6">
      <div class="card">
        <h3 class="font-semibold mb-3">Cancellation & churn reasons (90d)</h3>
        <div class="h-72"><canvas id="reasonsChart"></canvas></div>
      </div>
      <div class="card">
        <h3 class="font-semibold mb-3">Daily churn (90d)</h3>
        <div class="h-72"><canvas id="churnDailyChart"></canvas></div>
      </div>
    </section>

    <section class="card">
      <h3 class="font-semibold mb-3">Reason breakdown</h3>
      <table class="table">
        <thead><tr><th>Reason</th><th class="text-right">Count</th></tr></thead>
        <tbody>
          ${reasons.map(r => `<tr><td>${r.reason}</td><td class="text-right font-semibold">${r.count}</td></tr>`).join('') || `<tr><td colspan="2">${emptyState('No churn data yet')}</td></tr>`}
        </tbody>
      </table>
    </section>
  `;

  charts.reasons = new Chart($('#reasonsChart'), {
    type: 'doughnut',
    data: {
      labels: reasons.map(r => r.reason),
      datasets: [{ data: reasons.map(r => r.count), backgroundColor: PALETTE, borderWidth: 3, borderColor: '#10131a', hoverOffset: 6 }]
    },
    options: { plugins: { legend: { position: 'bottom' } }, cutout: '60%' }
  });

  charts.churnDaily = new Chart($('#churnDailyChart'), {
    type: 'bar',
    data: {
      labels: daily.map(d => d.date.slice(5)),
      datasets: [
        { label: 'Churned',      data: daily.map(d => d.churned),      backgroundColor: '#f87171' },
        { label: 'Cancellations', data: daily.map(d => d.cancellations), backgroundColor: '#fbbf24' },
      ]
    },
    options: chartBaseOpts()
  });
}

async function renderProducts() {
  setTitle('Products', 'Revenue and subscriber distribution by product');
  const [products, stores] = await Promise.all([api('/products'), api('/stores')]);

  $('#page').innerHTML = `
    <section class="grid grid-cols-1 xl:grid-cols-2 gap-6">
      <div class="card">
        <h3 class="font-semibold mb-3">Active subscribers by product</h3>
        <div class="h-72"><canvas id="productsChart"></canvas></div>
      </div>
      <div class="card">
        <h3 class="font-semibold mb-3">Subscribers by store</h3>
        <div class="h-72"><canvas id="storesChart"></canvas></div>
      </div>
    </section>
    <section class="card">
      <h3 class="font-semibold mb-3">Product breakdown</h3>
      <table class="table">
        <thead><tr><th>Product</th><th>Subscribers</th><th>Avg MRR</th><th class="text-right">MRR</th></tr></thead>
        <tbody>
          ${products.map(p => `
            <tr><td class="font-medium">${p.product_id}</td>
                <td>${fmtNum(p.subscribers)}</td>
                <td>${fmtMoney(p.avg_price_usd)}</td>
                <td class="text-right font-semibold">${fmtMoney(p.gross_usd)}</td></tr>`).join('')
             || `<tr><td colspan="4">${emptyState('No products yet')}</td></tr>`}
        </tbody>
      </table>
    </section>
  `;

  charts.products = new Chart($('#productsChart'), {
    type: 'bar',
    data: {
      labels: products.map(p => p.product_id),
      datasets: [{ label: 'Subscribers', data: products.map(p => p.subscribers), backgroundColor: '#7c5cff' }]
    },
    options: { ...chartBaseOpts(), indexAxis: 'y' }
  });

  charts.stores = new Chart($('#storesChart'), {
    type: 'doughnut',
    data: {
      labels: stores.map(s => s.store),
      datasets: [{ data: stores.map(s => s.subscribers), backgroundColor: PALETTE, borderWidth: 3, borderColor: '#10131a', hoverOffset: 6 }]
    },
    options: { plugins: { legend: { position: 'bottom' } }, cutout: '60%' }
  });
}

function downloadCsv(filename, headers, rows) {
  const esc = (value) => {
    const s = value == null ? '' : String(value);
    return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  const body = [headers.join(','), ...rows.map((row) => row.map(esc).join(','))].join('\n');
  const blob = new Blob([body], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(a.href);
}

function setRevenueQuery(next) {
  const q = new URLSearchParams();
  q.set('preset', next.preset || '30d');
  if (next.preset === 'custom') {
    if (next.from) q.set('from', next.from);
    if (next.to) q.set('to', next.to);
  }
  if (next.country) q.set('country', next.country);
  const hash = `#revenue?${q}`;
  if (location.hash === hash) route();
  else location.hash = hash;
}

function shareCell(pct) {
  const width = Math.max(0, Math.min(100, Number(pct) || 0));
  return `<div class="share"><span class="share-bar"><span style="width:${width}%"></span></span><span>${fmtPct(pct, 1)}</span></div>`;
}

function revenueMix(t) {
  const gross = (t.new_revenue || 0) + (t.renewal_revenue || 0) + (t.onetime_revenue || 0);
  if (!gross) return 'No charges in this range';
  const pct = (n) => Math.round((n / gross) * 100);
  return `${pct(t.renewal_revenue)}% renewals · ${pct(t.new_revenue)}% new · ${pct(t.onetime_revenue)}% one-time`;
}

async function renderRevenue() {
  const q = new URLSearchParams((location.hash.split('?')[1]) || '');
  const preset = q.get('preset') || localStorage.getItem('rp.rev.preset') || '30d';
  const from = q.get('from') || localStorage.getItem('rp.rev.from') || '';
  const to = q.get('to') || localStorage.getItem('rp.rev.to') || '';
  const country = (q.get('country') || '').toUpperCase();
  localStorage.setItem('rp.rev.preset', preset);
  if (from) localStorage.setItem('rp.rev.from', from);
  if (to) localStorage.setItem('rp.rev.to', to);

  const params = new URLSearchParams({ preset });
  if (preset === 'custom' && from && to) {
    params.set('from', from);
    params.set('to', to);
  }
  if (country) params.set('country', country);
  const data = await api(`/revenue?${params}`);
  const t = data.totals;
  const presets = [
    ['7d', '7 days'],
    ['30d', '30 days'],
    ['90d', '90 days'],
    ['365d', '12 months'],
    ['ytd', 'Year to date'],
    ['all', 'All time'],
  ];

  setTitle('Revenue', `${data.range.from} → ${data.range.to} · ${data.range.days} days · vs ${data.previous.from} → ${data.previous.to}`);

  $('#page').innerHTML = `
    <section class="card">
      <div class="flex flex-wrap items-center gap-2">
        ${presets.map(([id, label]) => `
          <button type="button" class="btn-ghost range-btn ${data.preset === id ? 'is-on' : ''}" data-preset="${id}">${label}</button>
        `).join('')}
        <input id="rev-from" type="date" value="${data.preset === 'custom' ? data.range.from : from}" aria-label="From" />
        <input id="rev-to" type="date" value="${data.preset === 'custom' ? data.range.to : to}" aria-label="To" />
        <button id="rev-apply" class="btn-ghost" type="button">Apply range</button>
      </div>
      <div class="text-xs text-ink-400 mt-3 flex flex-wrap gap-2">
        <span>${escapeHtml(currentAppLabel())}</span>
        ${country ? `<button type="button" class="badge badge-info" id="rev-clear-country">${flag(country)} ${escapeHtml(country)} · clear</button>` : '<span>All countries</span>'}
        <span>· ${escapeHtml(revenueMix(t))}</span>
      </div>
    </section>

    <section class="grid grid-cols-2 md:grid-cols-4 gap-4">
      ${kpiCard('Net revenue', fmtMoney(t.net), t.delta_pct)}
      ${kpiCard('Gross', fmtMoney(t.revenue))}
      ${kpiCard('Refunds', fmtMoney(t.refunds))}
      ${kpiCard('Charges', fmtNum(t.transactions))}
    </section>

    <section class="card">
      <div class="flex items-center justify-between mb-3 gap-3 flex-wrap">
        <h3 class="font-semibold">Net revenue</h3>
        <div class="flex items-center gap-2">
          <span class="text-xs text-ink-400">${data.bucket === 'day' ? 'Daily' : data.bucket === 'week' ? 'Weekly' : 'Monthly'}</span>
          <button type="button" class="btn-ghost" id="csv-series">CSV</button>
        </div>
      </div>
      <div class="h-72"><canvas id="revSeries"></canvas></div>
    </section>

    <section class="grid grid-cols-1 xl:grid-cols-2 gap-6">
      <div class="card">
        <div class="flex items-center justify-between gap-3 mb-1">
          <h3 class="font-semibold">By application</h3>
          <button type="button" class="btn-ghost" id="csv-apps">CSV</button>
        </div>
        <div class="text-xs text-ink-400 mb-3">Click a row to filter the dashboard to that app.</div>
        <div class="h-64 mb-4"><canvas id="revApps"></canvas></div>
        <table class="table" id="rev-apps">
          <thead><tr><th>App</th><th class="text-right">Charges</th><th class="text-right">Net</th><th class="text-right">Share</th></tr></thead>
          <tbody>
            ${data.by_app.map(a => `
              <tr data-rev-app="${escapeHtml(a.app_id)}" class="${STATE.appId === a.app_id ? 'is-selected' : ''}">
                <td class="font-medium">${escapeHtml(a.name)}</td>
                <td class="text-right">${fmtNum(a.transactions)}</td>
                <td class="text-right font-semibold">${fmtMoney(a.net)}</td>
                <td>${shareCell(a.share_pct)}</td>
              </tr>`).join('') || `<tr><td colspan="4">${emptyState('No app revenue')}</td></tr>`}
          </tbody>
        </table>
      </div>
      <div class="card">
        <div class="flex items-center justify-between gap-3 mb-1">
          <h3 class="font-semibold">By country</h3>
          <button type="button" class="btn-ghost" id="csv-countries">CSV</button>
        </div>
        <div class="text-xs text-ink-400 mb-3">Click a country to focus this range. Click it again to clear.</div>
        <div class="h-64 mb-4"><canvas id="revCountries"></canvas></div>
        <table class="table" id="rev-countries">
          <thead><tr><th>Country</th><th class="text-right">Charges</th><th class="text-right">Net</th><th class="text-right">Share</th></tr></thead>
          <tbody>
            ${data.by_country.map(c => `
              <tr data-rev-country="${escapeHtml(c.country)}" class="${country === c.country ? 'is-selected' : ''}">
                <td>${flag(c.country)} ${escapeHtml(c.country)}</td>
                <td class="text-right">${fmtNum(c.transactions)}</td>
                <td class="text-right font-semibold">${fmtMoney(c.net)}</td>
                <td>${shareCell(c.share_pct)}</td>
              </tr>`).join('') || `<tr><td colspan="4">${emptyState('No country revenue')}</td></tr>`}
          </tbody>
        </table>
      </div>
    </section>

    <section class="card">
      <div class="flex items-center justify-between gap-3 mb-3">
        <h3 class="font-semibold">By product</h3>
        <button type="button" class="btn-ghost" id="csv-products">CSV</button>
      </div>
      <table class="table">
        <thead><tr><th>Product</th><th class="text-right">Charges</th><th class="text-right">Gross</th><th class="text-right">Refunds</th><th class="text-right">Net</th><th class="text-right">Share</th></tr></thead>
        <tbody>
          ${data.by_product.map(p => `
            <tr>
              <td class="font-medium">${escapeHtml(p.product_id)}</td>
              <td class="text-right">${fmtNum(p.transactions)}</td>
              <td class="text-right">${fmtMoney(p.revenue)}</td>
              <td class="text-right">${fmtMoney(p.refunds)}</td>
              <td class="text-right font-semibold">${fmtMoney(p.net)}</td>
              <td>${shareCell(p.share_pct)}</td>
            </tr>`).join('') || `<tr><td colspan="6">${emptyState('No product revenue')}</td></tr>`}
        </tbody>
      </table>
    </section>
  `;

  const queryState = { preset: data.preset, from: data.range.from, to: data.range.to, country };
  $$('[data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => setRevenueQuery({ ...queryState, preset: btn.dataset.preset, country }));
  });
  $('#rev-apply').addEventListener('click', () => {
    const nextFrom = $('#rev-from').value;
    const nextTo = $('#rev-to').value;
    if (!nextFrom || !nextTo) return;
    setRevenueQuery({ preset: 'custom', from: nextFrom, to: nextTo, country });
  });
  $('#rev-clear-country')?.addEventListener('click', () => setRevenueQuery({ ...queryState, country: '' }));
  $('#rev-countries')?.addEventListener('click', (e) => {
    const row = e.target.closest('[data-rev-country]');
    if (!row) return;
    const next = row.dataset.revCountry === country ? '' : row.dataset.revCountry;
    setRevenueQuery({ ...queryState, country: next });
  });
  const stamp = `${data.range.from}-${data.range.to}`;
  $('#csv-series')?.addEventListener('click', () => downloadCsv(
    `revenue-series-${stamp}.csv`,
    ['date', 'gross', 'refunds', 'net'],
    data.series.map((s) => [s.date, s.revenue, s.refunds, s.net]),
  ));
  $('#csv-apps')?.addEventListener('click', () => downloadCsv(
    `revenue-apps-${stamp}.csv`,
    ['app', 'charges', 'gross', 'refunds', 'net', 'share_pct'],
    data.by_app.map((a) => [a.name, a.transactions, a.revenue, a.refunds, a.net, a.share_pct]),
  ));
  $('#csv-countries')?.addEventListener('click', () => downloadCsv(
    `revenue-countries-${stamp}.csv`,
    ['country', 'charges', 'gross', 'refunds', 'net', 'share_pct'],
    data.by_country.map((c) => [c.country, c.transactions, c.revenue, c.refunds, c.net, c.share_pct]),
  ));
  $('#csv-products')?.addEventListener('click', () => downloadCsv(
    `revenue-products-${stamp}.csv`,
    ['product', 'charges', 'gross', 'refunds', 'net', 'share_pct'],
    data.by_product.map((p) => [p.product_id, p.transactions, p.revenue, p.refunds, p.net, p.share_pct]),
  ));
  $('#rev-apps')?.addEventListener('click', (e) => {
    const row = e.target.closest('[data-rev-app]');
    const sel = $('#app-select');
    if (!row || !sel) return;
    const id = row.dataset.revApp || '';
    const exists = [...sel.options].some((o) => o.value === id);
    if (id && !exists) return;
    sel.value = sel.value === id ? '' : id;
    sel.dispatchEvent(new Event('change'));
  });

  const labels = data.series.map((s) => (data.bucket === 'month' || data.series.length <= 16 ? s.date : s.date.slice(5)));
  charts.revSeries = new Chart($('#revSeries'), {
    type: data.bucket === 'day' ? 'line' : 'bar',
    data: {
      labels,
      datasets: [{
        label: 'Net',
        data: data.series.map((s) => s.net),
        borderColor: '#7c5cff',
        backgroundColor: data.bucket === 'day' ? 'rgba(124,92,255,.16)' : '#7c5cff',
        fill: data.bucket === 'day',
        tension: 0.3,
        pointRadius: 0,
        borderWidth: 2,
      }],
    },
    options: {
      ...chartBaseOpts(),
      plugins: { legend: { display: false }, tooltip: { callbacks: { label: (c) => fmtMoney(c.raw) } } },
    },
  });

  const topCountries = data.by_country.slice(0, 12);
  charts.revCountries = new Chart($('#revCountries'), {
    type: 'bar',
    data: {
      labels: topCountries.map((c) => c.country),
      datasets: [{ label: 'Net', data: topCountries.map((c) => c.net), backgroundColor: '#34d399' }],
    },
    options: { ...chartBaseOpts(), indexAxis: 'y', plugins: { legend: { display: false } } },
  });

  const topApps = data.by_app.slice(0, 8);
  charts.revApps = new Chart($('#revApps'), {
    type: 'doughnut',
    data: {
      labels: topApps.map((a) => a.name),
      datasets: [{ data: topApps.map((a) => Math.max(0, a.net)), backgroundColor: PALETTE, borderWidth: 3, borderColor: '#10131a' }],
    },
    options: { plugins: { legend: { position: 'bottom' } }, cutout: '62%' },
  });
}

async function renderGeography() {
  setTitle('Geography', 'Where your subscribers live');
  const countries = await api('/countries');

  $('#page').innerHTML = `
    <section class="card">
      <h3 class="font-semibold mb-3">Top countries by active subscribers</h3>
      <div class="h-80"><canvas id="countryChart"></canvas></div>
    </section>
    <section class="card">
      <h3 class="font-semibold mb-3">Country breakdown</h3>
      <table class="table">
        <thead><tr><th>Country</th><th>Subscribers</th><th class="text-right">Revenue (LTV sum)</th></tr></thead>
        <tbody>
          ${countries.map(c => `<tr><td>${flag(c.country)} ${c.country}</td><td>${fmtNum(c.subscribers)}</td><td class="text-right font-semibold">${fmtMoney(c.revenue_usd)}</td></tr>`).join('')
            || `<tr><td colspan="3">${emptyState('No country data')}</td></tr>`}
        </tbody>
      </table>
    </section>
  `;

  charts.countries = new Chart($('#countryChart'), {
    type: 'bar',
    data: {
      labels: countries.map(c => c.country),
      datasets: [{ label: 'Subscribers', data: countries.map(c => c.subscribers), backgroundColor: '#34d399' }]
    },
    options: { ...chartBaseOpts(), indexAxis: 'y' }
  });
}

async function renderDebug() {
  setTitle('Webhook Debug', 'Test App Store Server Notifications V2 integration');

  const cfg = await api('/config').catch(() => ({}));

  const appsList = (cfg.apps || []).map(a =>
    `<span class="badge ${a.api_configured ? 'badge-ok' : 'badge-warn'}">${a.id} · ${a.bundle_id} (${a.environment})${a.api_configured ? '' : ' · no API key'}</span>`
  ).join(' ');

  $('#page').innerHTML = `
    <section class="card mb-6">
      <div class="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h3 class="font-semibold mb-1">App Store Server API</h3>
          <div class="text-xs text-ink-400">
            ${cfg.appstore_api_configured
              ? `<span class="text-emerald-400">●</span> Configured · ${cfg.selected_app_id ? `app=${cfg.selected_app_id}` : `default=${cfg.default_app_id}`} · ${cfg.environment || 'Production'} · ${cfg.bundle_id || ''}`
              : `<span class="text-rose-400">●</span> Not configured for this app — set APPS_CONFIG (JSON) or legacy APPSTORE_ISSUER_ID, APPSTORE_KEY_ID, APPSTORE_PRIVATE_KEY[_PATH], APPSTORE_BUNDLE_ID`}
          </div>
          ${appsList ? `<div class="text-xs text-ink-400 mt-2 flex flex-wrap gap-2">${appsList}</div>` : ''}
          <div class="text-xs text-ink-400 mt-2">
            Used to backfill historical purchases (renewals, refunds, lifetime, consumables) for users seen via webhook.
            New users are auto-backfilled in the background. You can also trigger a sync per-user from the Subscribers list, or backfill everything via <code>npm run backfill</code>.
          </div>
        </div>
        <button id="backfill-all-btn" class="btn-ghost" type="button" ${cfg.appstore_api_configured ? '' : 'disabled'} title="Backfill every user currently in the DB">
          Backfill all users
        </button>
      </div>
      <div id="backfill-status" class="hidden mt-3 text-sm"></div>
      <div class="mt-4 pt-4 border-t border-ink-700/60">
        <div class="flex items-center gap-2 flex-wrap">
          <button id="reconcile-run-btn" class="btn-ghost" type="button" ${cfg.appstore_api_configured ? '' : 'disabled'}>Run reconcile</button>
          <button id="reconcile-refresh-btn" class="btn-ghost" type="button">Refresh status</button>
        </div>
        <div id="reconcile-status" class="text-xs text-ink-400 mt-2"></div>
      </div>
    </section>

    <section class="grid grid-cols-1 xl:grid-cols-2 gap-6">
      <div class="card">
        <h3 class="font-semibold mb-3">Webhook endpoint</h3>
        <div class="text-sm text-ink-300 mb-2">Configure in App Store Connect → App Information → <span class="font-medium">App Store Server Notifications → Version 2</span>:</div>
        <pre class="bg-ink-800 rounded-lg p-3 text-xs font-mono overflow-x-auto"><code id="webhook-url">${location.origin}/webhook</code></pre>
        <div class="mt-3 text-xs text-ink-400">
          Apple will POST <code>{ "signedPayload": "&lt;JWS&gt;" }</code>. The JWS signature is verified via the x5c chain in the header. Set <code>APPSTORE_SKIP_VERIFICATION=true</code> to bypass (dev only).
        </div>
      </div>
      <div class="card">
        <h3 class="font-semibold mb-3">Send test notification (local simulator)</h3>
        <div class="flex flex-wrap gap-2 mb-3">
          ${[
            ['SUBSCRIBED','INITIAL_BUY'],
            ['DID_RENEW',null],
            ['DID_CHANGE_RENEWAL_STATUS','AUTO_RENEW_DISABLED'],
            ['DID_CHANGE_RENEWAL_STATUS','AUTO_RENEW_ENABLED'],
            ['DID_CHANGE_RENEWAL_PREF','UPGRADE'],
            ['DID_FAIL_TO_RENEW','GRACE_PERIOD'],
            ['EXPIRED','VOLUNTARY'],
            ['REFUND',null],
            ['SUBSCRIBED','RESUBSCRIBE'],
          ].map(([t, st]) => `
            <button class="btn-ghost text-xs" data-send='${JSON.stringify({ type: t, subtype: st })}'>${t}${st ? ':'+st : ''}</button>`).join('')}
        </div>
        <div class="text-xs text-ink-400">Will POST a decoded Apple notification to <code>/webhook/test</code> (bypasses JWS verification).</div>
      </div>
    </section>

    <section class="card mb-6">
      <h3 class="font-semibold mb-3">Send test notification (Apple API)</h3>
      <div class="text-xs text-ink-400 mb-3">
        Calls App Store Server API <code>/inApps/v1/notifications/test</code>. Apple then sends a real signed TEST notification to your configured webhook URL.
      </div>
      <div class="flex items-center gap-2 flex-wrap mb-3">
        <label class="text-xs text-ink-400">Environment</label>
        <select id="apple-test-env" class="text-sm">
          <option value="Sandbox">Sandbox</option>
          <option value="Production">Production</option>
        </select>
        <button id="apple-test-send-btn" class="btn-ghost" type="button" ${cfg.appstore_api_configured ? '' : 'disabled'}>Send Apple test</button>
        <button id="apple-test-poll-btn" class="btn-ghost" type="button" disabled>Check status</button>
      </div>
      <div id="apple-test-status" class="text-xs text-ink-400"></div>
    </section>

    <section class="card">
      <h3 class="font-semibold mb-3">Last 50 events (decoded)</h3>
      <div id="debug-list"></div>
    </section>
  `;

  const backfillBtn = $('#backfill-all-btn');
  if (backfillBtn) {
    backfillBtn.addEventListener('click', async () => {
      const status = $('#backfill-status');
      status.classList.remove('hidden');
      status.className = 'mt-3 text-sm text-ink-400';
      status.textContent = 'Loading subscriber list…';

      const list = await api('/subscribers?limit=200');
      const items = list.items || [];
      if (!items.length) { status.textContent = 'No subscribers to backfill.'; return; }

      backfillBtn.disabled = true;
      let fetched = 0, inserted = 0, skipped = 0, errors = 0;
      for (let i = 0; i < items.length; i++) {
        const u = items[i];
        status.textContent = `Backfilling ${i + 1}/${items.length} · ${u.app_user_id} · inserted ${inserted}, skipped ${skipped}, errors ${errors}`;
        try {
          const r = await apiPost(`/subscribers/${encodeURIComponent(u.app_user_id)}/sync`, {});
          if (r.error) errors++;
          else { fetched += r.fetched || 0; inserted += r.inserted || 0; skipped += r.skipped || 0; errors += r.errors || 0; }
        } catch (e) { errors++; }
      }
      status.className = 'mt-3 text-sm text-emerald-400';
      status.textContent = `✓ Done. Users ${items.length} · fetched ${fetched} · inserted ${inserted} · skipped ${skipped} · errors ${errors}.`;
      backfillBtn.disabled = false;
    });
  }

  const reconcileStatusEl = $('#reconcile-status');
  const reconcileRefreshBtn = $('#reconcile-refresh-btn');
  const reconcileRunBtn = $('#reconcile-run-btn');

  const loadReconcileStatus = async () => {
    try {
      const st = await api('/reconcile/status');
      if (st.running) {
        reconcileStatusEl.textContent = 'Reconcile is currently running…';
        return;
      }
      if (st.last_result) {
        const r = st.last_result;
        reconcileStatusEl.textContent =
          `Last run: users=${r.users}, checked=${r.checked}, drifted=${r.drifted}, repaired=${r.repaired_events}, refunds=${r.refund_events}, errors=${r.errors} (${new Date(r.finished_at).toLocaleString()})`;
      } else {
        reconcileStatusEl.textContent = 'No reconcile run yet.';
      }
    } catch (err) {
      reconcileStatusEl.textContent = `Failed to load reconcile status: ${err.message}`;
    }
  };
  if (reconcileRefreshBtn) reconcileRefreshBtn.addEventListener('click', loadReconcileStatus);
  if (reconcileRunBtn) {
    reconcileRunBtn.addEventListener('click', async () => {
      reconcileRunBtn.disabled = true;
      reconcileStatusEl.textContent = 'Running reconcile…';
      try {
        const out = await apiPost('/reconcile/run', { limit: 200, repair: true });
        if (out.error) throw new Error(out.message || out.error);
        reconcileStatusEl.textContent =
          `Done: checked=${out.checked}, drifted=${out.drifted}, repaired=${out.repaired_events}, refunds=${out.refund_events}, errors=${out.errors}.`;
      } catch (err) {
        reconcileStatusEl.textContent = `Reconcile failed: ${err.message}`;
      } finally {
        reconcileRunBtn.disabled = false;
      }
    });
  }
  loadReconcileStatus();

  const appleSendBtn = $('#apple-test-send-btn');
  const applePollBtn = $('#apple-test-poll-btn');
  const appleStatusEl = $('#apple-test-status');
  const appleEnvSel = $('#apple-test-env');
  if (appleEnvSel && cfg.environment) {
    appleEnvSel.value = /sandbox/i.test(cfg.environment) ? 'Sandbox' : 'Production';
  }
  let appleTestToken = null;

  if (appleSendBtn) {
    appleSendBtn.addEventListener('click', async () => {
      const env = $('#apple-test-env')?.value || 'Sandbox';
      appleSendBtn.disabled = true;
      appleStatusEl.textContent = `Sending Apple test notification (${env})…`;
      try {
        const r = await apiPost('/appstore/test-notification', { environment: env });
        if (r.error) throw new Error(r.message || r.error);
        appleTestToken = r.testNotificationToken || null;
        appleStatusEl.innerHTML = `✅ Sent. token: <span class="font-mono">${appleTestToken || 'n/a'}</span>. Click <b>Check status</b> after a few seconds.`;
        applePollBtn.disabled = !appleTestToken;
      } catch (err) {
        appleStatusEl.textContent = `❌ Failed: ${err.message}`;
      } finally {
        appleSendBtn.disabled = false;
      }
    });
  }

  if (applePollBtn) {
    applePollBtn.addEventListener('click', async () => {
      if (!appleTestToken) return;
      const env = $('#apple-test-env')?.value || 'Sandbox';
      applePollBtn.disabled = true;
      appleStatusEl.textContent = `Checking status (${env})…`;
      try {
        const r = await api(`/appstore/test-notification/${encodeURIComponent(appleTestToken)}?environment=${encodeURIComponent(env)}`);
        if (r.error) throw new Error(r.message || r.error);
        appleStatusEl.innerHTML = `<span class="text-emerald-300">Status response received.</span> <span class="font-mono">${JSON.stringify(r).slice(0, 280)}${JSON.stringify(r).length > 280 ? '…' : ''}</span>`;
      } catch (err) {
        appleStatusEl.textContent = `❌ Status failed: ${err.message}`;
      } finally {
        applePollBtn.disabled = false;
      }
    });
  }

  $$('[data-send]').forEach(btn => btn.addEventListener('click', async () => {
    const { type, subtype } = JSON.parse(btn.dataset.send);
    const now = Date.now();
    const originalTxId = 'otx_test_' + Math.random().toString(36).slice(2, 10);
    const appAccountToken = crypto.randomUUID();
    const product = { id: 'com.acme.pro.monthly', price: 9990, days: 30, type: 'Auto-Renewable Subscription', group: 'pro' };
    // Route to selected app (by bundleId); fall back to a fake bundle id for the
    // single-app default deployment so the test endpoint can resolve via fallback.
    const selectedApp = STATE.apps.find(a => a.id === STATE.appId);
    const targetBundleId = selectedApp?.bundle_id || 'com.acme.app';
    await fetch('/webhook/test' + (STATE.appId ? `?app_id=${encodeURIComponent(STATE.appId)}` : ''), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        notificationType: type, subtype,
        notificationUUID: crypto.randomUUID(), version: '2.0', signedDate: now,
        ...(STATE.appId ? { app_id: STATE.appId } : {}),
        data: { appAppleId: 1234567890, bundleId: targetBundleId, environment: 'Sandbox' },
        transactionInfo: {
          transactionId: 'tx_' + Math.random().toString(36).slice(2,14),
          originalTransactionId: originalTxId,
          webOrderLineItemId: String(Date.now()),
          bundleId: targetBundleId,
          productId: product.id,
          subscriptionGroupIdentifier: product.group,
          purchaseDate: now, originalPurchaseDate: now,
          expiresDate: now + product.days * 86400000,
          quantity: 1, type: product.type,
          appAccountToken, inAppOwnershipType: 'PURCHASED',
          signedDate: now, environment: 'Sandbox',
          storefront: 'USA', storefrontId: '143441',
          price: product.price, currency: 'USD',
        },
        renewalInfo: {
          originalTransactionId: originalTxId,
          autoRenewProductId: product.id, productId: product.id,
          autoRenewStatus: type === 'DID_CHANGE_RENEWAL_STATUS' && subtype === 'AUTO_RENEW_DISABLED' ? 0 : 1,
          renewalDate: now + product.days * 86400000,
          environment: 'Sandbox', recentSubscriptionStartDate: now, signedDate: now,
        },
      }),
    });
  }));

  const data = await api('/events?limit=50');
  $('#debug-list').innerHTML = `
    <div class="space-y-2">
      ${data.items.map(e => `
        <details class="bg-ink-800 rounded-lg p-2">
          <summary class="cursor-pointer text-sm flex items-center gap-2">
            ${evBadge(e.type)}
            <span class="text-ink-400">${fmtRel(e.event_timestamp_ms)}</span>
            <span class="font-mono text-xs ml-auto">${truncate(e.app_user_id || '', 24)}</span>
          </summary>
          <button class="btn-ghost text-xs mt-2" onclick="showRawEvent(${e.id})">Show raw JSON</button>
          <pre id="raw-${e.id}" class="hidden bg-ink-900 rounded p-3 mt-2 text-xs font-mono overflow-x-auto"></pre>
        </details>`).join('') || emptyState('No events')}
    </div>
  `;
}

window.showRawEvent = async (id) => {
  const pre = $(`#raw-${id}`);
  if (!pre.classList.contains('hidden')) { pre.classList.add('hidden'); return; }
  const e = await api(`/events/${id}`);
  pre.textContent = JSON.stringify(e, null, 2);
  pre.classList.remove('hidden');
};

function renderAppleStatusCard(statusData) {
  if (!statusData) return '';
  if (statusData.error) {
    return `
      <div class="card mb-6 border border-rose-500/30">
        <div class="text-sm text-rose-300">Apple status check failed: ${statusData.message || statusData.error}</div>
      </div>
    `;
  }
  const drift = statusData.drift || {};
  const issues = drift.issues || [];
  return `
    <div class="card mb-6 ${drift.has_drift ? 'border border-amber-500/30' : 'border border-emerald-500/20'}">
      <div class="flex items-center justify-between mb-3">
        <h4 class="font-semibold">Apple Live Status</h4>
        <span class="text-xs ${drift.has_drift ? 'text-amber-300' : 'text-emerald-300'}">
          ${drift.has_drift ? 'drift detected' : 'in sync'}
        </span>
      </div>
      <div class="grid grid-cols-2 gap-3 text-sm mb-3">
        <div><span class="text-ink-400">Environment:</span> <span class="font-medium">${statusData.apple?.environment || statusData.environment || '—'}</span></div>
        <div><span class="text-ink-400">Anchor:</span> <span class="font-mono text-xs">${truncate(statusData.anchor || '', 18)}</span></div>
        <div><span class="text-ink-400">Local will renew:</span> ${boolBadge(statusData.local?.will_renew)}</div>
        <div><span class="text-ink-400">Apple will renew:</span> ${boolBadge(statusData.apple?.will_renew)}</div>
        <div><span class="text-ink-400">Local expires:</span> <span class="font-medium">${fmtDate(statusData.local?.expiration_ms)}</span></div>
        <div><span class="text-ink-400">Apple expires:</span> <span class="font-medium">${fmtDate(statusData.apple?.expiration_ms)}</span></div>
      </div>
      ${issues.length ? `
        <div class="space-y-2">
          ${issues.map(i => `<div class="text-xs rounded-md px-2 py-1 ${i.severity === 'danger' ? 'bg-rose-500/15 text-rose-200' : 'bg-amber-500/15 text-amber-100'}">${i.code}: ${i.message}</div>`).join('')}
        </div>
      ` : `<div class="text-xs text-emerald-300">No drift found between local DB and Apple live state.</div>`}
    </div>
  `;
}

// ============================================================
// SUBSCRIBER DETAIL
// ============================================================

function showDrawer(html) {
  $('#sub-modal').classList.remove('hidden');
  $('#sub-modal-body').innerHTML = html;
}
function closeDrawer() {
  $('#sub-modal').classList.add('hidden');
}
function drawerLoading(label) {
  return `<div class="page-loading"><span class="spinner"></span><span>${escapeHtml(label)}</span></div>`;
}
function drawerError(title, err) {
  return `
    <div class="flex items-center justify-between mb-4">
      <h3 class="font-semibold">${escapeHtml(title)}</h3>
      <button class="btn-ghost" type="button" data-close-drawer>Close</button>
    </div>
    <div class="card"><div class="text-red-400 font-medium mb-1">Could not open this record</div><div class="text-sm text-ink-400">${escapeHtml(err.message || 'Unknown error')}</div></div>`;
}

async function openSubscriber(id, appId) {
  if (!id) return;
  showDrawer(drawerLoading('Loading subscriber'));
  const override = { appId: appId || STATE.appId || '' };
  try {
    const data = await api(`/subscribers/${encodeURIComponent(id)}`, override);
    const s = data.subscriber;
    if (!s) throw new Error('Subscriber not found');
    const cfg = await api('/config', { appId: s.app_id }).catch(() => ({}));
    const canSync = !!cfg.appstore_api_configured;
    showDrawer(`
    <div class="flex items-start justify-between mb-6 gap-4">
      <div class="min-w-0">
        <div class="text-xs uppercase tracking-wide text-ink-400 mb-1">Subscriber · ${escapeHtml(appLabel(s.app_id))}</div>
        <div class="text-lg font-semibold font-mono break-all">${escapeHtml(s.app_user_id)}</div>
        <div class="mt-2 flex flex-wrap gap-2">
          ${statusBadge(s.status)}
          ${s.will_renew ? '<span class="badge badge-ok">will renew</span>' : '<span class="badge badge-warn">won\'t renew</span>'}
          ${s.ever_trial ? '<span class="badge badge-info">trial user</span>' : ''}
          ${s.trial_converted ? '<span class="badge badge-ok">converted from trial</span>' : ''}
        </div>
      </div>
      <div class="flex items-center gap-2 shrink-0 flex-wrap justify-end">
        ${canSync
          ? `<button id="sub-sync-btn" class="btn-ghost" type="button" data-id="${encodeURIComponent(s.app_user_id)}" data-app-id="${escapeHtml(s.app_id)}" title="Pull this user's full purchase history from the App Store Server API">Sync from App Store</button>`
          : `<span class="text-xs text-ink-400" title="Set APPSTORE_ISSUER_ID, APPSTORE_KEY_ID, APPSTORE_PRIVATE_KEY[_PATH], APPSTORE_BUNDLE_ID to enable">App Store API not configured</span>`
        }
        ${canSync ? `<button id="sub-status-refresh-btn" class="btn-ghost" type="button" data-id="${encodeURIComponent(s.app_user_id)}" data-app-id="${escapeHtml(s.app_id)}" title="Refresh live Apple status">Refresh Apple status</button>` : ''}
        <button class="btn-ghost" type="button" data-close-drawer>Close</button>
      </div>
    </div>
    <div id="sub-sync-status" class="hidden mb-4 text-sm"></div>
    <div id="apple-status-slot">${canSync ? '<div class="text-xs text-ink-400 mb-4">Checking Apple…</div>' : ''}</div>

    <div class="grid grid-cols-2 md:grid-cols-4 gap-3 mb-6">
      ${kpiCard('LTV',          fmtMoney(s.ltv_usd))}
      ${kpiCard('Renewals',     fmtNum(s.renewals_count))}
      ${kpiCard('Refunded',     fmtMoney(s.refunded_usd))}
      ${kpiCard('Country',      s.country_code || '—')}
    </div>

    <div class="card mb-6">
      <div class="grid grid-cols-2 gap-3 text-sm">
        <div><span class="text-ink-400">Product:</span> <span class="font-medium">${s.current_product_id || '—'}</span></div>
        <div><span class="text-ink-400">Period:</span> <span class="font-medium">${s.period_type || '—'}</span></div>
        <div><span class="text-ink-400">Store:</span> <span class="font-medium">${s.store || '—'}</span></div>
        <div><span class="text-ink-400">Environment:</span> <span class="font-medium">${s.environment || '—'}</span></div>
        <div><span class="text-ink-400">Price:</span> <span class="font-medium">${fmtMoney(s.current_price_usd)}</span></div>
        <div><span class="text-ink-400">Expires:</span> <span class="font-medium">${fmtDate(s.expiration_ms)}</span></div>
        <div><span class="text-ink-400">First seen:</span> <span class="font-medium">${fmtDate(s.first_seen_ms)}</span></div>
        <div><span class="text-ink-400">Last event:</span> <span class="font-medium">${fmtRel(s.last_event_ms)}</span></div>
      </div>
    </div>

    <h4 class="font-semibold mb-3">Timeline · ${data.events.length} events</h4>
    <div class="timeline">
      ${data.events.map(e => {
        const sev = EVT_META[e.type]?.cls?.includes('ok') ? 'success'
                  : EVT_META[e.type]?.cls?.includes('warn') ? 'warning'
                  : EVT_META[e.type]?.cls?.includes('bad') ? 'danger' : 'info';
        return `
          <div class="timeline-item ${sev}" data-open-event="${e.id}">
            <span class="timeline-dot"></span>
            <div class="flex items-center gap-2 flex-wrap">
              ${evBadge(e.type)}
              <span class="text-sm">${e.product_id || ''} ${e.period_type ? `· ${e.period_type}` : ''}</span>
              ${(e.price_usd || e.price) ? `<span class="text-sm font-semibold">${fmtPriceRow(e)}</span>` : ''}
              <span class="text-xs text-ink-400 ml-auto">${fmtDate(e.event_timestamp_ms)}</span>
            </div>
            ${(e.cancel_reason || e.expiration_reason) ? `<div class="text-xs text-ink-400 mt-1">Reason: ${e.cancel_reason || e.expiration_reason}</div>` : ''}
          </div>
        `;
      }).join('') || emptyState('No events for this subscriber')}
    </div>
  `);
    if (canSync) {
      api(`/subscribers/${encodeURIComponent(s.app_user_id)}/apple-status`, { appId: s.app_id })
        .then((status) => {
          const slot = $('#apple-status-slot');
          if (slot) slot.innerHTML = renderAppleStatusCard(status);
        })
        .catch((err) => {
          const slot = $('#apple-status-slot');
          if (slot) slot.innerHTML = `<div class="text-xs text-ink-400 mb-4">Apple status unavailable. ${escapeHtml(err.message)}</div>`;
        });
    }
  } catch (err) {
    showDrawer(drawerError('Subscriber', err));
  }
}

async function openEvent(id, fallback = {}) {
  if (!id) return;
  showDrawer(drawerLoading('Loading event'));
  try {
    const e = await api(`/events/${encodeURIComponent(id)}`);
    const raw = e.raw_json == null ? '' : (typeof e.raw_json === 'string' ? e.raw_json : JSON.stringify(e.raw_json, null, 2));
    const fields = [
      ['Type', EVT_META[e.type]?.label || e.type],
      ['When', fmtDate(e.event_timestamp_ms)],
      ['App', appLabel(e.app_id)],
      ['User', e.app_user_id || '—'],
      ['Product', e.product_id || '—'],
      ['Period', e.period_type || '—'],
      ['Amount', fmtPriceRow(e)],
      ['Country', e.country_code || '—'],
      ['Store', e.store || '—'],
      ['Environment', e.environment || '—'],
      ['Expires', fmtDate(e.expiration_at_ms)],
      ['Transaction', e.transaction_id || '—'],
      ['Original transaction', e.original_transaction_id || '—'],
      ['Cancel reason', e.cancel_reason || '—'],
      ['Expiration reason', e.expiration_reason || '—'],
    ];
    showDrawer(`
      <div class="flex items-start justify-between mb-6 gap-4">
        <div class="min-w-0">
          <div class="text-xs uppercase tracking-wide text-ink-400 mb-1">Event</div>
          <div class="flex items-center gap-2 flex-wrap">
            ${evBadge(e.type)}
            <span class="text-sm text-ink-300">${escapeHtml(fmtDate(e.event_timestamp_ms))}</span>
          </div>
        </div>
        <div class="flex items-center gap-2 shrink-0">
          ${e.app_user_id ? `<button class="btn-ghost" type="button" ${openUserAttr(e.app_user_id, e.app_id)}>Open subscriber</button>` : ''}
          <button class="btn-ghost" type="button" data-close-drawer>Close</button>
        </div>
      </div>
      <div class="card mb-4">
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
          ${fields.map(([k, v]) => `<div><span class="text-ink-400">${escapeHtml(k)}:</span> <span class="font-medium break-all">${escapeHtml(v)}</span></div>`).join('')}
        </div>
      </div>
      ${raw ? `<details class="card"><summary class="cursor-pointer text-sm font-medium">Raw payload</summary><pre class="mt-3 text-xs overflow-x-auto">${escapeHtml(raw)}</pre></details>` : ''}
    `);
  } catch (err) {
    if (fallback.user) {
      openSubscriber(fallback.user, fallback.appId || '');
      return;
    }
    showDrawer(drawerError('Event', err));
  }
}

document.addEventListener('click', async (e) => {
  if (e.target.closest('[data-close-drawer]')) { closeDrawer(); return; }
  if (e.target.id === 'sub-modal') { closeDrawer(); return; }

  const syncBtn = e.target.closest('#sub-sync-btn');
  if (syncBtn) {
    const id = decodeURIComponent(syncBtn.dataset.id);
    const appId = syncBtn.dataset.appId || '';
    const status = $('#sub-sync-status');
    syncBtn.disabled = true;
    syncBtn.textContent = 'Syncing…';
    status.classList.remove('hidden');
    status.className = 'mb-4 text-sm text-ink-400';
    status.textContent = 'Pulling full transaction history from the App Store Server API…';
    try {
      const r = await apiPost(`/subscribers/${encodeURIComponent(id)}/sync`, {}, { appId });
      if (r.error) throw new Error(r.message || r.error);
      status.className = 'mb-4 text-sm text-emerald-400';
      status.textContent = `Synced — fetched ${r.fetched}, inserted ${r.inserted}, skipped ${r.skipped}${r.errors ? `, errors ${r.errors}` : ''}.`;
      setTimeout(() => openSubscriber(id, appId), 600);
    } catch (err) {
      status.className = 'mb-4 text-sm text-rose-400';
      status.textContent = `Sync failed: ${err.message}`;
      syncBtn.disabled = false;
      syncBtn.textContent = 'Sync from App Store';
    }
    return;
  }

  const statusBtn = e.target.closest('#sub-status-refresh-btn');
  if (statusBtn) {
    const id = decodeURIComponent(statusBtn.dataset.id);
    const appId = statusBtn.dataset.appId || '';
    statusBtn.disabled = true;
    const old = statusBtn.textContent;
    statusBtn.textContent = 'Refreshing…';
    try {
      await openSubscriber(id, appId);
    } finally {
      const again = $('#sub-status-refresh-btn');
      if (again) {
        again.disabled = false;
        again.textContent = old || 'Refresh Apple status';
      }
    }
    return;
  }

  const eventEl = e.target.closest('[data-open-event]');
  const userEl = e.target.closest('[data-open-user]');
  // A subscriber button nested in an event row should open the person, not the event.
  if (userEl && eventEl && userEl !== eventEl) {
    openSubscriber(userEl.dataset.openUser, userEl.dataset.appId);
    return;
  }
  if (eventEl) {
    openEvent(eventEl.dataset.openEvent, { user: eventEl.dataset.openUser, appId: eventEl.dataset.appId });
    return;
  }
  if (userEl) openSubscriber(userEl.dataset.openUser, userEl.dataset.appId);
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeDrawer();
});

// ============================================================
// CHARTS
// ============================================================

function chartBaseOpts(extra = {}) {
  return {
    maintainAspectRatio: false,
    responsive: true,
    plugins: { legend: { display: true, position: 'top' } },
    scales: {
      x: { grid: { display: false }, ticks: { color: '#8b90a5' } },
      y: { grid: { color: 'rgba(255,255,255,0.05)' }, ticks: { color: '#8b90a5' },
           stacked: !!extra.stacked },
      ...(extra.stacked ? { x: { stacked: true, grid: { display: false }, ticks: { color: '#8b90a5' } } } : {}),
    }
  };
}

function drawMrr(series) {
  charts.mrr = new Chart($('#mrrChart'), {
    type: 'line',
    data: {
      labels: series.map(s => s.date.slice(5)),
      datasets: [{
        label: 'MRR',
        data: series.map(s => s.mrr),
        borderColor: '#7c5cff',
        backgroundColor: 'rgba(124,92,255,.15)',
        fill: true, tension: .3, pointRadius: 0, borderWidth: 2,
      }]
    },
    options: {
      ...chartBaseOpts(),
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: { label: (c) => fmtMoney(c.raw) } }
      },
      scales: { x: { grid: { display: false }, ticks: { color: '#8b90a5' } },
                y: { grid: { color: 'rgba(255,255,255,0.05)' },
                     ticks: { color: '#8b90a5', callback: (v) => '$' + v } } }
    }
  });
}

function drawRevenueDaily(daily) {
  charts.revenue = new Chart($('#revenueChart'), {
    type: 'bar',
    data: {
      labels: daily.map(d => d.date.slice(5)),
      datasets: [
        { label: 'Revenue', data: daily.map(d => d.revenue), backgroundColor: '#34d399' },
        { label: 'Refunds', data: daily.map(d => -d.refunds), backgroundColor: '#f87171' },
        {
          label: 'Net',
          type: 'line',
          data: daily.map(d => d.net_revenue || (d.revenue - d.refunds)),
          borderColor: '#7c5cff',
          backgroundColor: 'rgba(124,92,255,.15)',
          borderWidth: 2,
          tension: 0.25,
          pointRadius: 0,
          yAxisID: 'y',
        },
      ]
    },
    options: {
      ...chartBaseOpts(),
      plugins: { legend: { position: 'top' }, tooltip: { callbacks: { label: (c) => c.dataset.label + ': ' + fmtMoney(c.dataset.label === 'Refunds' ? Math.abs(c.raw) : c.raw) } } },
      scales: { x: { stacked: true, grid: { display: false }, ticks: { color: '#8b90a5' } },
                y: { stacked: true, grid: { color: 'rgba(255,255,255,0.05)' }, ticks: { color: '#8b90a5', callback: (v) => '$' + v } } }
    }
  });
}

function drawGrowthDaily(daily) {
  charts.growth = new Chart($('#growthChart'), {
    type: 'bar',
    data: {
      labels: daily.map(d => d.date.slice(5)),
      datasets: [
        { label: 'New subscribers', data: daily.map(d => d.new_subs), backgroundColor: '#7c5cff' },
        { label: 'Churned',         data: daily.map(d => -d.churned), backgroundColor: '#f87171' },
      ]
    },
    options: {
      ...chartBaseOpts(),
      scales: { x: { stacked: true, grid: { display: false }, ticks: { color: '#8b90a5' } },
                y: { stacked: true, grid: { color: 'rgba(255,255,255,0.05)' }, ticks: { color: '#8b90a5' } } }
    }
  });
}

function drawActiveTrend(series) {
  charts.active = new Chart($('#activeChart'), {
    type: 'line',
    data: {
      labels: series.map(s => s.date.slice(5)),
      datasets: [{
        label: 'Active',
        data: series.map(s => s.active),
        borderColor: '#34d399',
        backgroundColor: 'rgba(52,211,153,.14)',
        fill: true, tension: .3, pointRadius: 0, borderWidth: 2,
      }]
    },
    options: { ...chartBaseOpts(), plugins: { legend: { display: false } } }
  });
}

// ============================================================
// UI helpers
// ============================================================

function kpiCard(label, value, delta, deltaLabel = 'vs prev') {
  const deltaHtml = delta != null
    ? `<div class="kpi-delta ${delta >= 0 ? 'up' : 'down'}">${delta >= 0 ? '▲' : '▼'} ${Math.abs(delta).toFixed(1)}% <span>${deltaLabel}</span></div>`
    : '';
  return `<div class="kpi"><div class="kpi-label">${label}</div><div class="kpi-value">${value}</div>${deltaHtml}</div>`;
}

/**
 * A pinned banner shown above charts/KPIs when the current env filter is
 * not the default (production). Makes the "you're looking at fake data"
 * status impossible to miss.
 */
function envBanner(mode) {
  if (mode === 'sandbox') {
    return `
      <div class="banner banner-warn">
        <span class="banner-dot"></span>
        <div>
          <strong>Sandbox mode</strong>
          <p>All numbers below are test transactions only. Switch Env to Production to see real revenue.</p>
        </div>
      </div>`;
  }
  if (mode === 'all') {
    return `
      <div class="banner banner-info">
        <span class="banner-dot"></span>
        <div>
          <strong>Production and Sandbox combined</strong>
          <p>Sandbox transactions are mixed in. Switch back to Production for clean revenue numbers.</p>
        </div>
      </div>`;
  }
  return '';
}

function effectiveStatus(s) {
  if (s?.expiration_ms && s.expiration_ms <= Date.now()) return 'expired';
  return s?.status || '—';
}

function statusBadge(status) {
  const map = {
    active:        'badge-ok',
    paused:        'badge-warn',
    expired:       'badge-neutral',
    billing_issue: 'badge-bad',
    cancelled:     'badge-warn',
  };
  return `<span class="badge ${map[status] || 'badge-neutral'}">${status}</span>`;
}

function flag(cc) {
  if (!cc || cc.length !== 2) return '';
  return String.fromCodePoint(...[...cc.toUpperCase()].map(c => 0x1F1E6 - 65 + c.charCodeAt(0)));
}

function emptyState(msg) {
  return `<div class="empty">${msg}</div>`;
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

function showAppCol() {
  return !STATE.appId && STATE.apps.length > 1;
}
function appLabel(id) {
  if (!id) return '—';
  const a = STATE.apps.find(x => x.id === id);
  return a ? a.name : id;
}
function openUserAttr(id, appId) {
  if (!id) return '';
  return `data-open-user="${escapeHtml(id)}" data-app-id="${escapeHtml(appId || '')}"`;
}
function pagerHtml(prefix, { total, offset, limit }) {
  const from = total ? offset + 1 : 0;
  const to = Math.min(total, offset + limit);
  return `
    <div class="pager">
      <span>${fmtNum(from)}–${fmtNum(to)} of ${fmtNum(total)}</span>
      <button type="button" class="btn-ghost" id="${prefix}-prev" ${offset <= 0 ? 'disabled' : ''}>Previous</button>
      <button type="button" class="btn-ghost" id="${prefix}-next" ${offset + limit >= total ? 'disabled' : ''}>Next</button>
    </div>`;
}

function currentAppLabel() {
  if (!STATE.appId) return 'All apps';
  const a = STATE.apps.find(x => x.id === STATE.appId);
  return a ? `${a.name} · ${a.bundle_id}` : STATE.appId;
}

/** Sub-title showing the 30d net total — works for both single-app and multi-app modes. */
function dailyBreakdownSubtitle(daily, breakdown) {
  if (breakdown && breakdown.grand_total) {
    return `30d net total: <span class="text-ink-100 font-semibold">${fmtMoney(breakdown.grand_total.net)}</span> · ${breakdown.apps.length} apps`;
  }
  const net = daily.reduce((s, d) => s + (d.net_revenue ?? (d.revenue - d.refunds)), 0);
  return `30d net total: <span class="text-ink-100 font-semibold">${fmtMoney(net)}</span>`;
}

/**
 * Render the per-day numeric breakdown.
 * - Single-app (or 1 app configured): a clean two-column "Date — $X" list.
 * - Multi-app + "All apps" selected: a wide table with one column per app
 *   plus a Total column. Days without activity are omitted to keep the list short.
 */
function renderDailyBreakdown(daily, breakdown) {
  const formatDate = (iso) => {
    const d = new Date(iso + 'T00:00:00Z');
    return d.toLocaleDateString(undefined, {
      month: 'short', day: 'numeric', weekday: 'short',
    });
  };

  // Multi-app comparison view.
  if (breakdown && breakdown.apps && breakdown.apps.length > 1) {
    const { apps, rows, totals_by_app, grand_total } = breakdown;

    const visibleRows = rows.filter(r => Math.abs(r.total_net) > 0.005);
    if (!visibleRows.length) {
      return emptyState('No revenue activity in the last 30 days');
    }
    return `
      <div class="overflow-x-auto">
        <table class="table">
          <thead>
            <tr>
              <th class="whitespace-nowrap">Date</th>
              ${apps.map(a => `<th class="text-right whitespace-nowrap" title="${escapeHtml(a.bundle_id)}">${escapeHtml(a.name)}</th>`).join('')}
              <th class="text-right whitespace-nowrap">Total net</th>
            </tr>
          </thead>
          <tbody>
            ${visibleRows.slice().reverse().map(r => `
              <tr>
                <td class="whitespace-nowrap">${formatDate(r.date)} <span class="text-ink-400 text-xs">${r.date}</span></td>
                ${apps.map(a => {
                  const cell = r.by_app[a.id] || { net: 0 };
                  const cls = cell.net > 0 ? 'text-emerald-300'
                            : cell.net < 0 ? 'text-red-300' : 'text-ink-400';
                  return `<td class="text-right font-mono ${cls}">${fmtMoney(cell.net)}</td>`;
                }).join('')}
                <td class="text-right font-mono font-semibold">${fmtMoney(r.total_net)}</td>
              </tr>
            `).join('')}
          </tbody>
          <tfoot>
            <tr class="font-semibold">
              <td>30d total</td>
              ${apps.map(a => {
                const t = totals_by_app[a.id] || { net: 0 };
                return `<td class="text-right font-mono">${fmtMoney(t.net)}</td>`;
              }).join('')}
              <td class="text-right font-mono">${fmtMoney(grand_total.net)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    `;
  }

  // Single-app view (or only one app configured) — compact list.
  const visibleDays = daily.filter(d => {
    const net = d.net_revenue ?? (d.revenue - d.refunds);
    return Math.abs(net) > 0.005;
  });
  if (!visibleDays.length) {
    return emptyState('No revenue activity in the last 30 days');
  }
  return `
    <ul class="divide-y divide-ink-800">
      ${visibleDays.slice().reverse().map(d => {
        const net = d.net_revenue ?? (d.revenue - d.refunds);
        const refundChip = d.refunds > 0
          ? `<span class="text-xs text-red-300 ml-2">−${fmtMoney(d.refunds)} refunds</span>`
          : '';
        const netCls = net > 0 ? 'text-emerald-300'
                     : net < 0 ? 'text-red-300' : 'text-ink-400';
        return `
          <li class="flex items-center justify-between py-2">
            <div class="flex items-center gap-3">
              <span class="text-sm">${formatDate(d.date)}</span>
              <span class="text-xs text-ink-400">${d.date}</span>
              ${refundChip}
            </div>
            <div class="text-right">
              <div class="text-sm font-semibold font-mono ${netCls}">${fmtMoney(net)}</div>
              <div class="text-xs text-ink-400">${fmtMoney(d.revenue)} gross${d.renewals ? ` · ${d.renewals} renewals` : ''}${d.new_subs ? ` · ${d.new_subs} new` : ''}</div>
            </div>
          </li>
        `;
      }).join('')}
    </ul>
  `;
}

function setTitle(title, sub) {
  $('#page-title').textContent = title;
  // Append a small env hint to the subtitle so non-overview pages also show
  // which dataset the user is currently looking at.
  const envHint =
    STATE.env === 'sandbox' ? ' · Sandbox'
    : STATE.env === 'all'   ? ' · Production + Sandbox'
    : '';
  $('#page-sub').textContent = (sub || '') + envHint;
  $('#last-updated').textContent = 'updated ' + new Date().toLocaleTimeString();
}

function debounce(fn, wait = 200) {
  let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), wait); };
}

function stripEmoji(s) {
  return String(s ?? '').replace(/\p{Extended_Pictographic}|\uFE0F/gu, '').replace(/\s{2,}/g, ' ').trim();
}

function renderNotifRow(n) {
  const sevCls = n.severity === 'success' ? 'badge-ok'
               : n.severity === 'warning' ? 'badge-warn'
               : n.severity === 'danger'  ? 'badge-bad' : 'badge-info';
  const label = EVT_META[n.type]?.label || n.type;
  return `
    <div class="feed-row" ${n.event_id ? `data-open-event="${Number(n.event_id) || ''}"` : ''} ${openUserAttr(n.app_user_id, n.app_id)}>
      <span class="badge ${sevCls}">${label}</span>
      <div class="flex-1 min-w-0">
        <div class="text-sm truncate">${stripEmoji(n.title)}</div>
        <div class="text-xs text-ink-400 truncate">${stripEmoji(n.body || '')}</div>
      </div>
      <div class="text-xs text-ink-400 shrink-0">${fmtRel(n.created_at_ms)}</div>
    </div>`;
}

// ============================================================
// REALTIME (SSE)
// ============================================================

let _sse = null;
function startSse() {
  if (_sse) { try { _sse.close(); } catch (_) {} _sse = null; }
  const params = [];
  if (STATE.appId) params.push(`app_id=${encodeURIComponent(STATE.appId)}`);
  if (STATE.env) params.push(`env=${encodeURIComponent(STATE.env)}`);
  const url = params.length ? `/sse/stream?${params.join('&')}` : '/sse/stream';
  const es = new EventSource(url);
  _sse = es;
  es.addEventListener('hello', () => {
    $('#live-dot').classList.add('live-on');
    $('#live-text').textContent = 'Live';
  });
  es.addEventListener('event', (e) => {
    const { notification: n } = JSON.parse(e.data);
    if (!n) return;
    showToast(n);

    // Live feed'e ekle (Overview aktifse)
    const feed = $('#live-feed');
    if (feed) {
      feed.insertAdjacentHTML('afterbegin', renderNotifRow(n));
      while (feed.children.length > 30) feed.lastElementChild.remove();
    }
  });
  es.onerror = () => {
    $('#live-dot').classList.remove('live-on');
    $('#live-text').textContent = 'Reconnecting';
  };
  return es;
}

function showToast(n) {
  const severityCls = {
    success: 'toast-success',
    warning: 'toast-warning',
    danger:  'toast-danger',
    info:    'toast-info',
  }[n.severity] || 'toast-info';

  const el = document.createElement('div');
  el.className = `toast ${severityCls}`;
  el.innerHTML = `
    <div class="flex items-start gap-3">
      <div class="flex-1 min-w-0">
        <div class="text-sm font-medium text-white">${stripEmoji(n.title)}</div>
        <div class="text-xs text-ink-300 truncate">${stripEmoji(n.body || '')}</div>
        <div class="text-[10px] text-ink-400 mt-1">${n.type}</div>
      </div>
      ${n.amount_usd ? `<div class="text-sm font-semibold text-white shrink-0">${fmtMoney(n.amount_usd)}</div>` : ''}
    </div>`;
  $('#toast-root').appendChild(el);
  setTimeout(() => { el.style.transition = 'opacity .4s'; el.style.opacity = '0'; }, 4500);
  setTimeout(() => el.remove(), 5000);
}

function setInsightsQuery(next) {
  const q = new URLSearchParams();
  q.set('preset', next.preset || '30d');
  if (next.product) q.set('product', next.product);
  const hash = `#insights?${q}`;
  if (location.hash === hash) route();
  else location.hash = hash;
}

function bridgeBlock(m) {
  const line = (label, amount, cls, count) => `
    <div class="bridge-row ${cls}">
      <span>${label}${count ? ` <span class="text-ink-400">${fmtNum(count)}</span>` : ''}</span>
      <strong>${amount}</strong>
    </div>`;
  return `
    <div class="bridge">
      ${line('Opening MRR', fmtMoney(m.opening), '')}
      ${line('New', `+${fmtMoney(m.new)}`, 'is-plus', m.counts.new)}
      ${line('Reactivation', `+${fmtMoney(m.reactivation)}`, 'is-plus', m.counts.reactivation)}
      ${line('Expansion', `+${fmtMoney(m.expansion)}`, 'is-plus', m.counts.expansion)}
      ${line('Contraction', `−${fmtMoney(m.contraction)}`, 'is-minus', m.counts.contraction)}
      ${line('Churn', `−${fmtMoney(m.churn)}`, 'is-minus', m.counts.churn)}
      ${line('Closing MRR', fmtMoney(m.closing), 'is-total')}
    </div>`;
}

function cohortTable(cohorts) {
  if (!cohorts?.length) return emptyState('No paid cohorts in this view');
  const labels = ['M0', 'M1', 'M2', 'M3', 'M4', 'M5', 'M6'];
  return `
    <div class="overflow-x-auto">
      <table class="table">
        <thead><tr><th>Cohort</th><th class="text-right">Size</th>${labels.map((l) => `<th class="text-right">${l}</th>`).join('')}</tr></thead>
        <tbody>
          ${cohorts.map((c) => `<tr>
            <td class="font-medium">${escapeHtml(c.month)}</td>
            <td class="text-right">${fmtNum(c.size)}</td>
            ${c.rates.map((rate) => {
              if (rate == null) return '<td class="text-right text-ink-500">—</td>';
              const alpha = (0.08 + (Number(rate) / 100) * 0.45).toFixed(3);
              return `<td><div class="cohort-cell" style="background:rgba(52,211,153,${alpha})">${fmtPct(rate, 0)}</div></td>`;
            }).join('')}
          </tr>`).join('')}
        </tbody>
      </table>
    </div>`;
}

const REASON_META = {
  billing_issue: ['Billing issue', 'badge-bad'],
  paused: ['Paused', 'badge-warn'],
  cancelled: ['Cancelled, still active', 'badge-warn'],
};

async function renderInsights() {
  const q = new URLSearchParams((location.hash.split('?')[1]) || '');
  const preset = q.get('preset') || localStorage.getItem('rp.ins.preset') || '30d';
  const product = q.get('product') || '';
  localStorage.setItem('rp.ins.preset', preset);
  const params = new URLSearchParams({ preset });
  if (product) params.set('product', product);
  const data = await api(`/insights?${params}`);
  const m = data.mrr;
  const cash = data.cash;
  const queue = data.recoverable;
  const cohorts = data.cohorts;
  const presets = [['30d', '30 days'], ['90d', '90 days'], ['mtd', 'Month to date'], ['ytd', 'Year to date']];
  const delta = m.opening ? ((m.closing - m.opening) / m.opening) * 100 : null;
  const queueCols = 8 + (showAppCol() ? 1 : 0);
  setTitle('Insights', `${m.range.from} → ${m.range.to} · MRR movement, expected cash, recoverable subscribers, cohorts`);

  const m1Rows = (cohorts.by_app || []).map((app) => {
    const row = [...app.cohorts].reverse().find((c) => c.rates[1] != null);
    return row ? { name: app.name, month: row.month, size: row.size, rate: row.rates[1] } : null;
  }).filter(Boolean);

  $('#page').innerHTML = `
    <section class="card">
      <div class="flex flex-wrap items-center gap-2">
        ${presets.map(([id, label]) => `
          <button type="button" class="btn-ghost range-btn ${m.preset === id ? 'is-on' : ''}" data-ins-preset="${id}">${label}</button>
        `).join('')}
      </div>
      <p class="note mt-3">${escapeHtml(m.basis)}</p>
    </section>

    <section class="grid grid-cols-2 md:grid-cols-4 gap-4">
      ${kpiCard('Opening MRR', fmtMoney(m.opening))}
      ${kpiCard('New + reactivation', fmtMoney(m.new + m.reactivation))}
      ${kpiCard('Churned MRR', fmtMoney(m.churn))}
      ${kpiCard('Closing MRR', fmtMoney(m.closing), delta)}
    </section>

    <section class="grid grid-cols-1 xl:grid-cols-2 gap-6">
      <div class="card">
        <div class="flex items-center justify-between gap-3 mb-3">
          <h3 class="font-semibold">MRR bridge</h3>
          <button type="button" class="btn-ghost" id="csv-mrr">CSV</button>
        </div>
        ${bridgeBlock(m)}
      </div>
      <div class="card">
        <h3 class="font-semibold mb-3">Movement</h3>
        <div class="h-72"><canvas id="mrrParts"></canvas></div>
      </div>
    </section>

    <section class="card">
      <h3 class="font-semibold mb-3">MRR bridge by app</h3>
      <div class="overflow-x-auto">
        <table class="table">
          <thead><tr>
            <th>App</th><th class="text-right">Opening</th><th class="text-right">New</th><th class="text-right">Reactivation</th>
            <th class="text-right">Expansion</th><th class="text-right">Contraction</th><th class="text-right">Churn</th><th class="text-right">Closing</th>
          </tr></thead>
          <tbody>
            ${m.by_app.map((a) => `<tr>
              <td class="font-medium">${escapeHtml(a.name)}</td>
              <td class="text-right">${fmtMoney(a.opening)}</td>
              <td class="text-right">${fmtMoney(a.new)}</td>
              <td class="text-right">${fmtMoney(a.reactivation)}</td>
              <td class="text-right">${fmtMoney(a.expansion)}</td>
              <td class="text-right">${fmtMoney(a.contraction)}</td>
              <td class="text-right">${fmtMoney(a.churn)}</td>
              <td class="text-right font-semibold">${fmtMoney(a.closing)}</td>
            </tr>`).join('') || `<tr><td colspan="8">${emptyState('No MRR in this range')}</td></tr>`}
          </tbody>
        </table>
      </div>
    </section>

    <section class="grid grid-cols-2 md:grid-cols-4 gap-4">
      ${kpiCard('Cash, next 7 days', fmtMoney(cash.days_7.amount))}
      ${kpiCard('Renewals, 7 days', fmtNum(cash.days_7.count))}
      ${kpiCard('Cash, next 30 days', fmtMoney(cash.days_30.amount))}
      ${kpiCard('Renewals, 30 days', fmtNum(cash.days_30.count))}
    </section>

    <section class="grid grid-cols-1 xl:grid-cols-2 gap-6">
      <div class="card">
        <div class="flex items-center justify-between gap-3 mb-3">
          <h3 class="font-semibold">Expected charges</h3>
          <button type="button" class="btn-ghost" id="csv-cash">CSV</button>
        </div>
        <p class="note mb-3">Sum of the next renewal price for active subscribers with auto-renew on. This is cash, not MRR.</p>
        <div class="h-64"><canvas id="cashDays"></canvas></div>
      </div>
      <div class="card">
        <h3 class="font-semibold mb-3">Next 30 days by app</h3>
        <table class="table">
          <thead><tr><th>App</th><th class="text-right">Renewals</th><th class="text-right">Amount</th></tr></thead>
          <tbody>
            ${cash.days_30.by_app.map((a) => `<tr>
              <td class="font-medium">${escapeHtml(a.name)}</td>
              <td class="text-right">${fmtNum(a.count)}</td>
              <td class="text-right font-semibold">${fmtMoney(a.amount)}</td>
            </tr>`).join('') || `<tr><td colspan="3">${emptyState('No renewals in the next 30 days')}</td></tr>`}
          </tbody>
        </table>
      </div>
    </section>

    <section class="grid grid-cols-2 md:grid-cols-3 gap-4">
      ${kpiCard('Recoverable', fmtNum(queue.total))}
      ${kpiCard('Price at risk', fmtMoney(queue.price_at_risk))}
      ${kpiCard('MRR at risk', fmtMoney(queue.mrr_at_risk))}
    </section>

    <section class="card">
      <div class="flex items-center justify-between gap-3 mb-3">
        <h3 class="font-semibold">Recoverable subscribers</h3>
        <button type="button" class="btn-ghost" id="csv-queue">CSV</button>
      </div>
      <p class="note mb-3">Billing issues, paused subscriptions, and cancellations that still have access. Expired subscribers stay on the Churn page.</p>
      <div class="overflow-x-auto">
        <table class="table">
          <thead><tr>
            <th>Subscriber</th>${showAppCol() ? '<th>App</th>' : ''}<th>Reason</th><th>Product</th><th>Country</th>
            <th class="text-right">Price</th><th class="text-right">MRR</th><th class="text-right">Access</th><th>Last event</th>
          </tr></thead>
          <tbody>
            ${queue.rows.map((r) => {
              const meta = REASON_META[r.reason] || [r.reason, 'badge-neutral'];
              return `<tr ${openUserAttr(r.app_user_id, r.app_id)}>
                <td class="font-medium">${escapeHtml(truncate(r.app_user_id, 18))}</td>
                ${showAppCol() ? `<td>${escapeHtml(r.app_name || appLabel(r.app_id))}</td>` : ''}
                <td><span class="badge ${meta[1]}">${escapeHtml(meta[0])}</span></td>
                <td>${escapeHtml(r.product_id || '—')}</td>
                <td>${flag(r.country)} ${escapeHtml(r.country || '—')}</td>
                <td class="text-right">${fmtMoney(r.price)}</td>
                <td class="text-right">${fmtMoney(r.mrr)}</td>
                <td class="text-right">${r.expiration_ms ? fmtCountdown(r.expiration_ms) : '—'}</td>
                <td>${fmtRel(r.last_event_ms)}</td>
              </tr>`;
            }).join('') || `<tr><td colspan="${queueCols}">${emptyState('No recoverable subscribers')}</td></tr>`}
          </tbody>
        </table>
      </div>
      ${queue.total > queue.rows.length ? `<p class="note mt-3">Showing ${fmtNum(queue.rows.length)} of ${fmtNum(queue.total)}, soonest expiration first. Totals above include everyone.</p>` : ''}
    </section>

    <section class="card">
      <div class="flex flex-wrap items-center justify-between gap-3 mb-3">
        <div>
          <h3 class="font-semibold">Cohort retention</h3>
          <p class="note mt-1">${escapeHtml(cohorts.basis)}</p>
        </div>
        <div class="flex items-center gap-2">
          <select id="ins-product" aria-label="Product">
            <option value="">All products</option>
            ${cohorts.products.map((p) => `<option value="${escapeHtml(p.product_id)}" ${cohorts.product === p.product_id ? 'selected' : ''}>${escapeHtml(p.product_id)} · ${fmtNum(p.size)}</option>`).join('')}
          </select>
          <button type="button" class="btn-ghost" id="csv-cohorts">CSV</button>
        </div>
      </div>
      ${cohortTable(cohorts.cohorts)}
    </section>

    ${m1Rows.length > 1 ? `
      <section class="card">
        <h3 class="font-semibold mb-3">Latest measurable month-1 retention by app</h3>
        <table class="table">
          <thead><tr><th>App</th><th>Cohort</th><th class="text-right">Size</th><th class="text-right">Still paying</th></tr></thead>
          <tbody>
            ${m1Rows.map((r) => `<tr>
              <td class="font-medium">${escapeHtml(r.name)}</td>
              <td>${escapeHtml(r.month)}</td>
              <td class="text-right">${fmtNum(r.size)}</td>
              <td class="text-right font-semibold">${fmtPct(r.rate, 0)}</td>
            </tr>`).join('')}
          </tbody>
        </table>
      </section>` : ''}
  `;

  $$('[data-ins-preset]').forEach((btn) => {
    btn.addEventListener('click', () => setInsightsQuery({ preset: btn.dataset.insPreset, product }));
  });
  $('#ins-product')?.addEventListener('change', (e) => {
    setInsightsQuery({ preset, product: e.target.value });
  });
  $('#csv-mrr')?.addEventListener('click', () => downloadCsv(
    `mrr-bridge-${m.range.from}-${m.range.to}.csv`,
    ['app', 'opening', 'new', 'reactivation', 'expansion', 'contraction', 'churn', 'closing'],
    [['All', m.opening, m.new, m.reactivation, m.expansion, m.contraction, m.churn, m.closing],
      ...m.by_app.map((a) => [a.name, a.opening, a.new, a.reactivation, a.expansion, a.contraction, a.churn, a.closing])],
  ));
  $('#csv-cash')?.addEventListener('click', () => downloadCsv(
    'expected-cash-30d.csv',
    ['date', 'renewals', 'amount'],
    cash.by_day.map((d) => [d.date, d.count, d.amount]),
  ));
  $('#csv-queue')?.addEventListener('click', () => downloadCsv(
    'recoverable-subscribers.csv',
    ['app', 'subscriber', 'reason', 'product', 'country', 'price', 'mrr', 'days_left'],
    queue.rows.map((r) => [r.app_name, r.app_user_id, r.reason, r.product_id, r.country, r.price, r.mrr, r.days_left]),
  ));
  $('#csv-cohorts')?.addEventListener('click', () => downloadCsv(
    'cohort-retention.csv',
    ['month', 'size', 'm0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6'],
    cohorts.cohorts.map((c) => [c.month, c.size, ...c.rates.map((rate) => (rate == null ? '' : rate))]),
  ));

  charts.mrrParts = new Chart($('#mrrParts'), {
    type: 'bar',
    data: {
      labels: ['New', 'Reactivation', 'Expansion', 'Contraction', 'Churn'],
      datasets: [{
        label: 'MRR',
        data: [m.new, m.reactivation, m.expansion, m.contraction, m.churn],
        backgroundColor: ['#34d399', '#6ee7b7', '#60a5fa', '#fbbf24', '#f87171'],
      }],
    },
    options: {
      ...chartBaseOpts(),
      indexAxis: 'y',
      plugins: { legend: { display: false }, tooltip: { callbacks: { label: (c) => fmtMoney(c.raw) } } },
    },
  });
  charts.cashDays = new Chart($('#cashDays'), {
    type: 'bar',
    data: {
      labels: cash.by_day.map((d) => d.date.slice(5)),
      datasets: [{ label: 'Expected', data: cash.by_day.map((d) => d.amount), backgroundColor: '#7c5cff' }],
    },
    options: {
      ...chartBaseOpts(),
      plugins: { legend: { display: false }, tooltip: { callbacks: { label: (c) => fmtMoney(c.raw) } } },
    },
  });
}

async function renderLifetime() {
  const data = await api('/plan-ltv');
  const plans = data.plans || [];
  const ranked = plans.filter((plan) => plan.subscriptions > 0).sort((a, b) => b.avg_ltv - a.avg_ltv);
  const best = ranked[0];
  const isSandbox = STATE.env === 'sandbox';
  const isAllEnv = STATE.env === 'all';
  setTitle('Lifetime', 'When each plan is cancelled, and which one collects more');

  const timingNote = {
    weekly: 'Week 1 is a weekly subscription that stopped before the first renewal.',
    monthly: 'Month 1 is a monthly subscription that stopped before the first renewal.',
    yearly: 'Months are counted from the yearly charge. Month 1 stopped before a full month had passed. Cancelling in month 2 still keeps the yearly payment.',
  };

  $('#page').innerHTML = `
    ${isSandbox ? envBanner('sandbox') : ''}
    ${isAllEnv ? envBanner('all') : ''}
    <section class="card">
      <p class="note">${escapeHtml(data.basis)}</p>
      ${best ? `<p class="mt-3 font-medium">${escapeHtml(best.label)} has collected the most so far: ${fmtMoney(best.avg_ltv)} per subscription.</p>` : ''}
    </section>

    <section class="grid grid-cols-1 md:grid-cols-3 gap-4">
      ${plans.map((plan) => `
        <div class="kpi">
          <div class="kpi-label">${escapeHtml(plan.label)} average</div>
          <div class="kpi-value">${fmtMoney(plan.avg_ltv)}</div>
          <div class="kpi-delta">${fmtNum(plan.subscriptions)} subscriptions · median ${fmtMoney(plan.median_ltv)}</div>
        </div>
      `).join('')}
    </section>

    <section class="card">
      <div class="flex items-center justify-between gap-3 mb-3">
        <h3 class="font-semibold">Collected per subscription</h3>
        <button type="button" class="btn-ghost" id="csv-ltv">CSV</button>
      </div>
      <div class="h-64"><canvas id="ltvCompare"></canvas></div>
    </section>

    <section class="card">
      <div class="overflow-x-auto">
        <table class="table">
          <thead><tr>
            <th>Plan</th><th class="text-right">Subscriptions</th><th class="text-right">Still paying</th>
            <th class="text-right">Stopped</th><th class="text-right">Switched plan</th>
            <th class="text-right">Avg collected</th><th class="text-right">Median</th>
            <th class="text-right">Avg after stopping</th><th class="text-right">Avg charges</th>
          </tr></thead>
          <tbody>
            ${plans.map((plan) => `<tr>
              <td class="font-medium">${escapeHtml(plan.label)}</td>
              <td class="text-right">${fmtNum(plan.subscriptions)}</td>
              <td class="text-right">${fmtNum(plan.active)}</td>
              <td class="text-right">${fmtNum(plan.stopped)}</td>
              <td class="text-right">${fmtNum(plan.switched)}</td>
              <td class="text-right font-semibold">${fmtMoney(plan.avg_ltv)}</td>
              <td class="text-right">${fmtMoney(plan.median_ltv)}</td>
              <td class="text-right">${plan.stopped ? fmtMoney(plan.avg_stopped_ltv) : '—'}</td>
              <td class="text-right">${plan.avg_payments.toFixed(2)}</td>
            </tr>`).join('')}
          </tbody>
        </table>
      </div>
    </section>

    ${plans.map((plan) => `
      <section class="card">
        <h3 class="font-semibold">${escapeHtml(plan.label)} cancellations</h3>
        <p class="note mt-1 mb-3">${escapeHtml(timingNote[plan.id])}</p>
        ${plan.stopped ? `
          <div class="overflow-x-auto">
            <table class="table">
              <thead><tr>
                <th>${plan.timing === 'week' ? 'Week' : 'Month'}</th>
                <th class="text-right">Stopped</th>
                <th class="text-right">Share</th>
                <th>Of those who stopped</th>
                <th class="text-right">Cumulative</th>
              </tr></thead>
              <tbody>
                ${plan.buckets.map((bucket) => `<tr>
                  <td class="font-medium">${escapeHtml(bucket.label)}</td>
                  <td class="text-right">${fmtNum(bucket.count)}</td>
                  <td class="text-right">${fmtPct(bucket.share_pct, 1)}</td>
                  <td><div class="share"><span class="share-bar"><span style="width:${Math.max(0, Math.min(100, bucket.share_pct))}%"></span></span></div></td>
                  <td class="text-right">${fmtPct(bucket.cumulative_pct, 1)}</td>
                </tr>`).join('')}
              </tbody>
            </table>
          </div>
        ` : emptyState(plan.subscriptions ? 'No one on this plan has stopped yet. The average above is from subscriptions that are still running.' : 'No subscriptions on this plan.')}
      </section>
    `).join('')}

    ${data.by_app.length > 1 ? `
      <section class="card">
        <h3 class="font-semibold mb-3">Average by app</h3>
        <div class="overflow-x-auto">
          <table class="table">
            <thead><tr>
              <th>App</th>
              <th class="text-right">Weekly</th><th class="text-right">Weekly subs</th>
              <th class="text-right">Monthly</th><th class="text-right">Monthly subs</th>
              <th class="text-right">Yearly</th><th class="text-right">Yearly subs</th>
            </tr></thead>
            <tbody>
              ${data.by_app.map((app) => `<tr>
                <td class="font-medium">${escapeHtml(app.name)}</td>
                <td class="text-right">${fmtMoney(app.plans.weekly.avg_ltv)}</td>
                <td class="text-right">${fmtNum(app.plans.weekly.subscriptions)}</td>
                <td class="text-right">${fmtMoney(app.plans.monthly.avg_ltv)}</td>
                <td class="text-right">${fmtNum(app.plans.monthly.subscriptions)}</td>
                <td class="text-right">${fmtMoney(app.plans.yearly.avg_ltv)}</td>
                <td class="text-right">${fmtNum(app.plans.yearly.subscriptions)}</td>
              </tr>`).join('')}
            </tbody>
          </table>
        </div>
      </section>
    ` : ''}
  `;

  $('#csv-ltv')?.addEventListener('click', () => {
    const rows = [];
    for (const plan of plans) {
      rows.push([plan.label, 'summary', '', plan.subscriptions, plan.active, plan.stopped, plan.avg_ltv, plan.median_ltv, plan.avg_stopped_ltv]);
      for (const bucket of plan.buckets) {
        rows.push([plan.label, 'stopped', bucket.label, bucket.count, '', '', '', '', '', bucket.share_pct, bucket.cumulative_pct]);
      }
    }
    downloadCsv(
      'plan-lifetime.csv',
      ['plan', 'row', 'period', 'count', 'active', 'stopped', 'avg_ltv', 'median_ltv', 'avg_stopped_ltv', 'share_pct', 'cumulative_pct'],
      rows,
    );
  });

  charts.ltvCompare = new Chart($('#ltvCompare'), {
    type: 'bar',
    data: {
      labels: plans.map((plan) => plan.label),
      datasets: [
        { label: 'Average collected', data: plans.map((plan) => plan.avg_ltv), backgroundColor: '#7c5cff' },
        { label: 'Median', data: plans.map((plan) => plan.median_ltv), backgroundColor: '#6ee7b7' },
        { label: 'Average after stopping', data: plans.map((plan) => plan.avg_stopped_ltv), backgroundColor: '#fbbf24' },
      ],
    },
    options: {
      ...chartBaseOpts(),
      plugins: { tooltip: { callbacks: { label: (item) => `${item.dataset.label}: ${fmtMoney(item.raw)}` } } },
    },
  });
}

// ============================================================
// ROUTER
// ============================================================

const routes = {
  overview:    renderOverview,
  subscribers: renderSubscribers,
  new:         renderNewSubscribers,
  events:      renderEvents,
  renewals:    renderRenewals,
  churn:       renderChurn,
  products:    renderProducts,
  revenue:     renderRevenue,
  lifetime:    renderLifetime,
  insights:    renderInsights,
  geography:   renderGeography,
  debug:       renderDebug,
};

async function route() {
  destroyCharts();
  const hash = (location.hash || '#overview').slice(1);
  const [name] = hash.split('?');
  const fn = routes[name] || routes.overview;

  const active = name in routes ? name : 'overview';
  $$('.nav-link').forEach(a => {
    const on = a.dataset.route === active;
    a.classList.toggle('active', on);
    if (on) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  document.body.classList.remove('nav-open');
  $('#page').innerHTML = `<div class="page-loading"><span class="spinner"></span><span>Loading</span></div>`;
  try { await fn(); } catch (err) {
    $('#page').innerHTML = `<div class="card"><div class="text-red-400 font-medium mb-2">Failed to load</div><pre class="text-xs text-ink-400">${err.message}</pre></div>`;
  }
}

window.addEventListener('hashchange', route);
$('#refresh-btn').addEventListener('click', route);
$('#nav-toggle')?.addEventListener('click', () => document.body.classList.toggle('nav-open'));
$('#nav-scrim')?.addEventListener('click', () => document.body.classList.remove('nav-open'));

// App selector — re-route + reconnect SSE on change.
$('#app-select')?.addEventListener('change', (e) => {
  STATE.appId = e.target.value || '';
  if (STATE.appId) localStorage.setItem('rp.app_id', STATE.appId);
  else localStorage.removeItem('rp.app_id');
  startSse();
  route();
});

// Environment selector — same effect (re-route + reconnect SSE).
$('#env-select')?.addEventListener('change', (e) => {
  const v = (e.target.value || 'production').toLowerCase();
  STATE.env = ['production', 'sandbox', 'all'].includes(v) ? v : 'production';
  localStorage.setItem('rp.env', STATE.env);
  applyEnvBodyClass();
  startSse();
  route();
});

// Initial bootstrap: load apps first, then route + open SSE.
(async () => {
  await loadApps();
  route();
  startSse();
})();

// auto refresh KPI cards every 60s on overview
setInterval(() => {
  if ((location.hash || '#overview').startsWith('#overview')) route();
}, 60000);
