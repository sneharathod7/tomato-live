import type { Status } from '../orders/stateMachine.js';
import { HANDLING_SECONDS, travelSeconds, type Point } from '../shared/geo.js';
import { planRoute, type RouteOrder } from '../shared/route.js';

const ACCEPT_SECONDS = 120;
/** Typical time to find a rider and for them to reach the restaurant. */
const RIDER_ARRIVAL_SECONDS = 360;
/** When preparation overruns, assume the food is still a couple of minutes away. */
const OVERRUN_SECONDS = 120;

/** ETA before anyone is assigned: remaining preparation, a typical pickup, then the ride. */
export function secondsWithoutRider(
  status: Status, prepMinutes: number, acceptedAt: Date | null, restaurant: Point, drop: Point, now = Date.now(),
): number {
  const ride = travelSeconds(restaurant, drop) + 2 * HANDLING_SECONDS;
  const prep = prepMinutes * 60;
  if (status === 'PLACED') return ACCEPT_SECONDS + prep + RIDER_ARRIVAL_SECONDS + ride;
  if (status === 'ACCEPTED') {
    const elapsed = acceptedAt ? (now - acceptedAt.getTime()) / 1000 : 0;
    return Math.max(prep - elapsed, OVERRUN_SECONDS) + RIDER_ARRIVAL_SECONDS + ride;
  }
  return RIDER_ARRIVAL_SECONDS + ride;
}

/** ETA with a rider: walk their real route, including any other order they carry. */
export function secondsWithRider(rider: Point, orders: RouteOrder[], orderId: string): number {
  return planRoute(rider, orders).deliveredIn.get(orderId) ?? 0;
}
