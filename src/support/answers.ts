import type { DelayFacts, OrderStatusFacts } from './tools.js';

type Found<T> = Extract<T, { found: true }>;
const minutes = (n: number | null) => (n === null ? 'soon' : n <= 1 ? 'in about a minute' : `in about ${n} minutes`);

/** Written answers built only from facts. Used without a language model, and whenever one fails. */
export function describeStatus(f: Found<OrderStatusFacts>): string {
  switch (f.status) {
    case 'PLACED':
      return f.payment_status === 'PAID'
        ? `Your order is placed and paid. We are waiting for ${f.restaurant} to accept it. It should arrive ${minutes(f.eta_minutes)}.`
        : 'Your order is placed, but the payment has not gone through yet. The restaurant can accept it once it does.';
    case 'ACCEPTED':
      return `${f.restaurant} has accepted your order and is preparing it. It should arrive ${minutes(f.eta_minutes)}.`;
    case 'READY':
      return f.rider_assigned
        ? `Your food is ready and a rider is on the way to collect it. It should arrive ${minutes(f.eta_minutes)}.`
        : `Your food is ready and we are finding the nearest rider. It should arrive ${minutes(f.eta_minutes)}.`;
    case 'PICKED_UP':
      return `Your rider has your food and is on the way. It should arrive ${minutes(f.eta_minutes)}.`
        + (f.rider_online === false ? ' We have not had a location update from the rider recently, so this is an estimate.' : '');
    case 'DELIVERED':
      return 'Your order has been delivered.';
    case 'CANCELLED':
      return 'Your order was cancelled.'
        + (f.cancel_reason ? ` Reason given: ${f.cancel_reason}.` : '')
        + (f.payment_status === 'REFUND_DUE' ? ' A refund is due to you.' : '');
  }
}

export function describeDelay(status: Found<OrderStatusFacts>, d: Found<DelayFacts>): string {
  if (d.status === 'CANCELLED') return describeStatus(status);
  if (!d.is_late) {
    return d.status === 'DELIVERED' ? 'Your order was delivered on time.' : `Your order is not running late. ${describeStatus(status)}`;
  }
  const why = d.explanation ? ` The main reason is that ${d.explanation}.` : '';
  return d.status === 'DELIVERED'
    ? `Your order was delivered about ${d.late_by_minutes} min later than promised.${why}`
    : `Sorry, your order is running about ${d.late_by_minutes} min late.${why} ${describeStatus(status)}`;
}
