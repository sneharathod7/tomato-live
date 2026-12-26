import { z } from 'zod';

/** Every tunable lives here. The process refuses to start on a bad value. */
const flag = (fallback: 'true' | 'false') =>
  z.enum(['true', 'false']).default(fallback).transform((v) => v === 'true');

const Env = z.object({
  PORT: z.coerce.number().default(3000),
  /** all = API and dispatch worker in one process; or run them separately. */
  ROLE: z.enum(['all', 'api', 'worker']).default('all'),
  DATABASE_URL: z.string().min(1),
  DATABASE_POOL_SIZE: z.coerce.number().default(10),
  REDIS_URL: z.string().min(1),
  JWT_SECRET: z.string().min(16),
  PAYMENT_WEBHOOK_SECRET: z.string().min(8),
  LOG_LEVEL: z.string().default('info'),

  ENABLE_EVAL_HOOKS: flag('false'),
  ENABLE_MOCK_PAYMENTS: flag('false'),
  SEED_DEMO_USERS: flag('false'),
  RATE_LIMIT_ENABLED: flag('true'),

  /**
   * Header in which a trusted proxy puts the caller's address (cf-connecting-ip on Render).
   * X-Forwarded-For is not used because callers can add their own entries to it.
   */
  CLIENT_IP_HEADER: z.string().default(''),

  OFFER_TTL_SECONDS: z.coerce.number().default(30),
  RIDER_OFFLINE_SECONDS: z.coerce.number().default(60),
  /** A rider silent this long before pickup loses the order. */
  RIDER_LOST_SECONDS: z.coerce.number().default(600),
  DISPATCH_RADIUS_METERS: z.coerce.number().default(5000),
  DISPATCH_MAX_RADIUS_METERS: z.coerce.number().default(10000),
  /** Orders that become READY within this window are matched together. */
  DISPATCH_WINDOW_MS: z.coerce.number().default(150),
  WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().default(300),

  /** Any OpenAI-compatible chat endpoint. Leave empty to use rule-based answers. */
  LLM_BASE_URL: z.string().default(''),
  LLM_API_KEY: z.string().default(''),
  LLM_MODEL: z.string().default(''),
});

export type Config = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid environment:\n${problems.join('\n')}`);
  }
  return parsed.data;
}
