import { createHash } from 'node:crypto';
import type { Actor } from '../auth/guard.js';
import type { Ctx } from '../context.js';
import { withTx, type Tx } from '../db.js';
import { channels } from '../redis.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../shared/errors.js';
import { offsetPoint, type Point } from '../shared/geo.js';
import { newId } from '../shared/ids.js';
import type { MenuItem } from '../shared/menu.js';
import { secondsWithoutRider } from '../tracking/eta.js';
import { allowedNext, isLegal, mayMove, type Status } from './stateMachine.js';
import type { OrderItem, OrderRow } from './types.js';

export interface NewOrder {
  restaurant_id: string;
  items: { item_id?: string | undefined; name?: string | undefined; quantity: number; price?: number | undefined }[];
  drop?: Point | undefined;
}

/** Slack added to the first ETA before we call an order late. */
const PROMISE_BUFFER_SECONDS = 300;
const OPEN_ITEM_PRICE = 100;

/**
 * Menu prices always win over what the client sent. Only restaurants flagged open_menu
 * (test and demo data) accept items that are not on the menu.
 */
function priceItems(requested: NewOrder['items'], menu: MenuItem[], openMenu: boolean): OrderItem[] {
  return requested.map((item) => {
    const wanted = (item.item_id ?? item.name ?? '').toLowerCase();
    const known = menu.find((m) => m.id === wanted || m.name.toLowerCase() === wanted);
    if (known) return { item_id: known.id, name: known.name, quantity: item.quantity, price: known.price };
    if (!openMenu) throw badRequest('UNKNOWN_ITEM', `Not on this menu: ${item.item_id ?? item.name ?? '(unnamed)'}`);
    return {
      item_id: item.item_id ?? null,
      name: item.name ?? item.item_id ?? 'Item',
      quantity: item.quantity,
      price: item.price ?? OPEN_ITEM_PRICE,
    };
  });
}

export async function createOrder(
  ctx: Ctx, customerId: string, key: string, input: NewOrder,
): Promise<{ order: OrderRow; replayed: boolean }> {
  const { rows } = await ctx.db.query<{ lat: number; lng: number; prep_minutes: number; menu: MenuItem[]; open_menu: boolean }>(
    'SELECT lat, lng, prep_minutes, menu, open_menu FROM restaurants WHERE id = $1', [input.restaurant_id],
  );
  const restaurant = rows[0];
  if (!restaurant) throw notFound('Restaurant');
  if (!input.drop && !restaurant.open_menu) throw badRequest('DROP_REQUIRED', 'Send drop: {lat, lng}');
  const drop = input.drop ?? offsetPoint(restaurant, 1000, 1000);

  const items = priceItems(input.items, restaurant.menu, restaurant.open_menu);
  const totalPaise = items.reduce((sum, i) => sum + Math.round(i.price * 100) * i.quantity, 0);
  if (totalPaise <= 0) throw badRequest('EMPTY_TOTAL', 'The order total must be more than zero');
  if (totalPaise > 100_000_00) throw badRequest('TOTAL_TOO_LARGE', 'The order total is above the limit');

  const promisedIn = secondsWithoutRider('PLACED', restaurant.prep_minutes, null, restaurant, drop) + PROMISE_BUFFER_SECONDS;
  const requestHash = createHash('sha256').update(JSON.stringify(input)).digest('hex');

  return withTx(ctx.db, async (tx) => {
    // The unique constraint decides the race: of many identical requests, one inserts.
    const inserted = await tx.query<OrderRow>(
      `INSERT INTO orders (id, customer_id, restaurant_id, items, total_paise, drop_lat, drop_lng,
                           idempotency_key, request_hash, promised_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now() + make_interval(secs => $10))
       ON CONFLICT ON CONSTRAINT one_order_per_idempotency_key DO NOTHING
       RETURNING *`,
      [newId('ord'), customerId, input.restaurant_id, JSON.stringify(items), totalPaise, drop.lat, drop.lng,
        key, requestHash, promisedIn],
    );
    if (inserted.rows[0]) {
      await recordEvent(tx, inserted.rows[0].id, 'PLACED', customerId);
      return { order: inserted.rows[0], replayed: false };
    }
    const existing = await tx.query<OrderRow>(
      'SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2', [customerId, key],
    );
    const order = existing.rows[0]!;
    if (order.request_hash !== requestHash) {
      throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This key was already used for a different order');
    }
    return { order, replayed: true };
  });
}

export async function recordEvent(tx: Tx, orderId: string, type: string, actor: string, data: object = {}) {
  await tx.query('INSERT INTO order_events (order_id, type, actor, data) VALUES ($1, $2, $3, $4)', [
    orderId, type, actor, JSON.stringify(data),
  ]);
}

