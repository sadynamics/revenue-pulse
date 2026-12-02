import { readFileSync, existsSync } from 'node:fs';
import { db } from '../db.js';

/**
 * Apps registry — multi-app support.
 *
 * Two configuration modes:
 *
 *   A) Multi-app via APPS_CONFIG (JSON array, recommended for >1 app):
 *
 *      APPS_CONFIG='[
 *        { "id": "myapp",  "bundle_id": "com.acme.myapp" },
 *        { "id": "myapp2", "bundle_id": "com.acme.myapp2", "environment": "Sandbox" }
 *      ]'
 *
 *      App Store Server API credentials (issuer_id, key_id, private_key) are
 *      shared across an Apple Developer team, so by default they are read once
 *      from the global APPSTORE_ISSUER_ID / APPSTORE_KEY_ID /
 *      APPSTORE_PRIVATE_KEY[_PATH] env vars and applied to every app.
 *
 *      Per-app override is still supported (different team / different key per
 *      app). Just include `issuer_id`, `key_id`, `private_key` (or
 *      `private_key_path`) inside that app's JSON entry.
 *
 *   B) Single-app via legacy env vars (fully backward compatible):
 *
 *      APPSTORE_BUNDLE_ID, APPSTORE_ISSUER_ID, APPSTORE_KEY_ID,
 *      APPSTORE_PRIVATE_KEY[_PATH], APPSTORE_ENVIRONMENT
 *
 *      The single app's `id` defaults to APPSTORE_APP_ID, otherwise to the
 *      bundle_id verbatim.
 *
 * Once loaded, the registry mirrors the public app metadata into the `apps`
 * table so SQL queries can JOIN if needed. Secrets (private_key, issuer_id,
 * key_id) live only in memory.
 */

const _byId = new Map();
const _byBundleId = new Map();

function readPrivateKey(inline, path) {
  if (inline && inline.includes('BEGIN')) {
    return inline.replace(/\\n/g, '\n').trim();
  }
  if (path && existsSync(path)) {
    return readFileSync(path, 'utf8').trim();
  }
  return null;
}

function normalizeApp(raw, defaults = {}) {
  if (!raw || typeof raw !== 'object') return null;

  const bundleId = (raw.bundle_id || raw.bundleId || '').toString().trim();
  if (!bundleId) return null;

  const id = (raw.id || raw.app_id || raw.appId || raw.slug || bundleId)
    .toString()
    .trim();
  if (!id) return null;

  const envRaw = (raw.environment || raw.env || defaults.environment || 'Production')
    .toString()
    .trim();
  const environment = /sandbox/i.test(envRaw) ? 'Sandbox' : 'Production';

  // Per-app credentials override the team-wide defaults. Apple App Store
  // Server API keys are tied to a Developer team, so most setups can leave
  // these empty per-app and let `defaults` (from APPSTORE_* env) provide them.
  const inlineKey = raw.private_key || raw.privateKey;
  const keyPath = raw.private_key_path || raw.privateKeyPath;
  const privateKey =
    readPrivateKey(inlineKey, keyPath) ?? defaults.private_key ?? null;

  const issuerId =
    (raw.issuer_id || raw.issuerId || '').toString().trim() ||
    defaults.issuer_id ||
    null;

  const keyId =
    (raw.key_id || raw.keyId || '').toString().trim() ||
    defaults.key_id ||
    null;

  return {
    id,
    name: (raw.name || id).toString(),
    bundle_id: bundleId,
    environment,
    issuer_id: issuerId,
    key_id: keyId,
    private_key: privateKey,
  };
}

function readGlobalCredentials() {
  // Team-wide defaults read from legacy APPSTORE_* env vars; these are reused
  // by every app in APPS_CONFIG unless that app overrides them explicitly.
  const issuer = (process.env.APPSTORE_ISSUER_ID || '').trim() || null;
  const key = (process.env.APPSTORE_KEY_ID || '').trim() || null;
  const privKey = readPrivateKey(
    process.env.APPSTORE_PRIVATE_KEY,
    process.env.APPSTORE_PRIVATE_KEY_PATH
  );
  const env = (process.env.APPSTORE_ENVIRONMENT || '').trim() || null;
  return {
    issuer_id: issuer,
    key_id: key,
    private_key: privKey,
    environment: env,
  };
}

