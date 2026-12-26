import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError } from '../shared/errors.js';

const mac = (secret: string, timestamp: string, rawBody: Buffer | string) =>
  createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest();

export function sign(secret: string, rawBody: string, timestamp = Math.floor(Date.now() / 1000)): string {
  return `t=${timestamp},v1=${mac(secret, String(timestamp), rawBody).toString('hex')}`;
}

const reject = (code: string, message: string) => new AppError(401, code, message);

/**
 * Checks "t=<unix seconds>,v1=<hex>". The timestamp is inside the signed content, so an
 * attacker who captured an old webhook cannot refresh it without knowing the secret.
 */
export function verifySignature(
  secret: string, header: string | undefined, rawBody: Buffer, toleranceSeconds: number, now = Date.now(),
): void {
  const match = /^t=(\d{1,12}),\s*v1=([0-9a-f]{64})$/i.exec(header ?? '');
  if (!match) throw reject('BAD_SIGNATURE', 'X-Signature is missing or malformed');
  const [, timestamp = '', given = ''] = match;
  if (!timingSafeEqual(mac(secret, timestamp, rawBody), Buffer.from(given, 'hex'))) {
    throw reject('BAD_SIGNATURE', 'The signature does not match');
  }
  if (Math.abs(now / 1000 - Number(timestamp)) > toleranceSeconds) {
    throw reject('STALE_WEBHOOK', 'The webhook timestamp is outside the allowed window');
  }
}
