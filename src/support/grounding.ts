import type { Status } from '../orders/stateMachine.js';

/** Phrases that claim something has happened, and the statuses in which that is true. */
const CLAIMS: [RegExp, Status[]][] = [
  [/\b(has been|was|been|is|already|got) (already )?delivered\b/i, ['DELIVERED']],
  [/\b(has been|was|been|is|got) (already )?cancell?ed\b/i, ['CANCELLED']],
  [/\b(has|have|been|was) (already )?(picked up|collected)\b|\bout for delivery\b/i, ['PICKED_UP', 'DELIVERED']],
  [/\b(food|order|it) is (now )?ready\b/i, ['READY', 'PICKED_UP']],
  [/\b(being prepared|is preparing|in the kitchen)\b/i, ['ACCEPTED']],
];
const NEGATED = /\b(not|n't|yet to|hasn't|isn't|wasn't|once|when|until|after|before|if)\b[^.!?]*$/i;

/**
 * Checks a language model's reply against the facts it was given. Any number that is not in
 * the tool results, or any claim that contradicts the real status, rejects the whole reply.
 */
export function isGrounded(reply: string, status: Status, facts: unknown): boolean {
  const known = new Set(JSON.stringify(facts).match(/\d+/g) ?? []);
  for (const number of reply.replace(/ord_\w+/g, '').match(/\d+/g) ?? []) if (!known.has(number)) return false;
  for (const [claim, trueIn] of CLAIMS) {
    const found = claim.exec(reply);
    if (!found || trueIn.includes(status)) continue;
    if (!NEGATED.test(reply.slice(0, found.index)) && !/\bnot\b|n't/i.test(found[0])) return false;
  }
  return reply.trim().length > 0;
}
