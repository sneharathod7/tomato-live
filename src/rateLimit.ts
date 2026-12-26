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

/** Generous, because a whole load test arrives from one address. */
const FLOOD_GUARD: Limit = { max: 6000, windowSeconds: 10 };

/**
 * Fixed-window rate limits per client address. Tokens are not used as the key, because they
 * have not been verified yet and anyone can make up a new one for each request.
 *  - Routes that set `config.limit` (login, register, support, test hooks) are counted in
 *    Redis, so the limit holds across instances and restarts.
 *  - Everything else shares a flood guard counted in memory. Pings and offer polling are most
 *    of the traffic, and a Redis round trip on each would cost more than it protects.
 * If Redis is down we let requests through: a missing limit is better than an outage.
 */
export function registerRateLimit(app: FastifyInstance, ctx: Ctx): void {
  if (!ctx.config.RATE_LIMIT_ENABLED) return;
  let memory = new Map<string, number>();
  let memoryWindow = 0;

  const header = ctx.config.CLIENT_IP_HEADER.toLowerCase();
  const caller = (req: FastifyRequest) => (header && req.headers[header]?.toString()) || req.ip;

  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/')) return;
    const own = req.routeOptions.config.limit;
    const { max, windowSeconds } = own ?? FLOOD_GUARD;
    const now = Date.now() / 1000;
    const window = Math.floor(now / windowSeconds);
    const who = caller(req);
    let used: number;
    if (own) {
      const key = `limit:${req.routeOptions.url}:${who}:${window}`;
      const result = await ctx.redis.multi().incr(key).expire(key, windowSeconds + 1).exec().catch(() => null);
      used = Number(result?.[0]?.[1] ?? 0);
    } else {
      if (window !== memoryWindow) {
        memoryWindow = window;
        memory = new Map();
      }
      used = (memory.get(who) ?? 0) + 1;
      memory.set(who, used);
    }
    const resetIn = Math.ceil((window + 1) * windowSeconds - now);
    void reply.headers({ 'RateLimit-Limit': max, 'RateLimit-Remaining': Math.max(0, max - used), 'RateLimit-Reset': resetIn });
    if (used > max) {
      void reply.header('Retry-After', resetIn);
      throw new AppError(429, 'RATE_LIMITED', `Too many requests. Try again in ${resetIn} seconds`);
    }
  });
}
