import type { Actor } from '../auth/guard.js';
import type { Ctx } from '../context.js';
import { isParticipant } from '../orders/service.js';
import type { OrderRow } from '../orders/types.js';
import { loadTrackingView } from '../tracking/view.js';
import { analyseDelay, DELAY_REASONS } from './delay.js';

/**
 * The only way the assistant can learn anything about an order. Access is checked here,
 * in code, against the signed-in user. A prompt cannot talk its way past it.
 */
async function readOrder(ctx: Ctx, actor: Actor, orderId: string) {
  const { rows } = await ctx.db.query<OrderRow & { lat: number; lng: number; prep_minutes: number; restaurant: string; offers_missed: number }>(
    `SELECT o.*, r.lat, r.lng, r.prep_minutes, u.name AS restaurant,
            (SELECT count(*)::int FROM offers f WHERE f.order_id = o.id AND f.status IN ('EXPIRED', 'DECLINED')) AS offers_missed
     FROM orders o JOIN restaurants r ON r.id = o.restaurant_id JOIN users u ON u.id = r.id WHERE o.id = $1`, [orderId],
  );
  // "Not yours" and "does not exist" look the same, so ids cannot be probed.
  return rows[0] && isParticipant(rows[0], actor) ? rows[0] : null;
}

export async function getOrderStatus(ctx: Ctx, actor: Actor, orderId: string) {
  const order = await readOrder(ctx, actor, orderId);
  if (!order) return { found: false as const };
  const view = await loadTrackingView(ctx, orderId);
  return {
    found: true as const,
    order_id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    restaurant: order.restaurant,
    rider_assigned: order.rider_id !== null,
    rider_online: view.rider?.online ?? null,
    eta_minutes: view.eta_minutes,
    late: view.late,
    delivered_at: order.delivered_at?.toISOString() ?? null,
    cancel_reason: order.cancel_reason,
  };
}

export async function explainDelay(ctx: Ctx, actor: Actor, orderId: string) {
  const order = await readOrder(ctx, actor, orderId);
  if (!order) return { found: false as const };
  const view = await loadTrackingView(ctx, orderId);
  const analysis = analyseDelay({ order, prepMinutes: order.prep_minutes, restaurant: order, etaSeconds: view.eta_seconds });
  return {
    found: true as const,
    order_id: order.id,
    status: order.status,
    eta_minutes: view.eta_minutes,
    is_late: analysis.is_late,
    late_by_minutes: analysis.late_by_minutes,
    primary_reason: analysis.primary_reason,
    explanation: analysis.primary_reason ? DELAY_REASONS[analysis.primary_reason] : null,
    causes: analysis.causes.map((c) => ({ reason: c.reason, over_by_minutes: Math.ceil(c.over_by_seconds / 60) })),
    riders_who_missed_the_offer: order.offers_missed,
  };
}

export type OrderStatusFacts = Awaited<ReturnType<typeof getOrderStatus>>;
export type DelayFacts = Awaited<ReturnType<typeof explainDelay>>;

export const TOOLS = { get_order_status: getOrderStatus, explain_delay: explainDelay };
export type ToolName = keyof typeof TOOLS;

const orderIdParam = {
  type: 'object', additionalProperties: false, required: ['order_id'],
  properties: { order_id: { type: 'string', description: 'The order id, such as ord_...' } },
};
/** The same tools, described in the OpenAI function-calling format. */
export const TOOL_DEFINITIONS = [
  { type: 'function', function: { name: 'get_order_status', description: 'Current status, rider and ETA of an order', parameters: orderIdParam } },
  { type: 'function', function: { name: 'explain_delay', description: 'Whether an order is late, by how much, and why', parameters: orderIdParam } },
];
