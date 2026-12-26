/**
 * Is window matching worth its complexity? Compares it with the obvious alternative,
 * giving each order in turn to its nearest free rider, on random city snapshots.
 * Pure computation: no server or database needed.  npm run bench:matching
 */
import { matchOrders, type Candidate, type WaitingOrder } from '../src/dispatch/matcher.js';
import { distanceMeters, offsetPoint } from '../src/shared/geo.js';

// Fixed seed (mulberry32), so everyone gets the same numbers.
let seed = 20261227;
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const somewhere = () => offsetPoint({ lat: 12.97, lng: 77.59 }, (random() - 0.5) * 6000, (random() - 0.5) * 6000);

function greedy(orders: WaitingOrder[], riders: Candidate[]): number[] {
  const free = [...riders];
  return orders.map((o) => {
    free.sort((a, b) => distanceMeters(a.at, o.pickup) - distanceMeters(b.at, o.pickup));
    return distanceMeters(free.shift()!.at, o.pickup);
  });
}
const mean = (l: number[]) => l.reduce((a, b) => a + b, 0) / l.length;
const p95 = (l: number[]) => [...l].sort((a, b) => a - b)[Math.floor(l.length * 0.95)]!;

const table = [];
for (const [orderCount, riderCount] of [[1, 20], [5, 20], [10, 20], [20, 20], [50, 60], [100, 100]] as const) {
  const greedyM: number[] = [];
  const matchedM: number[] = [];
  let ms = 0;
  const runs = 200;
  for (let run = 0; run < runs; run++) {
    const orders: WaitingOrder[] = Array.from({ length: orderCount }, (_, i) => ({
      id: `o${i}`, pickup: somewhere(), drop: somewhere(), waitedSeconds: 0, radiusMeters: 1e6, fleet: null, excluded: new Set<string>() }));
    const riders: Candidate[] = Array.from({ length: riderCount }, (_, i) => ({
      id: `r${i}`, at: somewhere(), freeSlots: 1, confirmed: true, fleet: null, orders: [] }));
    greedyM.push(...greedy(orders, riders));
    const started = performance.now();
    matchedM.push(...matchOrders(orders, riders).map((m) => m.distanceMeters));
    ms += performance.now() - started;
  }
  table.push({
    'orders / riders': `${orderCount} / ${riderCount}`,
    'greedy mean m': Math.round(mean(greedyM)), 'matched mean m': Math.round(mean(matchedM)),
    'mean saved': `${Math.round((1 - mean(matchedM) / mean(greedyM)) * 100)}%`,
    'greedy p95 m': Math.round(p95(greedyM)), 'matched p95 m': Math.round(p95(matchedM)),
    'ms per run': (ms / runs).toFixed(2),
  });
}
console.table(table);
