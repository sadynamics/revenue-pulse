import { db } from '../db.js';
import { sendConsumptionInformation } from './appstore-api.js';

/**
 * Apple Send Consumption Information.
 * https://developer.apple.com/documentation/appstoreserverapi/send-consumption-information
 *
 * Play time is not tracked, so it is always undeclared (0). Dollar buckets come
 * from events we already stored. Credit use comes from the app's own server.
 */

const MOMO_BUNDLE_ID = () => (process.env.MOMO_BUNDLE_ID || 'collabrains.Momo-AI').trim();

export function momoBundleId() {
  return MOMO_BUNDLE_ID();
}

export function isMomoApp(app) {
  return !!app && app.bundle_id === MOMO_BUNDLE_ID();
}

function accountTenure(createdMs) {
  if (!createdMs || !Number.isFinite(createdMs)) return 0;
  const days = (Date.now() - createdMs) / 86_400_000;
  if (days < 0) return 0;
  if (days < 3) return 1;
  if (days < 10) return 2;
  if (days < 30) return 3;
  if (days < 90) return 4;
  if (days < 180) return 5;
  if (days < 365) return 6;
  return 7;
}

/** Apple lifetime dollar enum. null means we have no figure (undeclared). */
export function dollarBucket(amount) {
  if (amount == null || !Number.isFinite(amount)) return 0;
  if (amount <= 0) return 1;
  if (amount < 50) return 2;
  if (amount < 100) return 3;
  if (amount < 500) return 4;
  if (amount < 1000) return 5;
  if (amount < 2000) return 6;
  return 7;
}

const CONSUMPTION = { undeclared: 0, not_consumed: 1, partial: 2, full: 3 };
const USER_STATUS = { undeclared: 0, active: 1, suspended: 2, terminated: 3, limited: 4 };
const REFUND_PREF = { undeclared: 0, grant: 1, decline: 2, no_preference: 3 };

function refundPreference(consumption) {
  if (consumption === 'full') return REFUND_PREF.decline;
  if (consumption === 'not_consumed') return REFUND_PREF.grant;
  if (consumption === 'partial') return REFUND_PREF.no_preference;
  return REFUND_PREF.undeclared;
}

function lifetimeDollars(appId, { originalTransactionId, appUserId, accountToken, fallbackPurchased }) {
  const row = db.prepare(`
    SELECT
      SUM(CASE WHEN type IN ('INITIAL_PURCHASE', 'RENEWAL', 'NON_RENEWING_PURCHASE')
               THEN COALESCE(price_usd, 0) ELSE 0 END) AS purchased,
      SUM(CASE WHEN type = 'REFUND' THEN ABS(COALESCE(price_usd, 0)) ELSE 0 END) AS refunded,
      COUNT(*) AS n
    FROM events
    WHERE app_id = ?
      AND (
        (? IS NOT NULL AND original_transaction_id = ?)
        OR (? IS NOT NULL AND app_user_id = ?)
        OR (? IS NOT NULL AND app_user_id = ?)
      )
  `).get(
    appId,
    originalTransactionId || null, originalTransactionId || null,
    appUserId || null, appUserId || null,
    accountToken || null, accountToken || null,
  );
  let purchased = Number(row?.purchased) || 0;
  const refunded = Number(row?.refunded) || 0;
  const seen = Number(row?.n) || 0;
  if (purchased <= 0 && fallbackPurchased > 0) purchased = fallbackPurchased;
  return {
    purchased: purchased > 0 ? purchased : null,
    refunded: seen === 0 ? null : refunded,
  };
}

async function fetchMomoFacts(event) {
  const url = (process.env.MOMO_CONSUMPTION_URL || '').trim();
  const secret = (process.env.MOMO_INTERNAL_SECRET || '').trim();
  if (!url || !secret) {
    const err = new Error('momo_consumption_not_configured');
    err.status = 500;
    throw err;
  }
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${secret}`,
    },
    body: JSON.stringify({
      transactionId: event.transaction_id || null,
      originalTransactionId: event.original_transaction_id || null,
      appAccountToken: event.app_user_id && event.app_user_id.includes('-') ? event.app_user_id : null,
    }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    const err = new Error(`momo_consumption_http_${res.status}`);
    err.status = 502;
    throw err;
  }
  return res.json();
}

function buildBody(facts, dollars) {
  const consumption = CONSUMPTION[facts.consumption] != null ? facts.consumption : 'undeclared';
  const status = USER_STATUS[facts.userStatus] != null ? facts.userStatus : 'active';
  const createdMs = facts.accountCreatedAt ? Number(facts.accountCreatedAt) * 1000 : null;
  const token = typeof facts.appAccountToken === 'string' && /^[0-9a-f-]{36}$/i.test(facts.appAccountToken)
    ? facts.appAccountToken
    : undefined;
  const body = {
    accountTenure: accountTenure(createdMs),
    consumptionStatus: CONSUMPTION[consumption],
    customerConsented: true,
    deliveryStatus: facts.delivered === false ? 5 : 0,
    lifetimeDollarsPurchased: dollarBucket(dollars.purchased),
    lifetimeDollarsRefunded: dollarBucket(dollars.refunded),
    platform: 1,
    playTime: 0,
    refundPreference: refundPreference(consumption),
    sampleContentProvided: facts.sampleContentProvided === true,
    userStatus: USER_STATUS[status],
  };
  if (token) body.appAccountToken = token;
  return body;
}

/**
 * Ask Momosi how the purchase was used, then send that to Apple.
 * Throws when Momosi or Apple is unreachable so Apple retries within 12 hours.
 * Skips (no throw) when the purchase is not tied to an account that agreed to the privacy policy.
 */
export async function respondToConsumption({ app, event }) {
  if (!isMomoApp(app)) return { sent: false, reason: 'not_momo' };
  if (!event?.transaction_id) return { sent: false, reason: 'no_transaction' };

  const facts = await fetchMomoFacts(event);
  if (!facts?.found || facts.customerConsented !== true) {
    console.log(`[consumption] skipped app=${app.id} reason=${facts?.found ? 'no_consent' : 'unknown_account'}`);
    return { sent: false, reason: facts?.found ? 'no_consent' : 'unknown_account' };
  }

  const dollars = lifetimeDollars(app.id, {
    originalTransactionId: event.original_transaction_id,
    appUserId: event.app_user_id,
    accountToken: facts.appAccountToken,
    fallbackPurchased: Number(event.price_usd) || 0,
  });
  const body = buildBody(facts, dollars);
  const environment = event.environment === 'SANDBOX' ? 'Sandbox' : 'Production';
  await sendConsumptionInformation(event.transaction_id, body, { app, environment });
  console.log(
    `[consumption] sent app=${app.id} env=${environment} status=${facts.consumption} user=${facts.userStatus}`
  );
  return { sent: true, consumption: facts.consumption };
}

export async function forwardToMomo(app, signedPayload) {
  if (!isMomoApp(app)) return true;
  const url = (process.env.MOMO_NOTIFY_URL || '').trim();
  if (!url || !signedPayload) return true;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-by': 'revenue-pulse',
    },
    body: JSON.stringify({ signedPayload }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    const err = new Error(`momo_forward_http_${res.status}`);
    err.status = 502;
    throw err;
  }
  return true;
}
