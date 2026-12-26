import { distanceMeters, type Point } from '../shared/geo.js';
import { insertOrder, planRoute, routeCost, type Route, type RouteOrder } from '../shared/route.js';
import { minCostAssignment } from './hungarian.js';

/**
 * Pure matching logic: no database, no clock, no network. Given waiting orders and
 * available riders, decide who should be offered what.
 */
export interface WaitingOrder {
  id: string;
  pickup: Point;
  drop: Point;
  waitedSeconds: number;
  radiusMeters: number;
  fleet: string | null;
  /** Riders who already saw this order in the current round. */
  excluded: ReadonlySet<string>;
}
export interface Candidate {
  id: string;
  at: Point;
  freeSlots: number;
  confirmed: boolean;
  fleet: string | null;
  /** Orders this rider already holds or has been offered. */
  orders: RouteOrder[];
}
export interface Match {
  orderId: string;
  riderId: string;
  distanceMeters: number;
  pickupSeconds: number;
  batched: boolean;
}

const IMPOSSIBLE = 1e9;
/** Placed by a test hook and never pinged: usable, but anyone with a real ping wins. */
const UNCONFIRMED_PENALTY = 3600;
const OTHER_FLEET_PENALTY = 1800;
/** Two orders travel together only from (almost) the same kitchen. */
const SAME_KITCHEN_METERS = 300;
/** Largest extra customer wait, in seconds, that sharing a rider may cause. */
export const BATCH_TOLERANCE_SECONDS = 240;

const asRouteOrder = (o: WaitingOrder): RouteOrder => ({ id: o.id, pickup: o.pickup, drop: o.drop, pickedUp: false });

/** One order, or two that should share a rider. */
type Bundle = WaitingOrder[];

/**
 * Pairs orders from the same kitchen when delivering them together keeps both customers
 * close to a direct delivery. Cheapest pairs first.
 */
export function pairOrders(orders: WaitingOrder[], toleranceSeconds: number): Bundle[] {
  const pairs: { a: number; b: number; extra: number }[] = [];
  const direct = orders.map((o) => planRoute(o.pickup, [asRouteOrder(o)]).deliveredIn.get(o.id)!);
  for (let a = 0; a < orders.length; a++) {
    for (let b = a + 1; b < orders.length; b++) {
      const x = orders[a]!;
      const y = orders[b]!;
      if (x.fleet !== y.fleet || distanceMeters(x.pickup, y.pickup) > SAME_KITCHEN_METERS) continue;
      const together = planRoute(x.pickup, [asRouteOrder(x), asRouteOrder(y)]).deliveredIn;
      const extra = Math.max(together.get(x.id)! - direct[a]!, together.get(y.id)! - direct[b]!);
      if (extra <= toleranceSeconds) pairs.push({ a, b, extra });
    }
  }
  pairs.sort((p, q) => p.extra - q.extra);
  const used = new Set<number>();
  const bundles: Bundle[] = [];
  for (const { a, b } of pairs) {
    if (used.has(a) || used.has(b)) continue;
    used.add(a).add(b);
    bundles.push([orders[a]!, orders[b]!]);
  }
  orders.forEach((order, i) => { if (!used.has(i)) bundles.push([order]); });
  return bundles;
}

/**
 * Cost of giving a bundle to a rider: how much later everyone eats, plus the rider's extra
 * time. For free riders this ranks purely by distance, so a lone order goes to the nearest.
 * Orders that have waited longer are cheaper, so they win when riders are scarce.
 */
function bundleCost(bundle: Bundle, rider: Candidate, current: Route): number {
  if (rider.freeSlots < bundle.length) return IMPOSSIBLE;
  let route = current;
  let cost = 0;
  for (const order of bundle) {
    if (order.excluded.has(rider.id)) return IMPOSSIBLE;
    if (distanceMeters(rider.at, order.pickup) > order.radiusMeters) return IMPOSSIBLE;
    route = insertOrder(rider.at, route, asRouteOrder(order));
    if (order.fleet !== rider.fleet) cost += OTHER_FLEET_PENALTY;
    cost -= order.waitedSeconds;
  }
  if (!rider.confirmed) cost += UNCONFIRMED_PENALTY;
  return cost + routeCost(route) - routeCost(current);
}

function assign(bundles: Bundle[], riders: Candidate[]): { bundle: Bundle; rider: Candidate }[] {
  if (bundles.length === 0 || riders.length === 0) return [];
  const routes = riders.map((r) => planRoute(r.at, r.orders));
  const cost = bundles.map((b) => riders.map((r, i) => bundleCost(b, r, routes[i]!)));
  // The algorithm wants rows <= columns, so flip the table when orders outnumber riders.
  const flip = bundles.length > riders.length;
  const table = flip ? riders.map((_, r) => bundles.map((__, b) => cost[b]![r]!)) : cost;
  return minCostAssignment(table).flatMap((column, row) => {
    const [b, r] = flip ? [column, row] : [row, column];
    return cost[b]![r]! >= IMPOSSIBLE / 2 ? [] : [{ bundle: bundles[b]!, rider: riders[r]! }];
  });
}

/** Each rider gets at most one bundle per run; leftover orders wait for the next one. */
export function matchOrders(orders: WaitingOrder[], riders: Candidate[], toleranceSeconds = BATCH_TOLERANCE_SECONDS): Match[] {
  const free = riders.filter((r) => r.freeSlots > 0);
  const canPair = free.some((r) => r.freeSlots >= 2);
  const bundles = canPair ? pairOrders(orders, toleranceSeconds) : orders.map((o) => [o]);

  const matched = assign(bundles, free);
  // Pairs nobody could take whole are split and tried again with the remaining riders.
  const placed = new Set(matched.flatMap((m) => m.bundle));
  const busy = new Set(matched.map((m) => m.rider));
  const split = bundles.filter((b) => b.length > 1 && !placed.has(b[0]!)).flat();
  matched.push(...assign(split.map((o) => [o]), free.filter((r) => !busy.has(r))));

  return matched.flatMap(({ bundle, rider }) => {
    let route = planRoute(rider.at, rider.orders);
    for (const order of bundle) route = insertOrder(rider.at, route, asRouteOrder(order));
    return bundle.map((order) => ({
      orderId: order.id,
      riderId: rider.id,
      distanceMeters: Math.round(distanceMeters(rider.at, order.pickup)),
      pickupSeconds: Math.round(route.pickedUpIn.get(order.id)!),
      batched: bundle.length > 1 || rider.orders.length > 0,
    }));
  });
}
