import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { DispatchWorker } from '../src/dispatch/worker.js';
import { offsetPoint } from '../src/shared/geo.js';
import { Api, reset, startApp, until } from './helpers.js';

const HUB = { lat: 12.97, lng: 77.59 };
const north = (meters: number) => offsetPoint(HUB, meters, 0);

let app: App;
let api: Api;
let extraWorkers: App[] = [];

beforeAll(async () => {
  app = await startApp({ OFFER_TTL_SECONDS: 1, RATE_LIMIT_ENABLED: false });
  api = new Api(app);
});
beforeEach(() => reset(app));
afterEach(async () => {
  // Every test, whatever it did, must leave the core promises intact.
  expect(await api.invariants()).toMatchObject({ healthy: true });
  await Promise.all(extraWorkers.map((w) => w.server.close()));
  extraWorkers = [];
});
afterAll(() => app.server.close());

describe('offers', () => {
  it('goes to the nearest rider, then to the next one after the timeout', async () => {
    const { riders: [near, next], restaurants: [kitchen], customers: [customer] } =
      await api.actors({ riders: 2, restaurants: 1, customers: 1, near: HUB });
    await api.ping(near!, kitchen!);
    await api.ping(next!, offsetPoint(kitchen!, 2000, 0));
    const order = await api.readyOrder(customer!, kitchen!);

    const [first] = await api.waitForOffers(near!);
    expect(first).toMatchObject({ order_id: order.id });
    expect(await api.offers(next!)).toEqual([]);

    const [second] = await api.waitForOffers(next!);
    const late = await api.accept(near!, first!.offer_id);
    expect(late).toMatchObject({ status: 409, body: { error: { code: 'OFFER_EXPIRED' } } });
    const emptyJsonBody = { 'content-type': 'application/json' }; // as many HTTP clients send it
    expect((await api.call('POST', `/api/riders/${next!.id}/offers/${second!.offer_id}/accept`, next!.token, undefined, emptyJsonBody)).status).toBe(200);
    expect((await api.accept(next!, second!.offer_id)).status).toBe(200); // a retry is safe
  });

  it('moves on at once when a rider declines', async () => {
    const { riders: [a, b], restaurants: [kitchen], customers: [customer] } =
      await api.actors({ riders: 2, restaurants: 1, customers: 1, near: HUB });
    await api.ping(a!, kitchen!);
    await api.ping(b!, offsetPoint(kitchen!, 1000, 0));
    await api.readyOrder(customer!, kitchen!);
    const [offer] = await api.waitForOffers(a!);
    await api.call('POST', `/api/riders/${a!.id}/offers/${offer!.offer_id}/decline`, a!.token);
    await api.waitForOffers(b!);
    // It moved because of the decline, not because the first offer ran out.
    const { rows } = await app.ctx.db.query('SELECT status FROM offers WHERE id = $1', [offer!.offer_id]);
    expect(rows[0].status).toBe('DECLINED');
  });

  it('waits without losing the order when nobody is free, and wakes when a rider appears', async () => {
    const { restaurants: [kitchen], customers: [customer] } = await api.actors({ restaurants: 1, customers: 1, near: HUB });
    await api.readyOrder(customer!, kitchen!);
    await new Promise((r) => setTimeout(r, 500));
    const { riders: [rider] } = await api.actors({ riders: 1, near: HUB });
    await api.ping(rider!, kitchen!);
    await until(async () => (await api.offers(rider!)).length);
  });

  it('never offers to a rider outside the radius or gone silent', async () => {
    const { riders: [far, silent], restaurants: [kitchen], customers: [customer] } =
      await api.actors({ riders: 2, restaurants: 1, customers: 1, near: HUB });
    await api.ping(far!, north(40_000));
    await app.ctx.redis.zadd('riders:seen', Date.now() - 61_000, silent!.id);
    await api.readyOrder(customer!, kitchen!);
    await new Promise((r) => setTimeout(r, 1000));
    expect([...(await api.offers(far!)), ...(await api.offers(silent!))]).toEqual([]);
    expect(await app.ctx.locations.sweepOffline()).toEqual([silent!.id]);
  });

  it('reassigns an order whose rider vanished before pickup', async () => {
    const { riders: [lost, backup], restaurants: [kitchen], customers: [customer] } =
      await api.actors({ riders: 2, restaurants: 1, customers: 1, near: HUB });
    await api.ping(lost!, kitchen!);
    await api.ping(backup!, offsetPoint(kitchen!, 1500, 0));
    const order = await api.readyOrder(customer!, kitchen!);
    const [offer] = await api.waitForOffers(lost!);
    await api.accept(lost!, offer!.offer_id);
    await app.ctx.redis.set(`riders:last:${lost!.id}`, JSON.stringify({ ...HUB, at: Date.now() - 700_000 }));
    await app.ctx.redis.zadd('riders:seen', Date.now() - 700_000, lost!.id);
    await app.ctx.db.query(`UPDATE dispatch_jobs SET run_at = now() WHERE order_id = $1`, [order.id]);
    await app.ctx.bus.publish('dispatch:kick');
    await until(async () => (await api.offers(backup!)).some((o) => o.order_id === order.id));
  });
});

