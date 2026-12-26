import type { Ctx } from '../context.js';
import { isFinal, type Status } from '../orders/stateMachine.js';
import type { RiderPosition } from '../riders/locationStore.js';
import { notFound } from '../shared/errors.js';
import type { Point } from '../shared/geo.js';
import type { RouteOrder } from '../shared/route.js';
import { secondsWithoutRider, secondsWithRider } from './eta.js';

/** Everything needed to recompute the ETA on each ping without touching the database. */
export interface TrackingState {
  orderId: string;
  status: Status;
  riderId: string | null;
  acceptedAt: Date | null;
  promisedAt: Date;
  prepMinutes: number;
  restaurant: Point;
  drop: Point;
  riderOrders: RouteOrder[];
}

export async function loadTrackingState(ctx: Ctx, orderId: string): Promise<TrackingState> {
  // Reads the order together with everything else its rider is carrying.
  const { rows } = await ctx.db.query(
    `SELECT o.id, o.status, o.rider_id, o.accepted_at, o.promised_at, o.drop_lat, o.drop_lng, r.lat, r.lng, r.prep_minutes
     FROM orders me
     JOIN orders o ON o.id = me.id OR (o.rider_id = me.rider_id AND o.status IN ('READY', 'PICKED_UP'))
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE me.id = $1 ORDER BY o.assigned_at`, [orderId],
  );
  const me = rows.find((r) => r.id === orderId);
  if (!me) throw notFound('Order');
  return {
    orderId,
    status: me.status,
    riderId: me.rider_id,
    acceptedAt: me.accepted_at,
    promisedAt: me.promised_at,
    prepMinutes: me.prep_minutes,
    restaurant: { lat: me.lat, lng: me.lng },
    drop: { lat: me.drop_lat, lng: me.drop_lng },
    riderOrders: rows.filter((r) => r.rider_id && !isFinal(r.status)).map((r) => ({
      id: r.id, pickup: { lat: r.lat, lng: r.lng }, drop: { lat: r.drop_lat, lng: r.drop_lng },
      pickedUp: r.status === 'PICKED_UP',
    })),
  };
}

/** One complete picture of the order. Clients replace what they had; they never merge. */
export function buildView(s: TrackingState, position: (RiderPosition & { online?: boolean }) | null, now = Date.now()) {
  const live = !isFinal(s.status);
  const eta = !live
    ? (s.status === 'DELIVERED' ? 0 : null)
    : Math.round(s.riderId && position
      ? secondsWithRider(position, s.riderOrders, s.orderId)
      : secondsWithoutRider(s.status, s.prepMinutes, s.acceptedAt, s.restaurant, s.drop, now));
  return {
    order_id: s.orderId,
    status: s.status,
    rider: s.riderId && live
      ? {
        id: s.riderId, lat: position?.lat ?? null, lng: position?.lng ?? null,
        online: position ? (position.online ?? true) : false,
        last_seen_at: position ? new Date(position.at).toISOString() : null,
      }
      : null,
    eta_seconds: eta,
    eta_minutes: eta === null ? null : Math.ceil(eta / 60),
    eta_at: eta === null || !live ? null : new Date(now + eta * 1000).toISOString(),
    promised_at: s.promisedAt.toISOString(),
    late: live && eta !== null && now + eta * 1000 > s.promisedAt.getTime(),
    updated_at: new Date(now).toISOString(),
  };
}
export type TrackingView = ReturnType<typeof buildView>;

export async function loadTrackingView(ctx: Ctx, orderId: string): Promise<TrackingView> {
  const state = await loadTrackingState(ctx, orderId);
  // If Redis is unreachable we still answer, with an ETA that ignores the rider's position.
  const position = state.riderId ? await ctx.locations.last(state.riderId).catch(() => null) : null;
  return buildView(state, position);
}