function loadFromEnv() {
  const apps = [];
  const globals = readGlobalCredentials();

  // (A) APPS_CONFIG JSON
  const raw = process.env.APPS_CONFIG;
  if (raw) {
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        for (const a of arr) {
          const n = normalizeApp(a, globals);
          if (n) apps.push(n);
        }
      } else {
        console.warn('[apps] APPS_CONFIG must be a JSON array, ignoring.');
      }
    } catch (err) {
      console.warn(`[apps] APPS_CONFIG parse failed: ${err.message}. Falling back to legacy env.`);
    }
  }

  // (B) Legacy single-app fallback (only if APPS_CONFIG produced nothing)
  if (apps.length === 0 && process.env.APPSTORE_BUNDLE_ID) {
    const bundleId = process.env.APPSTORE_BUNDLE_ID.trim();
    const id = (process.env.APPSTORE_APP_ID || bundleId).trim();
    const legacy = normalizeApp(
      {
        id,
        name: process.env.APPSTORE_APP_NAME || id,
        bundle_id: bundleId,
        environment: process.env.APPSTORE_ENVIRONMENT || 'Production',
      },
      globals
    );
    if (legacy) apps.push(legacy);
  }

  return apps;
}

const upsertAppStmt = db.prepare(`
  INSERT INTO apps (id, name, bundle_id, environment, created_at_ms)
  VALUES (@id, @name, @bundle_id, @environment, @created_at_ms)
  ON CONFLICT(id) DO UPDATE SET
    name        = excluded.name,
    bundle_id   = excluded.bundle_id,
    environment = excluded.environment
`);

export function reloadApps() {
  const apps = loadFromEnv();

  _byId.clear();
  _byBundleId.clear();

  // ---- Reconcile renames from previous deploys ----
  // If a configured app shares its bundle_id with an existing apps row that
  // has a different id (e.g. legacy single-app deploy used id="<bundle>" and
  // now APPS_CONFIG uses id="torq"), migrate the historical events/subs/
  // notifications to the new id and delete the old apps row. This keeps
  // existing analytics tied to the renamed app.
  const existingRows = db.prepare(`SELECT id, bundle_id FROM apps`).all();
  const existingIdsByBundle = new Map();
  for (const row of existingRows) {
    if (!existingIdsByBundle.has(row.bundle_id)) {
      existingIdsByBundle.set(row.bundle_id, []);
    }
    existingIdsByBundle.get(row.bundle_id).push(row.id);
  }

  const newIdsByBundle = new Map();
  for (const a of apps) newIdsByBundle.set(a.bundle_id, a.id);

  const updateEventsAppId = db.prepare(`UPDATE events SET app_id = ? WHERE app_id = ?`);
  const updateSubsAppId = db.prepare(`UPDATE OR IGNORE subscribers SET app_id = ? WHERE app_id = ?`);
  const deleteSubsLeftover = db.prepare(`DELETE FROM subscribers WHERE app_id = ?`);
  const updateNotifsAppId = db.prepare(`UPDATE notifications SET app_id = ? WHERE app_id = ?`);
  const deleteAppById = db.prepare(`DELETE FROM apps WHERE id = ?`);

  for (const [bundleId, newId] of newIdsByBundle.entries()) {
    const oldIds = existingIdsByBundle.get(bundleId) || [];
    for (const oldId of oldIds) {
      if (oldId === newId) continue;
      try {
        const ev = updateEventsAppId.run(newId, oldId);
        const su = updateSubsAppId.run(newId, oldId);
        // UPDATE OR IGNORE leaves any conflicting rows (very rare) behind;
        // clean them up so the old id has no orphans.
        const suLeft = deleteSubsLeftover.run(oldId);
        const nf = updateNotifsAppId.run(newId, oldId);
        deleteAppById.run(oldId);
        console.log(
          `[apps][migrate] renamed app ${oldId} → ${newId} (bundle_id=${bundleId}): ` +
          `${ev.changes} events, ${su.changes + suLeft.changes} subscribers, ${nf.changes} notifications`
        );
      } catch (err) {
        console.warn(`[apps][migrate] failed to rename ${oldId} → ${newId}: ${err.message}`);
      }
    }
  }

  const now = Date.now();
  for (const app of apps) {
    _byId.set(app.id, app);
    _byBundleId.set(app.bundle_id, app);
    upsertAppStmt.run({
      id: app.id,
      name: app.name,
      bundle_id: app.bundle_id,
      environment: app.environment,
      created_at_ms: now,
    });
  }

  hydrateDiscoveredApps();
  discoverBundlesFromEvents();
  const loaded = getApps();
  if (loaded.length === 0) {
    console.warn('[apps] No apps configured. Set APPS_CONFIG (JSON array) or legacy APPSTORE_* env vars.');
  } else {
    console.log(`[apps] Loaded ${loaded.length} app(s): ${loaded.map(a => `${a.id}(${a.bundle_id})`).join(', ')}`);
  }

  // After reloading, rows that had NULL app_id (e.g. before the migration ran
  // or seeded test data) should be associated with the default app.
  const defaultApp = apps[0];
  if (defaultApp) {
    db.prepare(`UPDATE events SET app_id = ? WHERE app_id IS NULL OR app_id = ''`).run(defaultApp.id);
    db.prepare(`UPDATE notifications SET app_id = ? WHERE app_id IS NULL OR app_id = ''`).run(defaultApp.id);
    db.prepare(`UPDATE subscribers SET app_id = ? WHERE app_id IS NULL OR app_id = ''`).run(defaultApp.id);
  }

  return apps;
}

