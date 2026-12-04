/**
 * Checks GLPI webhook signatures.
 *
 * GLPI (src/Webhook.php) sends:
 *   X-GLPI-timestamp: unix seconds, set when the event was raised
 *   X-GLPI-signature: hex HMAC-SHA256 of (raw body + timestamp) with the webhook secret
 *
 * Retries of a queued webhook reuse the ORIGINAL headers, so a retry can carry a timestamp
 * that is hours old. We therefore allow a generous age and stop replays by remembering
 * which events were already handled (see Store.markSeen), not by a tight time window.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

/** Retries can take a while (GLPI's queued webhook cron), so allow two days. */
export const MAX_AGE_SECONDS = 2 * 24 * 60 * 60;
/** Small allowance for clocks that differ between the GLPI and bot servers. */
export const MAX_FUTURE_SECONDS = 5 * 60;

export type SignatureResult = { ok: true } | { ok: false; reason: 'missing' | 'bad_timestamp' | 'too_old' | 'mismatch' };

export function sign(rawBody: string, timestamp: string, secret: string): string {
  return createHmac('sha256', secret).update(rawBody + timestamp, 'utf8').digest('hex');
}

export function verifySignature(
  rawBody: string,
  timestamp: string | undefined,
  signature: string | undefined,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): SignatureResult {
  if (!timestamp || !signature || secret === '') {
    return { ok: false, reason: 'missing' };
  }
  if (!/^\d{1,12}$/.test(timestamp)) {
    return { ok: false, reason: 'bad_timestamp' };
  }
  const age = nowSeconds - Number(timestamp);
  if (age > MAX_AGE_SECONDS || age < -MAX_FUTURE_SECONDS) {
    return { ok: false, reason: 'too_old' };
  }

  const expected = Buffer.from(sign(rawBody, timestamp, secret), 'utf8');
  const given = Buffer.from(signature.trim().toLowerCase(), 'utf8');
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    return { ok: false, reason: 'mismatch' };
  }

  return { ok: true };
}
