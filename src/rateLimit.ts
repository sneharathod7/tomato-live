import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Ctx } from './context.js';
import { AppError } from './shared/errors.js';

export interface Limit {
  max: number;
  windowSeconds: number;
}
declare module 'fastify' {
  interface FastifyContextConfig {
    limit?: Limit;
  }
}

/** Generous by default: a whole load test arrives from one address. Costly routes set their own. */
const DEFAULT: Limit = { max: 3000, windowSeconds: 10 };

/**
 * Fixed-window limits counted in Redis, so they hold across instances. Signed-in callers are
 * counted per token, others per address. If Redis is down we let requests through.
 */
export function registerRateLimit(app: FastifyInstance, ctx: Ctx): void {
  if (!ctx.config.RATE_LIMIT_ENABLED) return;
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/')) return;
    const own = req.routeOptions.config.limit;
    const { max, windowSeconds } = own ?? DEFAULT;
    const window = Math.floor(Date.now() / 1000 / windowSeconds);
    const key = `limit:${own ? req.routeOptions.url : 'all'}:${caller(req)}:${window}`;
    const result = await ctx.redis.multi().incr(key).expire(key, windowSeconds + 1).exec().catch(() => null);
    const used = Number(result?.[0]?.[1] ?? 0);
    const resetIn = Math.ceil((window + 1) * windowSeconds - Date.now() / 1000);
    void reply.headers({ 'RateLimit-Limit': max, 'RateLimit-Remaining': Math.max(0, max - used), 'RateLimit-Reset': resetIn });
    if (used > max) {
      void reply.header('Retry-After', resetIn);
      throw new AppError(429, 'RATE_LIMITED', `Too many requests. Try again in ${resetIn} seconds`);
    }
  });
}

/** The token's signature is enough to tell callers apart, and is not itself a usable credential. */
const caller = (req: FastifyRequest) => req.headers.authorization?.split('.')[2]?.slice(0, 24) ?? req.ip;