export function getApps() {
  return Array.from(_byId.values());
}

export function getAppIds() {
  return Array.from(_byId.keys());
}

export function getAppById(id) {
  if (!id) return null;
  return _byId.get(id) || null;
}

export function getAppByBundleId(bundleId) {
  if (!bundleId) return null;
  return _byBundleId.get(bundleId) || null;
}

export function getDefaultApp() {
  return _byId.values().next().value || null;
}

export function isAppApiConfigured(app) {
  return !!(app && app.bundle_id && app.issuer_id && app.key_id && app.private_key);
}

/**
 * Resolve the `app_id` for an incoming notification:
 *   1. By bundleId if provided  (preferred — exact match)
 *   2. Fallback to default app  (lenient mode — useful for /webhook/test)
 *   3. Returns null if no apps are configured
 */
export function resolveAppForBundleId(bundleId, { strict = false } = {}) {
  const exact = getAppByBundleId(bundleId);
  if (exact) return exact;
  if (strict) return null;
  return getDefaultApp();
}

function labelFromBundle(bundleId) {
  const last = String(bundleId).split('.').filter(Boolean).pop() || bundleId;
  return last.split(/[-_]+/).filter(Boolean).map((word) => {
    if (word.length > 1 && word === word.toUpperCase()) return word;
    return word.charAt(0).toUpperCase() + word.slice(1);
  }).join(' ');
}