export async function lockOrder(tx: Tx, orderId: string): Promise<OrderRow> {
  const { rows } = await tx.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
  if (!rows[0]) throw notFound('Order');
  return rows[0];
}

/** Tell this order's watchers, and those of any order sharing the rider, to refresh. */
export function announce(ctx: Ctx, tx: Tx, order: Pick<OrderRow, 'id' | 'rider_id'>): void {
  tx.afterCommit(async () => {
    await ctx.bus.publish(channels.order(order.id));
    if (order.rider_id) await ctx.bus.publish(channels.rider(order.rider_id), { changed: order.id });
  });
}

export function isParticipant(order: OrderRow, actor: Actor): boolean {
  return actor.role === 'admin' || [order.customer_id, order.restaurant_id, order.rider_id].includes(actor.id);
}

export async function getOrderFor(ctx: Ctx, orderId: string, actor: Actor): Promise<OrderRow> {
  const { rows } = await ctx.db.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [orderId]);
  if (!rows[0]) throw notFound('Order');
  if (!isParticipant(rows[0], actor)) throw forbidden('This order belongs to someone else');
  return rows[0];
}

const TIMESTAMP_COLUMN = {
  ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at',
  DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at',
} as const;

/**
 * The only way an order changes status. The row lock makes concurrent calls take turns,
 * so each one sees the result of the one before.
 * Lock order everywhere: order, then offer, then rider. That is what prevents deadlocks.
 */
export async function changeStatus(
  ctx: Ctx, orderId: string, to: Status, actor: Actor, reason?: string,
): Promise<OrderRow> {
  return withTx(ctx.db, async (tx) => {
    const order = await lockOrder(tx, orderId);
    if (!isParticipant(order, actor)) throw forbidden('This order belongs to someone else');
    if (!isLegal(order.status, to)) {
      throw conflict('ILLEGAL_TRANSITION', `Cannot go from ${order.status} to ${to}`, {
        current: order.status, requested: to, allowed: allowedNext(order.status),
      });
    }
    if (!mayMove(order.status, to, actor.role)) throw forbidden(`A ${actor.role} cannot set ${to} from ${order.status}`);
    if (to === 'ACCEPTED' && order.payment_status !== 'PAID') {
      throw conflict('PAYMENT_REQUIRED', 'The order can be accepted only after payment succeeds');
    }
    if (to === 'PICKED_UP' && !order.rider_id) throw conflict('NO_RIDER_ASSIGNED', 'No rider has accepted this order yet');

    const refund = to === 'CANCELLED' && order.payment_status === 'PAID';
    const { rows } = await tx.query<OrderRow>(
      `UPDATE orders SET status = $2, ${TIMESTAMP_COLUMN[to as keyof typeof TIMESTAMP_COLUMN]} = clock_timestamp(),
              cancel_reason = $3, payment_status = CASE WHEN $4 THEN 'REFUND_DUE' ELSE payment_status END
       WHERE id = $1 RETURNING *`,
      [orderId, to, to === 'CANCELLED' ? (reason ?? null) : null, refund],
    );
    const updated = rows[0]!;

    if (to === 'READY') {
      // Queued in this same transaction: READY and its dispatch job exist together or not at all.
      await tx.query('INSERT INTO dispatch_jobs (order_id) VALUES ($1) ON CONFLICT DO NOTHING', [orderId]);
      tx.afterCommit(() => ctx.bus.publish(channels.dispatch));
    }
    if (to === 'PICKED_UP') await tx.query('DELETE FROM dispatch_jobs WHERE order_id = $1', [orderId]);
    if (to === 'DELIVERED') await freeRiderSlot(ctx, tx, order.rider_id!);
    if (to === 'CANCELLED') await releaseOnCancel(ctx, tx, orderId);

    await recordEvent(tx, orderId, to, actor.id, reason ? { reason } : {});
    announce(ctx, tx, updated);
    return updated;
  });
}

async function freeRiderSlot(ctx: Ctx, tx: Tx, riderId: string): Promise<void> {
  await tx.query('UPDATE riders SET load = load - 1 WHERE id = $1', [riderId]);
  tx.afterCommit(() => ctx.bus.publish(channels.dispatch)); // a slot opened, so try waiting orders now
}

/** A cancelled order may hold a pending offer or an accepted rider. Either way one slot frees up. */
async function releaseOnCancel(ctx: Ctx, tx: Tx, orderId: string): Promise<void> {
  const { rows } = await tx.query<{ rider_id: string }>(
    `UPDATE offers SET status = 'CANCELLED', responded_at = clock_timestamp()
     WHERE order_id = $1 AND status IN ('PENDING', 'ACCEPTED') RETURNING rider_id`, [orderId],
  );
  if (rows[0]) await freeRiderSlot(ctx, tx, rows[0].rider_id);
  // The worker drops the job itself when it sees the order is no longer READY.
}
