import type { OrderRow } from '../orders/types.js';
import { HANDLING_SECONDS, travelSeconds } from '../shared/geo.js';

/**
 * Why an order is late, worked out from timestamps. This is deliberately plain arithmetic
 * and not a language model: ops needs the same answer every time, with the evidence.
 */
export const DELAY_REASONS = {
  PAYMENT_DELAY: 'the payment took longer than usual',
  RESTAURANT_ACCEPT_DELAY: 'the restaurant was slow to accept the order',
  KITCHEN_DELAY: 'the kitchen needed more time to prepare the food',
  RIDER_SHORTAGE: 'it took longer than usual to find a free rider',
  RIDER_PICKUP_DELAY: 'the rider took longer than expected to reach the restaurant',
  TRANSIT_DELAY: 'the ride to you is taking longer than expected',
} as const;
export type DelayReason = keyof typeof DELAY_REASONS;

export interface DelayStage {
  reason: DelayReason;
  actual_seconds: number;
  expected_seconds: number;
  over_by_seconds: number;
}
export interface DelayInput {
  order: OrderRow;
  prepMinutes: number;
  restaurant: { lat: number; lng: number };
  etaSeconds: number | null;
  now?: Date;
}

export function analyseDelay({ order: o, prepMinutes, restaurant, etaSeconds, now = new Date() }: DelayInput) {
  const ride = travelSeconds(restaurant, { lat: o.drop_lat, lng: o.drop_lng }) + HANDLING_SECONDS;
  const stages: DelayStage[] = [];
  // A stage that has not finished is measured up to now.
  const stage = (reason: DelayReason, from: Date | null, to: Date | null, expected: number) => {
    if (!from) return;
    const actual = ((to ?? o.cancelled_at ?? now).getTime() - from.getTime()) / 1000;
    stages.push({
      reason, actual_seconds: Math.round(actual), expected_seconds: Math.round(expected),
      over_by_seconds: Math.max(0, Math.round(actual - expected)),
    });
  };
  stage('PAYMENT_DELAY', o.created_at, o.paid_at, 60);
  stage('RESTAURANT_ACCEPT_DELAY', o.paid_at, o.accepted_at, 60);
  stage('KITCHEN_DELAY', o.accepted_at, o.ready_at, prepMinutes * 60);
  stage('RIDER_SHORTAGE', o.ready_at, o.assigned_at, 60);
  stage('RIDER_PICKUP_DELAY', o.assigned_at, o.picked_up_at, (o.expected_pickup_secs ?? 300) + HANDLING_SECONDS);
  stage('TRANSIT_DELAY', o.picked_up_at, o.delivered_at, ride);

  const finish = o.delivered_at ?? (etaSeconds === null ? null : new Date(now.getTime() + etaSeconds * 1000));
  const lateBy = finish ? (finish.getTime() - o.promised_at.getTime()) / 1000 : 0;
  const causes = stages.filter((s) => s.over_by_seconds > 0).sort((a, b) => b.over_by_seconds - a.over_by_seconds);
  return {
    is_late: lateBy > 0,
    late_by_minutes: Math.max(0, Math.ceil(lateBy / 60)),
    primary_reason: lateBy > 0 ? (causes[0]?.reason ?? null) : null,
    causes,
  };
}
export type DelayAnalysis = ReturnType<typeof analyseDelay>;
