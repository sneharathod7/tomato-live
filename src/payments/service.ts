import type { Ctx } from '../context.js';
import { withTx } from '../db.js';
import { announce, lockOrder, recordEvent } from '../orders/service.js';
import { AppError, conflict } from '../shared/errors.js';

export interface PaymentEvent {
  id: string;
  type: string;
  data: { order_id: string; amount: number };
}

/**
 * Applies a verified webhook exactly once. Locking the order first makes two copies of
 * the same event take turns; the second finds the event id already stored.
 */
export async function applyPayment(ctx: Ctx, event: PaymentEvent): Promise<{ outcome: string; duplicate: boolean }> {
  if (event.type !== 'payment.succeeded') return { outcome: 'IGNORED', duplicate: false };
  const amountPaise = Math.round(event.data.amount * 100);

  return withTx(ctx.db, async (tx) => {
    const order = await lockOrder(tx, event.data.order_id);
    const seen = await tx.query<{ order_id: string; amount_paise: number; outcome: string }>(
      'SELECT order_id, amount_paise, outcome FROM payment_events WHERE id = $1', [event.id],
    );
    const previous = seen.rows[0];
    if (previous) {
      if (previous.order_id !== order.id || previous.amount_paise !== amountPaise) {
        throw conflict('EVENT_ID_REUSED', 'This event id was already used with different contents');
      }
      return { outcome: previous.outcome, duplicate: true };
    }
    if (amountPaise !== order.total_paise) {
      throw new AppError(422, 'AMOUNT_MISMATCH', 'The amount does not match the order total', {
        expected: order.total_paise / 100, received: event.data.amount,
      });
    }

    // Money that arrives for a cancelled or already-paid order must go back.
    const outcome = order.status === 'CANCELLED' || order.payment_status !== 'PENDING' ? 'REFUND_DUE' : 'PAID';
    await tx.query(
      'INSERT INTO payment_events (id, order_id, type, amount_paise, outcome) VALUES ($1, $2, $3, $4, $5)',
      [event.id, order.id, event.type, amountPaise, outcome],
    );
    if (outcome === 'PAID') {
      await tx.query(`UPDATE orders SET payment_status = 'PAID', paid_at = clock_timestamp() WHERE id = $1`, [order.id]);
    } else if (order.status === 'CANCELLED') {
      await tx.query(`UPDATE orders SET payment_status = 'REFUND_DUE' WHERE id = $1`, [order.id]);
    }
    await recordEvent(tx, order.id, `PAYMENT_${outcome}`, 'payment-provider', { event_id: event.id });
    announce(ctx, tx, order);
    return { outcome, duplicate: false };
  });
}