describe('batching', () => {
  it('gives two orders on one route to one rider', async () => {
    const { riders, restaurants: [kitchen], customers: [customer] } =
      await api.actors({ riders: 3, restaurants: 1, customers: 1, near: HUB });
    await Promise.all(riders.map((r, i) => api.ping(r, offsetPoint(kitchen!, 100 + i * 300, 0))));
    const drop = offsetPoint(kitchen!, 0, 2000);
    await Promise.all([api.readyOrder(customer!, kitchen!, drop), api.readyOrder(customer!, kitchen!, offsetPoint(drop, 50, 50))]);
    // Look at each order's first offer, so a slow machine letting one expire cannot blur the result.
    const first = await until(async () => {
      const { rows } = await app.ctx.db.query('SELECT DISTINCT ON (order_id) rider_id FROM offers ORDER BY order_id, created_at');
      return rows.length === 2 && rows;
    });
    expect(first.map((o) => o.rider_id)).toEqual([riders[0]!.id, riders[0]!.id]);
  });
});

describe('races', () => {
  it('lets exactly one of 20 simultaneous accepts, cancels and timeouts win', async () => {
    const { riders: [rider], restaurants: [kitchen], customers: [customer] } =
      await api.actors({ riders: 1, restaurants: 1, customers: 1, near: HUB });
    for (let round = 0; round < 8; round++) {
      await api.ping(rider!, kitchen!);
      const order = await api.readyOrder(customer!, kitchen!);
      const [offer] = await api.waitForOffers(rider!);
      // Half the rounds land right on the timeout.
      if (round % 2) await new Promise((r) => setTimeout(r, 900));
      await Promise.all([
        ...Array.from({ length: 10 }, () => api.accept(rider!, offer!.offer_id)),
        ...Array.from({ length: 10 }, () => api.status(kitchen!, order.id, 'CANCELLED')),
      ]);
      const { body } = await api.call('GET', `/api/orders/${order.id}`, customer!.token);
      expect(body.status).toBe('CANCELLED');
      expect((await app.ctx.db.query('SELECT load FROM riders WHERE id = $1', [rider!.id])).rows[0].load).toBe(0);
    }
  });

  it('never exceeds capacity or double-assigns with 4 workers and 60 orders for 10 riders', async () => {
    extraWorkers = await Promise.all([1, 2, 3].map(() => startApp({ ROLE: 'worker', OFFER_TTL_SECONDS: 1 })));
    const { riders, restaurants, customers } = await api.actors({ riders: 10, restaurants: 4, customers: 5, near: HUB, rider_capacity: 2 });
    const assigned = new Map<string, string>();
    const carrying = new Map(riders.map((r) => [r.id, 0]));
    let done = false;

    const ride = async (rider: (typeof riders)[number]) => {
      while (!done) {
        await api.ping(rider, HUB);
        const accepts = await Promise.all((await api.offers(rider)).map(async (o) => ({ o, res: await api.accept(rider, o.offer_id) })));
        for (const { o, res } of accepts) {
          if (res.status !== 200) continue;
          expect(assigned.has(o.order_id)).toBe(false);
          assigned.set(o.order_id, rider.id);
          carrying.set(rider.id, carrying.get(rider.id)! + 1);
          expect(carrying.get(rider.id)!).toBeLessThanOrEqual(2);
          setTimeout(async () => {
            await api.status(rider, o.order_id, 'PICKED_UP');
            carrying.set(rider.id, carrying.get(rider.id)! - 1);
            await api.status(rider, o.order_id, 'DELIVERED');
          }, 50 + Math.random() * 150);
        }
        await new Promise((r) => setTimeout(r, 40));
      }
    };
    const riding = riders.map(ride);
    await Promise.all(Array.from({ length: 60 }, (_, i) => api.readyOrder(customers[i % 5]!, restaurants[i % 4]!)));
    await until(async () => {
      const { rows } = await app.ctx.db.query(`SELECT count(*) AS n FROM orders WHERE status = 'DELIVERED'`);
      return rows[0].n === 60;
    }, 25_000).finally(() => { done = true; });
    await Promise.all(riding);
    expect(assigned.size).toBe(60);
  });

  it('refuses a late accept even before the worker has noticed the timeout', async () => {
    const { riders: [rider], restaurants: [kitchen], customers: [customer] } =
      await api.actors({ riders: 1, restaurants: 1, customers: 1, near: HUB });
    await api.ping(rider!, kitchen!);
    await api.readyOrder(customer!, kitchen!);
    const [offer] = await api.waitForOffers(rider!);
    await app.ctx.db.query(`UPDATE offers SET expires_at = now() - interval '1 ms' WHERE id = $1`, [offer!.offer_id]);
    expect((await api.accept(rider!, offer!.offer_id)).body.error.code).toBe('OFFER_EXPIRED');
  });

  it('lets many workers share the queue without clashing', async () => {
    // Workers are driven by hand here, each taking small batches, to force overlap on the same riders.
    const quiet = await startApp({ ROLE: 'api', OFFER_TTL_SECONDS: 60 });
    await app.server.close();
    try {
      const own = new Api(quiet);
      const { riders, restaurants: [kitchen], customers: [customer] } =
        await own.actors({ riders: 12, restaurants: 1, customers: 1, near: HUB, rider_capacity: 1 });
      await Promise.all(riders.map((r) => own.ping(r, kitchen!)));
      await Promise.all(Array.from({ length: 30 }, () => own.readyOrder(customer!, kitchen!)));
      const workers = Array.from({ length: 6 }, () => new DispatchWorker(quiet.ctx));
      for (let round = 0; round < 6; round++) await Promise.all(workers.map((w) => w.runOnce(true, 4)));
      const { rows } = await quiet.ctx.db.query(
        `SELECT count(*) AS n, count(DISTINCT order_id) AS orders, count(DISTINCT rider_id) AS riders FROM offers WHERE status = 'PENDING'`);
      expect(rows[0]).toEqual({ n: 12, orders: 12, riders: 12 }); // every rider busy once, 18 orders still waiting
    } finally {
      await quiet.server.close();
      app = await startApp({ OFFER_TTL_SECONDS: 1, RATE_LIMIT_ENABLED: false });
      api = new Api(app);
    }
  });

  it('retries at once when a free rider was only briefly locked', async () => {
    const quiet = await startApp({ ROLE: 'api' });
    await app.server.close();
    try {
      const own = new Api(quiet);
      const { riders: [rider], restaurants: [kitchen], customers: [customer] } =
        await own.actors({ riders: 1, restaurants: 1, customers: 1, near: HUB });
      await own.ping(rider!, kitchen!);
      await own.readyOrder(customer!, kitchen!);
      await quiet.ctx.db.query('UPDATE dispatch_jobs SET attempts = 5'); // the next ordinary retry would be 30 s away
      const worker = new DispatchWorker(quiet.ctx);
      const other = await quiet.ctx.db.connect();
      await other.query('BEGIN');
      await other.query('SELECT 1 FROM riders WHERE id = $1 FOR UPDATE', [rider!.id]);
      expect(await worker.runOnce(true)).toEqual([]);
      await other.query('ROLLBACK');
      other.release();
      expect(await worker.runOnce(false)).toHaveLength(1); // already due, with no wake-up needed
    } finally {
      await quiet.server.close();
      app = await startApp({ OFFER_TTL_SECONDS: 1, RATE_LIMIT_ENABLED: false });
      api = new Api(app);
    }
  });

  it('is protected by the database even if the application is wrong', async () => {
    const { riders: [a, b], restaurants: [kitchen], customers: [customer] } =
      await api.actors({ riders: 2, restaurants: 1, customers: 1, near: north(300_000), rider_capacity: 1 });
    await app.ctx.redis.flushdb(); // nobody online, so the dispatcher stays out of the way
    const order = await api.readyOrder(customer!, kitchen!);
    const force = (id: string, rider: string) => app.ctx.db.query(
      `INSERT INTO offers (id, order_id, rider_id, status, round, distance_m, pickup_secs, expires_at)
       VALUES ($1, $2, $3, 'ACCEPTED', 0, 1, 1, now())`, [id, order.id, rider]);
    await force('off_a', a!.id);
    await expect(force('off_b', b!.id)).rejects.toThrow(/one_live_offer_per_order/);
    await expect(app.ctx.db.query('UPDATE riders SET load = 2 WHERE id = $1', [a!.id])).rejects.toThrow(/rider_never_over_capacity/);
    await app.ctx.db.query(`DELETE FROM offers WHERE id = 'off_a'`);
  });
});