function idFromBundle(bundleId) {
  const last = String(bundleId).split('.').filter(Boolean).pop() || bundleId;
  const base = last.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'app';
  if (!_byId.has(base) || _byId.get(base).bundle_id === bundleId) return base;
  let n = 2;
  while (_byId.has(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}

function validBundleId(bundleId) {
  return typeof bundleId === 'string' && /^[A-Za-z0-9][A-Za-z0-9.-]{2,200}$/.test(bundleId) && bundleId.includes('.');
}

function registerApp(app) {
  _byId.set(app.id, app);
  _byBundleId.set(app.bundle_id, app);
  upsertAppStmt.run({
    id: app.id,
    name: app.name,
    bundle_id: app.bundle_id,
    environment: app.environment,
    created_at_ms: Date.now(),
  });
}

function discoverBundlesFromEvents() {
  let rows;
  try {
    rows = db.prepare(`
      SELECT json_extract(raw_json, '$.data.bundleId') AS bundle,
             json_extract(raw_json, '$.data.environment') AS environment
      FROM events
      WHERE json_extract(raw_json, '$.data.bundleId') IS NOT NULL
      GROUP BY bundle, environment
    `).all();
  } catch (err) {
    console.warn(`[apps] bundle discovery scan failed: ${err.message}`);
    return;
  }
  const production = new Set();
  const sandbox = new Set();
  for (const row of rows) {
    if (!row.bundle || _byBundleId.has(row.bundle)) continue;
    if (String(row.environment || '').toUpperCase() === 'SANDBOX') sandbox.add(row.bundle);
    else production.add(row.bundle);
  }
  for (const bundle of production) ensureAppForBundle(bundle, 'Production');
  for (const bundle of sandbox) {
    if (_byBundleId.has(bundle)) continue;
    ensureAppForBundle(bundle, 'Sandbox');
  }
}

function hydrateDiscoveredApps() {
  const globals = readGlobalCredentials();
  const rows = db.prepare(`SELECT id, name, bundle_id, environment FROM apps`).all();
  for (const row of rows) {
    if (!row.bundle_id || _byBundleId.has(row.bundle_id)) continue;
    const app = normalizeApp(row, globals);
    if (!app) continue;
    _byId.set(app.id, app);
    _byBundleId.set(app.bundle_id, app);
  }
}

function adoptEventsForBundle(bundleId, appId) {
  const needle = `"bundleId":"${bundleId}"`;
  const rows = db.prepare(`
    SELECT id, app_id, app_user_id
    FROM events
    WHERE instr(raw_json, ?) > 0 AND app_id != ?
  `).all(needle, appId);
  if (!rows.length) return { events: 0, subscribers: 0, notifications: 0 };

  const moveEvent = db.prepare(`UPDATE events SET app_id = ? WHERE id = ?`);
  const moveNotif = db.prepare(`UPDATE notifications SET app_id = ? WHERE event_id = ?`);
  const remaining = db.prepare(`SELECT COUNT(*) AS c FROM events WHERE app_id = ? AND app_user_id = ?`);
  const moveSub = db.prepare(`UPDATE subscribers SET app_id = ? WHERE app_id = ? AND app_user_id = ?`);
  const subExists = db.prepare(`SELECT 1 AS x FROM subscribers WHERE app_id = ? AND app_user_id = ?`);
  let notifications = 0;
  let subscribers = 0;
  const users = new Map();

  const run = db.transaction(() => {
    for (const row of rows) {
      moveEvent.run(appId, row.id);
      notifications += moveNotif.run(appId, row.id).changes;
      if (row.app_user_id) users.set(`${row.app_id}\0${row.app_user_id}`, [row.app_id, row.app_user_id]);
    }
    for (const [oldApp, user] of users.values()) {
      if (remaining.get(oldApp, user).c > 0) continue;
      if (subExists.get(appId, user)) continue;
      subscribers += moveSub.run(appId, oldApp, user).changes;
    }
  });
  run();
  return { events: rows.length, subscribers, notifications };
}

/**
 * A notification for a bundle we have not configured becomes its own app.
 * Team API credentials are reused, and events previously filed under another
 * app because the bundle was unknown are moved across.
 */
export function ensureAppForBundle(bundleId, environment) {
  if (!validBundleId(bundleId)) return null;
  const existing = getAppByBundleId(bundleId);
  if (existing) return existing;

  const app = normalizeApp({
    id: idFromBundle(bundleId),
    name: labelFromBundle(bundleId),
    bundle_id: bundleId,
    environment: environment || 'Production',
  }, readGlobalCredentials());
  if (!app) return null;

  registerApp(app);
  const moved = adoptEventsForBundle(bundleId, app.id);
  console.log(
    `[apps] discovered ${bundleId} as ${app.id} (${app.name}); ` +
    `moved ${moved.events} events, ${moved.subscribers} subscribers, ${moved.notifications} notifications`
  );
  return app;
}

/** Public-safe app metadata (no secrets) for the API. */
export function publicApp(app) {
  if (!app) return null;
  return {
    id: app.id,
    name: app.name,
    bundle_id: app.bundle_id,
    environment: app.environment,
    api_configured: isAppApiConfigured(app),
  };
}
