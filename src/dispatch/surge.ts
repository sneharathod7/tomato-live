import { distanceMeters, type Point } from '../shared/geo.js';

const ZONE_METERS = 3000;
const MAX_SURGE = 2.5;

/**
 * Surge around a restaurant: orders waiting nearby for each free rider slot nearby.
 * 1 means supply is fine. Under surge, dispatch searches wider, batches more readily,
 * and shows riders a higher payout.
 */
export function surgeAt(center: Point, waiting: Point[], freeSlots: { at: Point; slots: number }[]): number {
  const demand = waiting.filter((p) => distanceMeters(center, p) <= ZONE_METERS).length;
  const supply = freeSlots.reduce((n, s) => n + (distanceMeters(center, s.at) <= ZONE_METERS ? s.slots : 0), 0);
  const ratio = demand / Math.max(supply, 1);
  return Math.round(Math.min(MAX_SURGE, Math.max(1, ratio)) * 100) / 100;
}
