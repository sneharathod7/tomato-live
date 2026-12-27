import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireRole } from '../auth/guard.js';
import type { Ctx } from '../context.js';
import { badRequest } from '../shared/errors.js';
import { asObject, bearer, errorResponses, findPoint, PointInput } from '../shared/schemas.js';
import { loadTrackingView } from '../tracking/view.js';
import { changeStatus, createOrder, getOrderFor } from './service.js';
import { STATUSES } from './stateMachine.js';
import { toOrderJson, type OrderRow } from './types.js';

const DROP_FIELDS = [
  'drop', 'dropoff', 'drop_location', 'dropoff_location', 'dropLocation', 'dropoffLocation', 'delivery_location',
  'deliveryLocation', 'customer_location', 'destination', 'delivery_address', 'deliveryAddress', 'delivery', 'address', 'location',
];

/** The brief does not define this body, so common field names are accepted as aliases. */
const CreateOrder = z.preprocess(
  (v) => {
    const o = asObject(v);
    if (!o) return v;
    const flat = { lat: o.drop_lat ?? o.dropoff_lat ?? o.delivery_lat, lng: o.drop_lng ?? o.dropoff_lng ?? o.delivery_lng };
    return {
      ...o,
      restaurant_id: o.restaurant_id ?? o.restaurantId,
      drop: DROP_FIELDS.map((field) => findPoint(o[field])).find(Boolean) ?? findPoint(flat) ?? undefined,
    };
  },
  z.object({
    restaurant_id: z.string().min(1).max(100),
    items: z.array(z.preprocess(
      (v) => {
        const o = asObject(v);
        if (!o) return v;
        return {
          ...o,
          item_id: o.item_id ?? o.menu_item_id ?? o.menuItemId ?? o.itemId ?? o.sku ?? o.id ?? undefined,
          name: o.name ?? o.title ?? undefined,
          quantity: o.quantity ?? o.qty ?? 1,
          price: o.price ?? o.unit_price ?? o.unitPrice ?? undefined,
        };
      },
      z.object({
        item_id: z.coerce.string().max(100).optional(),
        name: z.string().trim().min(1).max(200).optional(),
        quantity: z.int().min(1).max(50),
        price: z.number().min(0).max(100_000).optional(),
      }),
    )).min(1).max(50),
    drop: PointInput.optional().describe('Delivery location {lat, lng}'),
  }),
);

const StatusBody = z.object({
  status: z.string().toUpperCase().pipe(z.enum(STATUSES)),
  reason: z.string().max(300).nullish(),
});

export async function orderRoutes(app: FastifyInstance, ctx: Ctx): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.post('/api/orders', {
    onRequest: requireRole('customer'),
    schema: {
      tags: ['Orders'], security: bearer,
      summary: 'Place an order',
      description:
        'Requires an Idempotency-Key header. Repeating a request with the same key returns the original order ' +
        'with 200 and `Idempotent-Replayed: true`. Reusing a key for a different order returns 422.',
      headers: z.looseObject({ 'idempotency-key': z.string().optional() }),
      body: CreateOrder,
    },
  }, async (req, reply) => {
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || !key.trim() || key.length > 200) {
      throw badRequest('IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header (up to 200 characters)');
    }
    const { order, replayed } = await createOrder(ctx, req.actor.id, key, req.body);
    if (replayed) void reply.header('Idempotent-Replayed', 'true');
    return reply.code(replayed ? 200 : 201).send(toOrderJson(order));
  });

  r.get('/api/orders', {
    onRequest: requireRole(),
    schema: { tags: ['Orders'], security: bearer, summary: 'Your 50 most recent orders' },
  }, async (req) => {
    const { rows } = await ctx.db.query<OrderRow>(
      `SELECT * FROM orders WHERE $2 OR customer_id = $1 OR restaurant_id = $1 OR rider_id = $1
       ORDER BY created_at DESC LIMIT 50`, [req.actor.id, req.actor.role === 'admin'],
    );
    return { orders: rows.map(toOrderJson) };
  });

  r.get('/api/orders/:id', {
    onRequest: requireRole(),
    schema: {
      tags: ['Orders'], security: bearer, summary: 'One order, with live rider position and ETA',
      params: z.object({ id: z.string() }),
    },
  }, async (req) => {
    const order = await getOrderFor(ctx, req.params.id, req.actor);
    const { rider, eta_seconds, eta_at } = await loadTrackingView(ctx, order.id);
    return { ...toOrderJson(order), rider, eta_seconds, eta_at };
  });

  r.post('/api/orders/:id/status', {
    onRequest: requireRole(),
    schema: {
      tags: ['Orders'], security: bearer,
      summary: 'Move an order to its next status',
      description:
        'PLACED → ACCEPTED → READY (restaurant), READY → PICKED_UP → DELIVERED (assigned rider). ' +
        'ACCEPTED requires a successful payment. Cancel: customer until READY, restaurant until PICKED_UP. ' +
        'Anything else returns 409 ILLEGAL_TRANSITION with the allowed next statuses.',
      params: z.object({ id: z.string() }),
      body: StatusBody,
      response: { ...errorResponses(400, 401, 403, 404, 409) },
    },
  }, async (req, reply) => {
    const order = await changeStatus(ctx, req.params.id, req.body.status, req.actor, req.body.reason ?? undefined);
    return reply.code(200 as never).send(toOrderJson(order) as never);
  });
}
