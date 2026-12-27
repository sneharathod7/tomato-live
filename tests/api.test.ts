import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { sign } from '../src/payments/signature.js';
import { Api, reset, SECRET, startApp, type Person } from './helpers.js';

let app: App;
let api: Api;
let customer: Person;
let other: Person;
let restaurant: Person & { lat: number; lng: number };
let rider: Person;

beforeAll(async () => {
  app = await startApp();
  api = new Api(app);
  await reset(app);
  const actors = await api.actors({ riders: 1, restaurants: 1, customers: 2 });
  [customer, other] = actors.customers as [Person, Person];
  restaurant = actors.restaurants[0]!;
  rider = actors.riders[0]!;
});
afterAll(() => app.server.close());

describe('auth, validation and errors', () => {
  it('registers, logs in, and refuses a wrong password', async () => {
    const email = `${randomUUID()}@test.dev`;
    const made = await api.call('POST', '/api/auth/register', undefined, { role: 'customer', name: 'A', email, password: 'longenough' });
    expect(made.status).toBe(201);
    const ok = await api.call('POST', '/api/auth/login', undefined, { email, password: 'longenough' });
    expect(ok.body.user.id).toBe(made.body.user.id);
    expect((await api.call('POST', '/api/auth/login', undefined, { email, password: 'wrong' })).body.error.code).toBe('BAD_CREDENTIALS');
  });

  it('does not let anyone register as admin', async () => {
    const res = await api.call('POST', '/api/auth/register', undefined, { role: 'admin', name: 'A', email: 'x@y.dev', password: 'longenough' });
    expect(res.status).toBe(400);
  });

  it('uses one error format everywhere', async () => {
    const failures = await Promise.all([
      api.call('GET', '/api/orders/none'),
      api.call('GET', '/api/orders/none', customer.token),
      api.call('POST', '/api/orders', customer.token, {}, { 'idempotency-key': 'k' }),
      api.call('POST', '/api/orders', rider.token, {}),
      api.call('GET', '/nope'),
      api.call('POST', `/api/riders/${rider.id}/location`, rider.token, { lat: 999, lng: 0 }),
    ]);
    expect(failures.map((f) => f.status)).toEqual([401, 404, 400, 403, 404, 400]);
    for (const f of failures) {
      expect(Object.keys(f.body)).toEqual(['error']);
      expect(f.body.error).toMatchObject({ code: expect.any(String), message: expect.any(String), request_id: expect.any(String) });
    }
  });

  it('keeps people out of each other\'s orders and riders', async () => {
    const { body } = await api.order(customer, restaurant);
    expect((await api.call('GET', `/api/orders/${body.id}`, other.token)).status).toBe(403);
    expect((await api.call('GET', `/api/orders/${body.id}/track`, other.token)).status).toBe(403);
    expect((await api.call('GET', '/api/riders/someone-else/offers', rider.token)).status).toBe(403);
    expect((await api.call('GET', '/api/ops/overview', customer.token)).status).toBe(403);
  });

  it('serves OpenAPI docs with every required path', async () => {
    expect((await app.server.inject('/docs/')).statusCode).toBe(200);
    const paths = Object.keys((await api.call('GET', '/docs/json')).body.paths);
    expect(paths).toEqual(expect.arrayContaining([
      '/api/orders', '/api/orders/{id}', '/api/orders/{id}/status', '/api/orders/{id}/track', '/api/riders/{id}/location',
      '/api/riders/{id}/offers', '/api/riders/{id}/offers/{offerId}/accept', '/api/payments/webhook', '/api/support/ask', '/api/eval/actors',
    ]));
  });
});

