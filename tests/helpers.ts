import { randomUUID } from 'node:crypto';
import { buildApp, type App } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { sign } from '../src/payments/signature.js';
import type { Point } from '../src/shared/geo.js';

export const SECRET = 'whsec_only_for_local_tests';

export async function startApp(overrides: Partial<Config> = {}): Promise<App> {
  const config = loadConfig({
    DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/tomato_test',
    REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/1',
    JWT_SECRET: 'local-test-secret-123456',
    PAYMENT_WEBHOOK_SECRET: SECRET,
    ENABLE_EVAL_HOOKS: 'true',
    ENABLE_MOCK_PAYMENTS: 'true',
    SEED_DEMO_USERS: 'true',
    LOG_LEVEL: 'silent',
  });
  const app = await buildApp({ ...config, ...overrides });
  await app.server.ready();
  return app;
}

/** Empties both stores, so each file starts clean. */
export async function reset({ ctx }: App): Promise<void> {
  await ctx.redis.flushdb();
  await ctx.db.query(
    `TRUNCATE order_events, payment_events, dispatch_jobs, offers, orders RESTART IDENTITY`,
  );
  await ctx.db.query('UPDATE riders SET load = 0');
}

export interface Person { id: string; token: string }

/** A small client that reads like the brief. */
export class Api {
  constructor(readonly app: App) {}

  async call(method: 'GET' | 'POST', url: string, token?: string, payload?: object, headers: Record<string, string> = {}) {
    const res = await this.app.server.inject({
      method, url, ...(payload ? { payload } : {}),
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    });
    return { status: res.statusCode, headers: res.headers, body: res.body ? res.json() : null };
  }

  async actors(input: { riders?: number; restaurants?: number; customers?: number; near?: Point; rider_capacity?: number }) {
    const { body } = await this.call('POST', '/api/eval/actors', undefined, input);
    return body as { riders: (Person & { capacity: number })[]; restaurants: (Person & Point)[]; customers: Person[] };
  }

  async admin(): Promise<string> {
    const res = await this.call('POST', '/api/auth/login', undefined, { email: 'admin@tomato.demo', password: 'tomato-demo' });
    return res.body.token;
  }

  order(customer: Person, restaurant: Person & Point, drop?: Point, key = randomUUID()) {
    return this.call('POST', '/api/orders', customer.token, {
      restaurant_id: restaurant.id, items: [{ name: 'Thali', quantity: 2, price: 150 }],
      drop: drop ?? { lat: restaurant.lat + 0.01, lng: restaurant.lng + 0.01 },
    }, { 'idempotency-key': key });
  }

  webhook(event: object, header?: string) {
    const raw = JSON.stringify(event);
    return this.app.server.inject({
      method: 'POST', url: '/api/payments/webhook', payload: raw,
      headers: { 'content-type': 'application/json', 'x-signature': header ?? sign(SECRET, raw) },
    }).then((r) => ({ status: r.statusCode, body: r.json() }));
  }

  pay(order: { id: string; total: number }, eventId = `evt_${randomUUID()}`) {
    return this.webhook({ id: eventId, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  }

  status(person: { token: string }, orderId: string, status: string) {
    return this.call('POST', `/api/orders/${orderId}/status`, person.token, { status });
  }

  /** Places, pays, accepts and marks READY. */
  async readyOrder(customer: Person, restaurant: Person & Point, drop?: Point): Promise<{ id: string; total: number }> {
    const { body } = await this.order(customer, restaurant, drop);
    await this.pay(body);
    await this.status(restaurant, body.id, 'ACCEPTED');
    const ready = await this.status(restaurant, body.id, 'READY');
    if (ready.status !== 200) throw new Error(`could not make order ready: ${JSON.stringify(ready.body)}`);
    return body;
  }

  ping = (rider: Person, at: Point) => this.call('POST', `/api/riders/${rider.id}/location`, rider.token, { lat: at.lat, lng: at.lng });
  offers = async (rider: Person) =>
    (await this.call('GET', `/api/riders/${rider.id}/offers`, rider.token)).body.offers as { offer_id: string; order_id: string }[];
  waitForOffers = (rider: Person) =>
    until(async () => {
      const offers = await this.offers(rider);
      return offers.length > 0 ? offers : null;
    });
  accept = (rider: Person, offerId: string) =>
    this.call('POST', `/api/riders/${rider.id}/offers/${offerId}/accept`, rider.token);

  async invariants() {
    return (await this.call('GET', '/api/ops/invariants', await this.admin())).body as { healthy: boolean; violations: Record<string, number> };
  }
}

export async function until<T>(check: () => Promise<T | undefined | false | null>, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('Timed out waiting for a condition');
    await new Promise((r) => setTimeout(r, 50));
  }
}
