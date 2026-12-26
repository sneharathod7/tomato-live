import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { requireRole } from '../auth/guard.js';
import type { Ctx } from '../context.js';
import { getOrderFor } from '../orders/service.js';
import { badRequest, notFound } from '../shared/errors.js';
import { bearer } from '../shared/schemas.js';
import { applyPayment } from './service.js';
import { sign, verifySignature } from './signature.js';

const Event = z.object({
  id: z.string().min(1).max(200),
  type: z.string().min(1).max(100),
  data: z.object({ order_id: z.string().min(1).max(100), amount: z.number().positive().max(10_000_000) }),
});

export async function paymentRoutes(app: FastifyInstance, ctx: Ctx): Promise<void> {
  // The signature covers the exact bytes received, so this scope keeps the body unparsed.
  await app.register(async (scope) => {
    scope.removeContentTypeParser('application/json');
    scope.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

    scope.post('/api/payments/webhook', {
      schema: {
        tags: ['Payments'],
        summary: 'Signed webhook from the payment provider',
        description:
          'Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. ' +
          'Body `{"id", "type": "payment.succeeded", "data": {"order_id", "amount"}}`. ' +
          'Forged or stale signatures return 401. A repeated event id returns 200 with `duplicate: true` and changes nothing.',
      },
    }, async (req) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const header = req.headers['x-signature'];
      // Verify before parsing: nothing in an unverified body is trusted, not even its shape.
      verifySignature(
        ctx.config.PAYMENT_WEBHOOK_SECRET, Array.isArray(header) ? header[0] : header, raw,
        ctx.config.WEBHOOK_TOLERANCE_SECONDS,
      );
      let json: unknown;
      try {
        json = JSON.parse(raw.toString('utf8'));
      } catch {
        throw badRequest('INVALID_JSON', 'The body is not valid JSON');
      }
      return { received: true, ...(await applyPayment(ctx, Event.parse(json))) };
    });
  });

  app.withTypeProvider<ZodTypeProvider>().post('/api/payments/mock/pay', {
    onRequest: requireRole('customer', 'admin'),
    schema: {
      tags: ['Payments'], security: bearer,
      summary: 'Mock provider: pay for an order',
      description: 'Stands in for the payment page. It signs a webhook and sends it to the real webhook endpoint.',
      body: z.object({ order_id: z.string() }),
    },
  }, async (req) => {
    if (!ctx.config.ENABLE_MOCK_PAYMENTS) throw notFound('Mock payment provider');
    const order = await getOrderFor(ctx, req.body.order_id, req.actor);
    const payload = JSON.stringify({
      id: `evt_${randomUUID()}`, type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total_paise / 100 },
    });
    const response = await app.inject({
      method: 'POST', url: '/api/payments/webhook', payload,
      headers: { 'content-type': 'application/json', 'x-signature': sign(ctx.config.PAYMENT_WEBHOOK_SECRET, payload) },
    });
    return { webhook_status: response.statusCode, webhook_response: response.json() as unknown };
  });
}
