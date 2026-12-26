import type { FastifyInstance } from 'fastify';
import { requireRole } from '../auth/guard.js';
import type { Ctx } from '../context.js';
import type { OrderRow } from '../orders/types.js';
import { bearer } from '../shared/schemas.js';
import { analyseDelay } from '../support/delay.js';

/** Each query looks for rows that break a promise. A healthy system returns zero for all. */
const INVARIANTS = {
  orders_with_two_riders:
    `SELECT order_id FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1`,
  riders_over_capacity:
    `SELECT r.id FROM riders r JOIN orders o ON o.rider_id = r.id AND o.status IN ('READY', 'PICKED_UP')
     GROUP BY r.id, r.capacity HAVING count(*) > r.capacity`,
  rider_load_out_of_step:
    `SELECT r.id FROM riders r WHERE r.load <>
       (SELECT count(*) FROM orders o WHERE o.rider_id = r.id AND o.status IN ('READY', 'PICKED_UP'))
     + (SELECT count(*) FROM offers f WHERE f.rider_id = r.id AND f.status = 'PENDING')`,
  accepted_without_payment:
    `SELECT id FROM orders WHERE accepted_at IS NOT NULL AND paid_at IS NULL`,
  ready_orders_without_a_job:
    `SELECT o.id FROM orders o LEFT JOIN dispatch_jobs j ON j.order_id = o.id WHERE o.status = 'READY' AND j.order_id IS NULL`,
};

export async function opsRoutes(app: FastifyInstance, ctx: Ctx): Promise<void> {
  const admin = { onRequest: requireRole('admin') };

  app.get('/api/ops/invariants', {
    ...admin,
    schema: {
      tags: ['Ops'], security: bearer, summary: 'Live self-audit of the core promises',
      description: 'Checks every order and rider for double assignment, capacity breaches and lost jobs. All counts should be 0.',
    },
  }, async () => {
    // One snapshot for all the checks, so orders moving meanwhile cannot cause false alarms.
    const names = Object.keys(INVARIANTS) as (keyof typeof INVARIANTS)[];
    const { rows } = await ctx.db.query<Record<string, number>>(
      `SELECT ${names.map((n) => `(SELECT count(*) FROM (${INVARIANTS[n]}) q) AS ${n}`).join(', ')}`,
    );
    const violations = rows[0]!;
    return { healthy: Object.values(violations).every((n) => n === 0), violations };
  });

  app.get('/api/ops/overview', {
    ...admin,
    schema: { tags: ['Ops'], security: bearer, summary: 'Orders by status, dispatch speed and riders online (last 24 hours)' },
  }, async () => {
    const [orders, speed, waiting, online] = await Promise.all([
      ctx.db.query(`SELECT status, count(*) FROM orders WHERE created_at > now() - interval '1 day' GROUP BY status`),
      ctx.db.query(
        `SELECT count(*) AS offers, count(*) FILTER (WHERE batched) AS batched, coalesce(max(surge), 1) AS peak_surge,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY secs) AS p50, percentile_cont(0.95) WITHIN GROUP (ORDER BY secs) AS p95
         FROM (SELECT f.batched, f.surge, extract(epoch FROM f.created_at - o.ready_at)::float8 AS secs
               FROM offers f JOIN orders o ON o.id = f.order_id
               WHERE f.created_at > now() - interval '1 day'
                 AND NOT EXISTS (SELECT 1 FROM offers e WHERE e.order_id = f.order_id AND e.created_at < f.created_at)) first_offers`),
      ctx.db.query(`SELECT state, count(*) FROM dispatch_jobs GROUP BY state`),
      ctx.locations.onlineCount(),
    ]);
    const counts = (rows: { count: number }[], key: string) =>
      Object.fromEntries(rows.map((r) => [(r as unknown as Record<string, string>)[key], r.count]));
    const s = speed.rows[0];
    return {
      orders_by_status: counts(orders.rows, 'status'),
      dispatch: {
        orders_offered: s.offers, batched: s.batched, peak_surge: s.peak_surge,
        ready_to_first_offer_seconds: { p50: s.p50, p95: s.p95 },
      },
      queue: counts(waiting.rows, 'state'),
      riders_online: online,
    };
  });

  app.get('/api/ops/delays', {
    ...admin,
    schema: { tags: ['Ops'], security: bearer, summary: 'Late orders grouped by cause (last 24 hours, up to 1000 orders)' },
  }, async () => {
    const { rows } = await ctx.db.query<OrderRow & { lat: number; lng: number; prep_minutes: number }>(
      `SELECT o.*, r.lat, r.lng, r.prep_minutes FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.created_at > now() - interval '1 day' AND o.status <> 'CANCELLED'
         AND coalesce(o.delivered_at, now()) > o.promised_at
       ORDER BY o.created_at DESC LIMIT 1000`,
    );
    const late = rows.map((order) => ({
      order_id: order.id, status: order.status,
      ...analyseDelay({ order, prepMinutes: order.prep_minutes, restaurant: order, etaSeconds: 0 }),
    }));
    const by_reason: Record<string, number> = {};
    for (const l of late) by_reason[l.primary_reason ?? 'UNKNOWN'] = (by_reason[l.primary_reason ?? 'UNKNOWN'] ?? 0) + 1;
    return { late_orders: late.length, by_reason, orders: late.slice(0, 100) };
  });
}
