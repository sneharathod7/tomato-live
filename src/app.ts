import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import fastifyStatic from '@fastify/static';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { LogController, type FastifyInstance } from 'fastify';
import { hasZodFastifySchemaValidationErrors, jsonSchemaTransform, serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ZodError } from 'zod';
import { authRoutes } from './auth/routes.js';
import type { Config } from './config.js';
import type { Ctx } from './context.js';
import { createDb, migrate } from './db.js';
import { DispatchWorker } from './dispatch/worker.js';
import { evaluationRoutes } from './evaluation/routes.js';
import { opsRoutes } from './ops/routes.js';
import { orderRoutes } from './orders/routes.js';
import { paymentRoutes } from './payments/routes.js';
import { registerRateLimit } from './rateLimit.js';
import { createRedis, EventBus } from './redis.js';
import { LocationStore } from './riders/locationStore.js';
import { riderRoutes } from './riders/routes.js';
import { seedDemoUsers } from './seed.js';
import { AppError } from './shared/errors.js';
import { supportRoutes } from './support/routes.js';
import { trackingRoutes } from './tracking/routes.js';

export interface App {
  server: FastifyInstance;
  ctx: Ctx;
}

/** Builds everything and wires it together. Nothing here is global, so tests can run several. */
export async function buildApp(config: Config): Promise<App> {
  const server = Fastify({
    logger: config.LOG_LEVEL === 'silent' ? false : {
      level: config.LOG_LEVEL,
      // Tokens can appear in the tracking URL; keep them out of the logs.
      serializers: { req: (r) => ({ method: r.method, url: r.url?.replace(/access_token=[^&]+/, 'access_token=***') }) },
    },
    logController: new LogController({ disableRequestLogging: config.LOG_LEVEL !== 'debug' }),
    genReqId: () => randomUUID(),
    bodyLimit: 100_000,
    forceCloseConnections: true,
  });
  const onError = (what: string) => (err: Error) => server.log.warn({ err: err.message }, `${what} connection problem`);
  const db = createDb(config.DATABASE_URL, config.DATABASE_POOL_SIZE, onError('postgres'));
  const redis = createRedis(config.REDIS_URL, onError('redis'));
  const ctx: Ctx = {
    config, db, redis,
    bus: new EventBus(redis, onError('redis')),
    locations: new LocationStore(redis, config.RIDER_OFFLINE_SECONDS),
    log: server.log,
  };

  await migrate(db);
  if (config.SEED_DEMO_USERS) await seedDemoUsers(ctx);

  if (config.ROLE !== 'api') {
    const worker = new DispatchWorker(ctx);
    server.addHook('onReady', () => worker.start());
    server.addHook('onClose', () => worker.stop());
  }
  server.addHook('onClose', async () => {
    ctx.bus.close();
    redis.disconnect();
    await db.end();
  });

  server.setValidatorCompiler(validatorCompiler);
  server.setSerializerCompiler(serializerCompiler);
  registerErrorFormat(server);
  // Many clients send a JSON content type with no body, for example when accepting an offer.
  const parseJson = server.getDefaultJsonParser('error', 'ignore');
  server.removeContentTypeParser('application/json');
  server.addContentTypeParser<string>('application/json', { parseAs: 'string' }, (req, body, done) => {
    if (body === '') done(null, undefined);
    else void parseJson(req, body, done);
  });
  await server.register(cors, { origin: true, exposedHeaders: ['Idempotent-Replayed', 'RateLimit-Remaining', 'Retry-After'] });
  await server.register(jwt, { secret: config.JWT_SECRET, sign: { expiresIn: '7d' } });
  await server.register(swagger, {
    transform: jsonSchemaTransform,
    openapi: {
      info: {
        title: 'Tomato Live', version: '1.0.0',
        description: 'Order dispatch and live tracking. Every error looks like `{"error": {"code", "message", "details?", "request_id"}}`.',
      },
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    },
  });
  await server.register(swaggerUi, { routePrefix: '/docs' });
  registerRateLimit(server, ctx);

  // Touches no database, so an uptime pinger can call it without keeping Postgres awake.
  server.get('/health', { schema: { tags: ['Health'], summary: 'Is the process up?' } }, async () => ({ status: 'ok' }));
  server.get('/ready', { schema: { tags: ['Health'], summary: 'Are Postgres and Redis reachable?' } }, async (_req, reply) => {
    const [pg, rd] = await Promise.allSettled([db.query('SELECT 1'), redis.ping()]);
    const ready = pg.status === 'fulfilled' && rd.status === 'fulfilled';
    return reply.code(ready ? 200 : 503).send({ ready, postgres: pg.status === 'fulfilled', redis: rd.status === 'fulfilled' });
  });

  if (config.ROLE !== 'worker') {
    await authRoutes(server, ctx);
    await orderRoutes(server, ctx);
    await paymentRoutes(server, ctx);
    await riderRoutes(server, ctx);
    await trackingRoutes(server, ctx);
    await supportRoutes(server, ctx);
    await opsRoutes(server, ctx);
    if (config.ENABLE_EVAL_HOOKS) await evaluationRoutes(server, ctx);
    await server.register(fastifyStatic, { root: fileURLToPath(new URL('../public', import.meta.url)) });
  }
  return { server, ctx };
}

/** One error format for every failure: ours, validation, framework and unexpected. */
function registerErrorFormat(server: FastifyInstance): void {
  const body = (code: string, message: string, requestId: string, details?: unknown) =>
    ({ error: { code, message, ...(details === undefined ? {} : { details }), request_id: requestId } });

  server.setNotFoundHandler((req, reply) =>
    reply.code(404).send(body('ROUTE_NOT_FOUND', `No route for ${req.method} ${req.url.split('?')[0]}`, req.id)));

  server.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) return reply.code(err.statusCode).send(body(err.code, err.message, req.id, err.details));
    if (hasZodFastifySchemaValidationErrors(err)) {
      const details = err.validation.map((v) => ({ field: v.instancePath.replace(/^\//, '').replaceAll('/', '.'), problem: v.message }));
      return reply.code(400).send(body('VALIDATION_FAILED', 'The request is not valid', req.id, details));
    }
    if (err instanceof ZodError) {
      const details = err.issues.map((i) => ({ field: i.path.join('.'), problem: i.message }));
      return reply.code(400).send(body('VALIDATION_FAILED', 'The request is not valid', req.id, details));
    }
    const { statusCode, code, message } = err as { statusCode?: number; code?: string; message: string };
    if (statusCode && statusCode < 500) return reply.code(statusCode).send(body(code ?? 'BAD_REQUEST', message, req.id));
    req.log.error({ err }, 'unexpected error');
    return reply.code(500).send(body('INTERNAL_ERROR', 'Something went wrong on our side', req.id));
  });
}
