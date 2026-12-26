import type { Status } from './stateMachine.js';

export interface OrderItem {
  item_id: string | null;
  name: string;
  quantity: number;
  price: number;
}

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: Status;
  payment_status: 'PENDING' | 'PAID' | 'REFUND_DUE';
  items: OrderItem[];
  total_paise: number;
  drop_lat: number;
  drop_lng: number;
  idempotency_key: string;
  request_hash: string;
  promised_at: Date;
  expected_pickup_secs: number | null;
  created_at: Date;
  paid_at: Date | null;
  accepted_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
  cancel_reason: string | null;
}

/** The public JSON shape of an order. */
export function toOrderJson(o: OrderRow) {
  return {
    id: o.id,
    status: o.status,
    total: o.total_paise / 100,
    currency: 'INR',
    payment_status: o.payment_status,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    items: o.items,
    drop: { lat: o.drop_lat, lng: o.drop_lng },
    promised_at: o.promised_at.toISOString(),
    created_at: o.created_at.toISOString(),
    paid_at: o.paid_at?.toISOString() ?? null,
    accepted_at: o.accepted_at?.toISOString() ?? null,
    ready_at: o.ready_at?.toISOString() ?? null,
    assigned_at: o.assigned_at?.toISOString() ?? null,
    picked_up_at: o.picked_up_at?.toISOString() ?? null,
    delivered_at: o.delivered_at?.toISOString() ?? null,
    cancelled_at: o.cancelled_at?.toISOString() ?? null,
    cancel_reason: o.cancel_reason,
  };
}