describe('orders', () => {
  it('creates one order when the same request arrives 20 times at once', async () => {
    const key = randomUUID();
    const results = await Promise.all(Array.from({ length: 20 }, () => api.order(customer, restaurant, undefined, key)));
    expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results[0]!.body).toMatchObject({ status: 'PLACED', total: 300 });
  });

  it('refuses a missing key, and a key reused for a different order', async () => {
    const body = { restaurant_id: restaurant.id, items: [{ name: 'Tea', quantity: 1, price: 20 }] };
    expect((await api.call('POST', '/api/orders', customer.token, body)).body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    const key = { 'idempotency-key': randomUUID() };
    await api.call('POST', '/api/orders', customer.token, body, key);
    const reused = await api.call('POST', '/api/orders', customer.token, { ...body, items: [{ name: 'Tea', quantity: 9, price: 20 }] }, key);
    expect(reused.status).toBe(422);
  });

  it('understands the common ways to write a drop point and a price', async () => {
    const at = { lat: 12.985, lng: 77.605 };
    const send = (fields: object, item: object = { price: 150 }) => api.call('POST', '/api/orders', customer.token,
      { restaurant_id: restaurant.id, items: [{ name: 'Thali', quantity: 2, ...item }], ...fields }, { 'idempotency-key': randomUUID() });
    for (const fields of [
      { drop: at }, { drop_location: at }, { destination: { latitude: at.lat, longitude: at.lng } },
      { delivery: { address: 'MG Road', location: at } }, { address: 'MG Road', location: at }, { drop_lat: at.lat, drop_lng: at.lng },
    ]) expect((await send(fields)).body).toMatchObject({ drop: at, total: 300 });
    expect((await send({ drop: at }, { unit_price: 150 })).body.total).toBe(300);
    expect((await send({ drop: { lat: 999, lng: 0 } })).status).toBe(400);
    expect((await send({ drop: { lat: 12.9 } })).status).toBe(400);
  });

  it('keeps the menu price, whatever the client sends', async () => {
    const send = (restaurant_id: string, item: object) => api.call('POST', '/api/orders', customer.token,
      { restaurant_id, items: [item], drop: { lat: 12.98, lng: 77.6 } }, { 'idempotency-key': randomUUID() });
    expect((await send('rst_demo', { item_id: 'biryani', quantity: 1, price: 1 })).body.total).toBe(199);
    expect((await send('rst_demo', { name: 'Not on the menu', quantity: 1, price: 1 })).body.error.code).toBe('UNKNOWN_ITEM');
  });

  it('rejects illegal moves and the wrong roles', async () => {
    const { body } = await api.order(customer, restaurant);
    await api.pay(body);
    for (const bad of ['READY', 'PICKED_UP', 'DELIVERED', 'PLACED']) {
      expect((await api.status(restaurant, body.id, bad)).body.error.code).toBe('ILLEGAL_TRANSITION');
    }
    expect((await api.status(customer, body.id, 'ACCEPTED')).status).toBe(403);
    expect((await api.status(restaurant, body.id, 'ACCEPTED')).status).toBe(200);
    expect((await api.status(restaurant, body.id, 'READY')).status).toBe(200);
    expect((await api.status(customer, body.id, 'CANCELLED')).status).toBe(403); // too late for the customer
  });

  it('marks a refund when a paid order is cancelled, and then stays final', async () => {
    const { body } = await api.order(customer, restaurant);
    await api.pay(body);
    expect((await api.status(customer, body.id, 'CANCELLED')).body).toMatchObject({ status: 'CANCELLED', payment_status: 'REFUND_DUE' });
    expect((await api.status(restaurant, body.id, 'ACCEPTED')).status).toBe(409);
  });
});

describe('payments', () => {
  it('blocks acceptance until payment succeeds', async () => {
    const { body } = await api.order(customer, restaurant);
    expect((await api.status(restaurant, body.id, 'ACCEPTED')).body.error.code).toBe('PAYMENT_REQUIRED');
    await api.pay(body);
    expect((await api.status(restaurant, body.id, 'ACCEPTED')).body.status).toBe('ACCEPTED');
  });

  it('applies an event once, even when 10 copies arrive together', async () => {
    const { body } = await api.order(customer, restaurant);
    const id = `evt_${randomUUID()}`;
    const results = await Promise.all(Array.from({ length: 10 }, () => api.pay(body, id)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(results.filter((r) => !r.body.duplicate)).toHaveLength(1);
  });

  it('rejects forged, stale, mismatched and unknown payments', async () => {
    const { body } = await api.order(customer, restaurant);
    const event = (amount: number, order_id = body.id) => ({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id, amount } });
    const good = event(body.total);
    const old = Math.floor(Date.now() / 1000) - 3600;
    expect((await api.webhook(good, sign('wrong-secret', JSON.stringify(good)))).status).toBe(401);
    expect((await api.webhook(good, sign(SECRET, JSON.stringify(good), old))).body.error.code).toBe('STALE_WEBHOOK');
    expect((await api.webhook(event(1))).body.error.code).toBe('AMOUNT_MISMATCH');
    expect((await api.webhook(event(10, 'ord_none'))).status).toBe(404);
    expect((await api.call('GET', `/api/orders/${body.id}`, customer.token)).body.payment_status).toBe('PENDING');
  });

  it('pays through the mock provider', async () => {
    const { body } = await api.order(customer, restaurant);
    const paid = await api.call('POST', '/api/payments/mock/pay', customer.token, { order_id: body.id });
    expect(paid.body).toMatchObject({ webhook_status: 200, webhook_response: { outcome: 'PAID' } });
  });
});

describe('rate limiting', () => {
  it('stops repeated login attempts with 429 and Retry-After', async () => {
    const tries = await Promise.all(Array.from({ length: 45 }, () =>
      // Made-up tokens and forwarding headers must not buy extra attempts.
      api.call('POST', '/api/auth/login', undefined, { email: 'a@b.dev', password: 'x' },
        { authorization: `Bearer a.b.${randomUUID()}`, 'x-forwarded-for': randomUUID() })));
    const limited = tries.filter((t) => t.status === 429);
    expect(limited.length).toBeGreaterThan(0);
    expect(limited[0]!.headers['retry-after']).toBeDefined();
  });
});
