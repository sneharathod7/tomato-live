import { HANDLING_SECONDS, travelSeconds, type Point } from './geo.js';

/**
 * A rider's route is an ordered list of stops. Dispatch uses it to price an extra
 * order, and tracking uses the same model for the ETA, so the two always agree.
 */
export interface RouteOrder {
  id: string;
  pickup: Point;
  drop: Point;
  pickedUp: boolean;
}
interface Stop {
  orderId: string;
  kind: 'pickup' | 'drop';
  at: Point;
}
export interface Route {
  stops: Stop[];
  /** Seconds from now until each order is delivered. */
  deliveredIn: Map<string, number>;
  /** Seconds from now until each order is collected (missing once picked up). */
  pickedUpIn: Map<string, number>;
  totalSeconds: number;
}

/** What an extra minute of rider time costs, relative to a minute of customer waiting. */
const RIDER_TIME_WEIGHT = 0.5;

function walk(start: Point, stops: Stop[]): Route {
  const deliveredIn = new Map<string, number>();
  const pickedUpIn = new Map<string, number>();
  let clock = 0;
  let here = start;
  for (const stop of stops) {
    clock += travelSeconds(here, stop.at) + HANDLING_SECONDS;
    here = stop.at;
    (stop.kind === 'drop' ? deliveredIn : pickedUpIn).set(stop.orderId, clock);
  }
  return { stops, deliveredIn, pickedUpIn, totalSeconds: clock };
}

/** Customer waiting plus weighted rider time. Lower is better. */
export function routeCost(route: Route): number {
  let waiting = 0;
  for (const seconds of route.deliveredIn.values()) waiting += seconds;
  return waiting + RIDER_TIME_WEIGHT * route.totalSeconds;
}

/** Try the new order at every position in the route and keep the cheapest. */
export function insertOrder(start: Point, route: Route, order: RouteOrder): Route {
  const drop: Stop = { orderId: order.id, kind: 'drop', at: order.drop };
  const pickup: Stop = { orderId: order.id, kind: 'pickup', at: order.pickup };
  let best: Route | undefined;
  for (let i = 0; i <= route.stops.length; i++) {
    for (let j = i; j <= route.stops.length; j++) {
      const stops = [...route.stops];
      stops.splice(j, 0, drop);
      if (!order.pickedUp) stops.splice(i, 0, pickup);
      const candidate = walk(start, stops);
      if (!best || routeCost(candidate) < routeCost(best)) best = candidate;
    }
  }
  return best!;
}

export const planRoute = (start: Point, orders: RouteOrder[]): Route =>
  orders.reduce((route, order) => insertOrder(start, route, order), walk(start, []));
