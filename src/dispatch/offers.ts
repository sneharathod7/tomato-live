import type { Ctx } from '../context.js';
import { withTx, type Tx } from '../db.js';
import { announce, lockOrder, recordEvent } from '../orders/service.js';
import type { OrderRow } from '../orders/types.js';
import { channels } from '../redis.js';
import { conflict, notFound } from '../shared/errors.js';

const BASE_PAYOUT = 25;
const PAYOUT_PER_KM = 8;

interface OfferRow {
  id: string;
  order_id: string;
  rider_id: string;
  status: 'PENDING' | 'ACCEPTED' | 'DECLINED' | 'EXPIRED' | 'CANCELLED' | 'RELEASED';
  pickup_secs: number;
  timed_out: boolean;
}

export async function pendingOffers(ctx: Ctx, riderId: string) {
  const { rows } = await ctx.db.query(
    `SELECT f.id, f.order_id, f.distance_m, f.pickup_secs, f.surge, f.batched, f.expires_at,
            r.lat, r.lng, o.drop_lat, o.drop_lng
     FROM offers f JOIN orders o ON o.id = f.order_id JOIN restaurants r ON r.id = o.restaurant_id
     WHERE f.rider_id = $1 AND f.status = 'PENDING' AND f.expires_at > clock_timestamp()
     ORDER BY f.created_at`, [riderId],
  );
  return rows.map((o) => ({
    offer_id: o.id as string,
    order_id: o.order_id as string,
    expires_at: (o.expires_at as Date).toISOString(),
    distance_meters: o.distance_m as number,
    pickup_eta_seconds: o.pickup_secs as number,
    pickup: { lat: o.lat as number, lng: o.lng as number },
    drop: { lat: o.drop_lat as number, lng: o.drop_lng as number },
    batched: o.batched as boolean,
    surge: o.surge as number,
    payout: Math.round((BASE_PAYOUT + (PAYOUT_PER_KM * o.distance_m) / 1000) * o.surge),
  }));
}

/** Locks the order, then the offer: the same order used everywhere else. */
async function lockOffer(tx: Tx, riderId: string, offerId: string): Promise<{ order: OrderRow; offer: OfferRow }> {
  const found = await tx.query<{ order_id: string }>(
    'SELECT order_id FROM offers WHERE id = $1 AND rider_id = $2', [offerId, riderId],
  );
  if (!found.rows[0]) throw notFound('Offer');
  const order = await lockOrder(tx, found.rows[0].order_id);
  const { rows } = await tx.query<OfferRow>(
    'SELECT *, expires_at <= clock_timestamp() AS timed_out FROM offers WHERE id = $1 FOR UPDATE', [offerId],
  );
  return { order, offer: rows[0]! };
}

function assertAnswerable(offer: OfferRow): void {
  if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && offer.timed_out)) {
    throw conflict('OFFER_EXPIRED', 'This offer timed out and has moved to another rider');
  }
  if (offer.status !== 'PENDING') throw conflict('OFFER_CLOSED', `This offer is already ${offer.status}`);
}

/**
 * Accepting cannot double-assign, for three independent reasons:
 *  1. The order row is locked, so an accept, a timeout and a cancellation take turns.
 *  2. Only a PENDING, unexpired offer can be accepted, judged by the database clock.
 *  3. The one_live_offer_per_order index makes a second accepted rider impossible to store.
 * Capacity needs no check here: the slot was reserved when the offer was made.
 */
export async function acceptOffer(ctx: Ctx, riderId: string, offerId: string) {
  return withTx(ctx.db, async (tx) => {
    const { order, offer } = await lockOffer(tx, riderId, offerId);
    const answer = { offer_id: offer.id, order_id: order.id, rider_id: riderId, status: 'ACCEPTED' };
    if (offer.status === 'ACCEPTED') return { ...answer, order_status: order.status }; // a retry after a lost response
    assertAnswerable(offer);
    if (order.status !== 'READY' || order.rider_id) throw conflict('ORDER_NOT_AVAILABLE', 'This order is no longer available');

    await tx.query(`UPDATE offers SET status = 'ACCEPTED', responded_at = clock_timestamp() WHERE id = $1`, [offerId]);
    await tx.query(
      'UPDATE orders SET rider_id = $2, assigned_at = clock_timestamp(), expected_pickup_secs = $3 WHERE id = $1',
      [order.id, riderId, offer.pickup_secs],
    );
    // The job stays as a watchdog in case this rider disappears before pickup.
    await tx.query(
      `UPDATE dispatch_jobs SET state = 'ASSIGNED', run_at = now() + make_interval(secs => $2) WHERE order_id = $1`,
      [order.id, ctx.config.RIDER_LOST_SECONDS],
    );
    await recordEvent(tx, order.id, 'RIDER_ASSIGNED', riderId, { offer_id: offerId });
    announce(ctx, tx, { id: order.id, rider_id: riderId });
    return { ...answer, order_status: order.status };
  });
}

export async function declineOffer(ctx: Ctx, riderId: string, offerId: string) {
  return withTx(ctx.db, async (tx) => {
    const { order, offer } = await lockOffer(tx, riderId, offerId);
    if (offer.status === 'DECLINED') return { offer_id: offerId, order_id: order.id, status: 'DECLINED' };
    assertAnswerable(offer);
    await tx.query(`UPDATE offers SET status = 'DECLINED', responded_at = clock_timestamp() WHERE id = $1`, [offerId]);
    await tx.query('UPDATE riders SET load = load - 1 WHERE id = $1', [riderId]);
    await tx.query(`UPDATE dispatch_jobs SET state = 'WAITING', run_at = now() WHERE order_id = $1`, [order.id]);
    await recordEvent(tx, order.id, 'OFFER_DECLINED', riderId, { offer_id: offerId });
    tx.afterCommit(() => ctx.bus.publish(channels.dispatch));
    return { offer_id: offerId, order_id: order.id, status: 'DECLINED' };
  });
}
