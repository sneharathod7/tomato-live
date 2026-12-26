import { randomBytes } from 'node:crypto';

/**
 * Prefixed text ids, such as ord_mb1x2k3l9f3c2a1b7d5e. The time part keeps index
 * inserts roughly sequential; the random part makes ids unguessable.
 */
export type IdPrefix = 'cus' | 'rst' | 'rdr' | 'adm' | 'ord' | 'off';
export const newId = (prefix: IdPrefix) =>
  `${prefix}_${Date.now().toString(36)}${randomBytes(8).toString('hex')}`;
