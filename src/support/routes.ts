import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireRole } from '../auth/guard.js';
import type { Ctx } from '../context.js';
import { bearer } from '../shared/schemas.js';
import { answerQuestion } from './agent.js';

/** Accepts the likely names for the question and the order id, since the brief does not fix them. */
const Ask = z.preprocess((v) => {
  if (typeof v !== 'object' || v === null) return v;
  const o = v as Record<string, unknown>;
  return { order_id: o.order_id ?? o.orderId, question: o.question ?? o.message ?? o.query ?? o.text };
}, z.object({
  question: z.string().trim().min(1).max(1000),
  order_id: z.string().max(100).optional(),
}));

export async function supportRoutes(app: FastifyInstance, ctx: Ctx): Promise<void> {
  app.withTypeProvider<ZodTypeProvider>().post('/api/support/ask', {
    onRequest: requireRole(),
    config: { limit: { max: 60, windowSeconds: 60 } },
    schema: {
      tags: ['Support'], security: bearer,
      summary: 'Ask "where is my order?" or "why is it late?"',
      description:
        'Answers come only from the order tools shown in `tool_calls`. `status` is read from the database, never from ' +
        'the model. Replies that contradict the facts are discarded. Without order_id, your latest order is used.',
      body: Ask,
    },
  }, (req) => answerQuestion(ctx, req.actor, req.body.question, req.body.order_id));
}
