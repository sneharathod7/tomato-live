import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireRole, requireSelf } from '../auth/guard.js';
import type { Ctx } from '../context.js';
import { acceptOffer, declineOffer, pendingOffers } from '../dispatch/offers.js';
import { channels } from '../redis.js';
import { AppError } from '../shared/errors.js';
import { bearer, PointInput } from '../shared/schemas.js';

const RiderParams = z.object({ id: z.string() });
const OfferParams = z.object({ id: z.string(), offerId: z.string() });

export async function riderRoutes(app: FastifyInstance, ctx: Ctx): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const guard = { onRequest: requireRole('rider', 'admin') };

  r.post('/api/riders/:id/location', {
    ...guard,
    schema: {
      tags: ['Riders'], security: bearer, summary: 'Location ping, sent every 5 seconds',
      description: 'Body `{"lat", "lng"}`. A rider silent for 60 seconds goes offline and gets no offers.',
      params: RiderParams, body: PointInput,
    },
  }, async (req) => {
    requireSelf(req.actor, req.params.id);
    let cameOnline: boolean;
    try {
      cameOnline = await ctx.locations.ping(req.params.id, req.body);
    } catch (err) {
      req.log.error({ err }, 'location store unavailable');
      throw new AppError(503, 'LOCATION_STORE_UNAVAILABLE', 'Try again shortly');
    }
    if (cameOnline) await ctx.bus.publish(channels.dispatch);
    return { ok: true, online: true };
  });

  r.get('/api/riders/:id/offers', {
    ...guard,
    schema: { tags: ['Riders'], security: bearer, summary: 'Offers waiting for this rider', params: RiderParams },
  }, async (req) => {
    requireSelf(req.actor, req.params.id);
    return { offers: await pendingOffers(ctx, req.params.id) };
  });

  r.post('/api/riders/:id/offers/:offerId/accept', {
    ...guard,
    schema: {
      tags: ['Riders'], security: bearer, summary: 'Accept an offer within 30 seconds',
      description: 'Late accepts return 409 OFFER_EXPIRED. Accepting the same offer twice is safe.',
      params: OfferParams,
    },
  }, async (req) => {
    requireSelf(req.actor, req.params.id);
    return acceptOffer(ctx, req.params.id, req.params.offerId);
  });

  r.post('/api/riders/:id/offers/:offerId/decline', {
    ...guard,
    schema: {
      tags: ['Riders'], security: bearer, summary: 'Decline an offer, so the next rider gets it at once',
      params: OfferParams,
    },
  }, async (req) => {
    requireSelf(req.actor, req.params.id);
    return declineOffer(ctx, req.params.id, req.params.offerId);
  });
}
