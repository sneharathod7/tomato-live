import type { FastifyBaseLogger } from 'fastify';
import type { Redis } from 'ioredis';
import type { Config } from './config.js';
import type { Db } from './db.js';
import type { EventBus } from './redis.js';
import type { LocationStore } from './riders/locationStore.js';

/** The handful of shared things every module needs, passed explicitly. */
export interface Ctx {
  config: Config;
  db: Db;
  redis: Redis;
  bus: EventBus;
  locations: LocationStore;
  log: FastifyBaseLogger;
}
