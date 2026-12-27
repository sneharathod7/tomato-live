import type { Ctx } from '../context.js';
import { withTx, type Tx } from '../db.js';
import { announce } from '../orders/service.js';
import type { OrderRow } from '../orders/types.js';
import { channels } from '../redis.js';
import type { NearbyRider } from '../riders/locationStore.js';
import { distanceMeters } from '../shared/geo.js';
import { newId } from '../shared/ids.js';
import type { RouteOrder } from '../shared/route.js';
import { BATCH_TOLERANCE_SECONDS, matchOrders, type Candidate, type Match, type WaitingOrder } from './matcher.js';
import { surgeAt } from './surge.js';

interface Job {
  order_id: string;
  state: 'WAITING' | 'OFFERED' | 'ASSIGNED' | 'PARKED';
  attempts: number;
  round: number;
  age_seconds: number;
}
type OpenOrder = OrderRow & { lat: number; lng: number; fleet: string | null };

const BATCH_SIZE = 100;
/** Seconds between retries while no rider is free. A freed slot or new rider wakes us sooner. */
const RETRY_SECONDS = [2, 3, 5, 10, 20, 30];
/** After this long with no rider, stop polling. The order still wakes when a rider appears. */
const PARK_AFTER_SECONDS = 30 * 60;
const IDLE_CHECK_MS = 60 * 60 * 1000;
const OFFLINE_SWEEP_MS = 15_000;

/**
 * The dispatch worker: a queue consumer that never runs inside an HTTP request.
 *
 * It sleeps until the next job is due or something wakes it, and makes no database
 * queries while idle. Any number of workers can run at once, because jobs are claimed
 * with FOR UPDATE SKIP LOCKED: two workers can never hold the same order. The claim is
 * the transaction itself, so if a worker dies, Postgres hands its jobs back.
 */
export class DispatchWorker {
  private stopped = false;
  private kicked = true;
  private wake: () => void = () => undefined;
  private running: Promise<void> = Promise.resolve();
  private unsubscribe: () => void = () => undefined;
  private sweeper: NodeJS.Timeout | undefined;

  constructor(private ctx: Ctx) {}

  async start(): Promise<void> {
    this.unsubscribe = await this.ctx.bus.subscribe(channels.dispatch, () => {
      this.kicked = true;
      this.wake();
    });
    this.sweeper = setInterval(() => {
      this.ctx.locations.sweepOffline().catch((err: unknown) => this.ctx.log.warn({ err }, 'offline sweep failed'));
    }, OFFLINE_SWEEP_MS);
    this.running = this.loop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribe();
    clearInterval(this.sweeper);
    this.wake();
    await this.running;
  }

  private async loop(): Promise<void> {
    let failures = 0;
    while (!this.stopped) {
      const kicked = this.kicked;
      this.kicked = false;
      let sleepMs: number;
      try {
        await this.runOnce(kicked);
        sleepMs = await this.msUntilNextJob();
        failures = 0;
      } catch (err) {
        failures++;
        this.kicked = true;
        sleepMs = Math.min(30_000, 500 * 2 ** failures);
        this.ctx.log.error({ err }, 'dispatch run failed, will retry');
        await this.pause(sleepMs, false);
        continue;
      }
      if (!this.kicked) await this.pause(sleepMs, true);
      // A short window, so orders that become ready together are matched together.
      if (!this.stopped) await this.pause(this.ctx.config.DISPATCH_WINDOW_MS, false);
    }
  }

  private pause(ms: number, wakeable: boolean): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        resolve();
      }
      this.wake = wakeable || this.stopped ? done : () => { if (this.stopped) done(); };
    });
  }

  private async msUntilNextJob(): Promise<number> {
    const { rows } = await this.ctx.db.query<{ ms: number | null }>(
      `SELECT (extract(epoch FROM min(run_at) - clock_timestamp()) * 1000)::float8 AS ms
       FROM dispatch_jobs WHERE run_at < 'infinity'`,
    );
    return Math.max(0, Math.min(IDLE_CHECK_MS, rows[0]?.ms ?? IDLE_CHECK_MS));
  }

  /**
   * One dispatch run. `kicked` also retries waiting orders that are not due yet.
   * Lock order: jobs and orders with SKIP LOCKED (never waits), then riders by id.
   */
  async runOnce(kicked: boolean, batchSize = BATCH_SIZE): Promise<Match[]> {
    return withTx(this.ctx.db, async (tx) => {
      const { rows: jobs } = await tx.query<Job>(
        `SELECT order_id, state, attempts, round,
                extract(epoch FROM clock_timestamp() - created_at)::float8 AS age_seconds
         FROM dispatch_jobs
         WHERE run_at <= clock_timestamp() OR ($1 AND state IN ('WAITING', 'PARKED'))
         ORDER BY created_at LIMIT $2 FOR UPDATE SKIP LOCKED`, [kicked, batchSize],
      );
      if (jobs.length === 0) return [];
      const { rows: orders } = await tx.query<OpenOrder>(
        `SELECT o.*, r.lat, r.lng, r.fleet FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
         WHERE o.id = ANY($1) FOR UPDATE OF o SKIP LOCKED`, [jobs.map((j) => j.order_id)],
      );
      // An order missing here is locked by a request right now. Its job stays due for the next run.
      const orderById = new Map(orders.map((o) => [o.id, o]));

      const finished: string[] = [];
      const searching: { job: Job; order: OpenOrder }[] = [];
      const timedOut: string[] = [];
      for (const job of jobs) {
        const order = orderById.get(job.order_id);
        if (!order) continue;
        if (order.status !== 'READY') finished.push(order.id);
        else if (job.state === 'ASSIGNED') await this.checkOnRider(tx, job, order, searching);
        else {
          if (job.state === 'OFFERED') timedOut.push(order.id);
          searching.push({ job, order });
        }
      }
      if (finished.length > 0) await tx.query('DELETE FROM dispatch_jobs WHERE order_id = ANY($1)', [finished]);
      if (timedOut.length > 0) await this.expireOffers(tx, timedOut);
      if (searching.length === 0) return [];
      return this.offer(tx, searching);
    });
  }

  private async expireOffers(tx: Tx, orderIds: string[]): Promise<void> {
    const { rows } = await tx.query<{ rider_id: string }>(
      `UPDATE offers SET status = 'EXPIRED', responded_at = clock_timestamp()
       WHERE order_id = ANY($1) AND status = 'PENDING' RETURNING rider_id`, [orderIds],
    );
    await this.releaseSlots(tx, rows.map((r) => r.rider_id));
  }

  private async releaseSlots(tx: Tx, riderIds: string[]): Promise<void> {
    if (riderIds.length === 0) return;
    // Lock in id order, so two workers releasing the same riders cannot deadlock.
    await tx.query('SELECT 1 FROM riders WHERE id = ANY($1) ORDER BY id FOR UPDATE', [riderIds]);
    await tx.query(
      `UPDATE riders r SET load = r.load - x.n
       FROM (SELECT id, count(*)::int AS n FROM unnest($1::text[]) AS id GROUP BY id) x WHERE x.id = r.id`, [riderIds],
    );
  }

  /** The assigned rider has not picked up for a while. If they went silent, find another. */
  private async checkOnRider(tx: Tx, job: Job, order: OpenOrder, searching: { job: Job; order: OpenOrder }[]) {
    const last = await this.ctx.locations.last(order.rider_id!);
    const silentFor = last ? (Date.now() - last.at) / 1000 : Infinity;
    if (silentFor < this.ctx.config.RIDER_LOST_SECONDS) {
      await tx.query('UPDATE dispatch_jobs SET run_at = now() + make_interval(secs => $2) WHERE order_id = $1',
        [order.id, this.ctx.config.RIDER_LOST_SECONDS]);
      return;
    }
    await tx.query(`UPDATE offers SET status = 'RELEASED' WHERE order_id = $1 AND status = 'ACCEPTED'`, [order.id]);
    await tx.query('UPDATE orders SET rider_id = NULL, assigned_at = NULL WHERE id = $1', [order.id]);
    await this.releaseSlots(tx, [order.rider_id!]);
    await this.recordEvents(tx, [{ orderId: order.id, type: 'RIDER_LOST', data: { rider_id: order.rider_id } }]);
    announce(this.ctx, tx, { id: order.id, rider_id: order.rider_id });
    searching.push({ job, order: { ...order, rider_id: null } });
  }

  private async offer(tx: Tx, searching: { job: Job; order: OpenOrder }[]): Promise<Match[]> {
    const { config } = this.ctx;
    const nearby = await this.findNearbyRiders(searching);
    const riders = await this.loadCandidates(tx, nearby);
    const excluded = await this.ridersAlreadyTried(tx, searching);

    // Surge first, because it widens the search and loosens batching.
    const pickups = searching.map(({ order }) => order);
    const supply = riders.map((r) => ({ at: r.at, slots: r.freeSlots }));
    const surge = new Map(searching.map(({ order }) => [order.id, surgeAt(order, pickups, supply)]));
    const busiest = Math.max(...surge.values());

    const waiting: WaitingOrder[] = searching.map(({ job, order }) => ({
      id: order.id,
      pickup: { lat: order.lat, lng: order.lng },
      drop: { lat: order.drop_lat, lng: order.drop_lng },
      waitedSeconds: job.age_seconds,
      radiusMeters: Math.min(
        config.DISPATCH_MAX_RADIUS_METERS,
        config.DISPATCH_RADIUS_METERS * (1 + job.round * 0.5) * Math.sqrt(surge.get(order.id)!),
      ),
      fleet: order.fleet,
      excluded: excluded.get(order.id) ?? new Set(),
    }));

    const proposed = matchOrders(waiting, riders, BATCH_TOLERANCE_SECONDS * busiest);
    const reserved = await this.reserveSlots(tx, proposed);
    if (reserved.length > 0) await this.saveOffers(tx, reserved, searching, surge);

    const offered = new Set(reserved.map((m) => m.orderId));
    // A match lost only because the rider's row was busy: a rider is free, so try again at once.
    const contested = proposed.map((m) => m.orderId).filter((id) => !offered.has(id));
    if (contested.length > 0) {
      await tx.query(`UPDATE dispatch_jobs SET state = 'WAITING', run_at = clock_timestamp() WHERE order_id = ANY($1)`, [contested]);
    }
    const settled = new Set([...offered, ...contested]);
    await this.reschedule(tx, searching.filter(({ job }) => !settled.has(job.order_id)), waiting, riders);
    return reserved;
  }

  /** Searches once per kitchen, not once per order. */
  private async findNearbyRiders(searching: { order: OpenOrder }[]): Promise<Map<string, NearbyRider>> {
    const kitchens = new Map(searching.map(({ order }) => [`${order.lat},${order.lng}`, order]));
    const limit = Math.max(50, searching.length * 3);
    const lists = await Promise.all([...kitchens.values()].map((k) =>
      this.ctx.locations.nearby(k, this.ctx.config.DISPATCH_MAX_RADIUS_METERS, limit)));
    return new Map(lists.flat().map((r) => [r.id, r]));
  }

  private async loadCandidates(tx: Tx, nearby: Map<string, NearbyRider>): Promise<Candidate[]> {
    if (nearby.size === 0) return [];
    const { rows: riders } = await tx.query<{ id: string; free: number; load: number; fleet: string | null }>(
      'SELECT id, capacity - load AS free, load, fleet FROM riders WHERE id = ANY($1) AND load < capacity', [[...nearby.keys()]],
    );
    const loaded = riders.filter((r) => r.load > 0).map((r) => r.id);
    const held = new Map<string, RouteOrder[]>();
    if (loaded.length > 0) {
      const { rows } = await tx.query(
        `SELECT o.id, o.status, o.drop_lat, o.drop_lng, r.lat, r.lng, h.rider_id
         FROM (SELECT id AS order_id, rider_id FROM orders WHERE rider_id = ANY($1) AND status IN ('READY', 'PICKED_UP')
               UNION SELECT order_id, rider_id FROM offers WHERE rider_id = ANY($1) AND status = 'PENDING') h
         JOIN orders o ON o.id = h.order_id JOIN restaurants r ON r.id = o.restaurant_id ORDER BY o.assigned_at`, [loaded],
      );
      for (const o of rows) {
        const list = held.get(o.rider_id as string) ?? [];
        list.push({
          id: o.id, pickup: { lat: o.lat, lng: o.lng }, drop: { lat: o.drop_lat, lng: o.drop_lng },
          pickedUp: o.status === 'PICKED_UP',
        });
        held.set(o.rider_id as string, list);
      }
    }
    return riders.map((r) => {
      const seen = nearby.get(r.id)!;
      return { id: r.id, at: seen, freeSlots: r.free, confirmed: seen.confirmed, fleet: r.fleet, orders: held.get(r.id) ?? [] };
    });
  }

  private async ridersAlreadyTried(tx: Tx, searching: { job: Job }[]): Promise<Map<string, Set<string>>> {
    const { rows } = await tx.query<{ order_id: string; rider_id: string }>(
      `SELECT f.order_id, f.rider_id FROM offers f JOIN dispatch_jobs j ON j.order_id = f.order_id AND f.round = j.round
       WHERE f.order_id = ANY($1)`, [searching.map(({ job }) => job.order_id)],
    );
    const tried = new Map<string, Set<string>>();
    for (const row of rows) tried.set(row.order_id, (tried.get(row.order_id) ?? new Set()).add(row.rider_id));
    return tried;
  }

  /**
   * Turns proposals into reservations. Riders another worker is touching are skipped, and
   * free slots are checked again under the lock, so capacity holds however many workers run.
   */
  private async reserveSlots(tx: Tx, proposed: Match[]): Promise<Match[]> {
    if (proposed.length === 0) return [];
    const { rows } = await tx.query<{ id: string; free: number }>(
      'SELECT id, capacity - load AS free FROM riders WHERE id = ANY($1) ORDER BY id FOR UPDATE SKIP LOCKED',
      [[...new Set(proposed.map((m) => m.riderId))]],
    );
    const free = new Map(rows.map((r) => [r.id, r.free]));
    const reserved = proposed.filter((m) => {
      const slots = free.get(m.riderId) ?? 0;
      if (slots < 1) return false;
      free.set(m.riderId, slots - 1);
      return true;
    });
    await tx.query(
      `UPDATE riders r SET load = r.load + x.n
       FROM (SELECT id, count(*)::int AS n FROM unnest($1::text[]) AS id GROUP BY id) x WHERE x.id = r.id`,
      [reserved.map((m) => m.riderId)],
    );
    return reserved;
  }

  private async saveOffers(tx: Tx, matches: Match[], searching: { job: Job }[], surge: Map<string, number>) {
    const round = new Map(searching.map(({ job }) => [job.order_id, job.round]));
    const offers = matches.map((m) => ({
      id: newId('off'), order_id: m.orderId, rider_id: m.riderId, round: round.get(m.orderId)!,
      distance_m: m.distanceMeters, pickup_secs: m.pickupSeconds, surge: surge.get(m.orderId)!, batched: m.batched,
    }));
    await tx.query(
      `WITH saved AS (
         INSERT INTO offers (id, order_id, rider_id, round, distance_m, pickup_secs, surge, batched, expires_at)
         SELECT id, order_id, rider_id, round, distance_m, pickup_secs, surge, batched,
                clock_timestamp() + make_interval(secs => $2)
         FROM jsonb_to_recordset($1::jsonb) AS x(id text, order_id text, rider_id text, round int, distance_m int,
                                                 pickup_secs int, surge real, batched boolean)
         RETURNING order_id, expires_at)
       UPDATE dispatch_jobs j SET state = 'OFFERED', run_at = saved.expires_at, attempts = 0
       FROM saved WHERE saved.order_id = j.order_id`, [JSON.stringify(offers), this.ctx.config.OFFER_TTL_SECONDS],
    );
    await this.recordEvents(tx, offers.map((o) => ({
      orderId: o.order_id, type: 'OFFERED', data: { offer_id: o.id, rider_id: o.rider_id, distance_m: o.distance_m },
    })));
  }

  /** Orders nobody could take are never dropped: they retry, start a new round, or park. */
  private async reschedule(
    tx: Tx, unmatched: { job: Job }[], waiting: WaitingOrder[], riders: Candidate[],
  ) {
    const orderById = new Map(waiting.map((w) => [w.id, w]));
    const updates = unmatched.map(({ job }) => {
      // Nobody left to ask within the radius: begin a new round, which searches wider and may ask again.
      const order = orderById.get(job.order_id)!;
      const exhausted = riders.every((r) =>
        order.excluded.has(r.id) || distanceMeters(r.at, order.pickup) > order.radiusMeters);
      return {
        order_id: job.order_id,
        state: job.age_seconds > PARK_AFTER_SECONDS ? 'PARKED' : 'WAITING',
        delay: RETRY_SECONDS[Math.min(job.attempts, RETRY_SECONDS.length - 1)]!,
        attempts: job.attempts + 1,
        round: exhausted ? job.round + 1 : job.round,
      };
    });
    if (updates.length === 0) return;
    await tx.query(
      `UPDATE dispatch_jobs j SET state = x.state, attempts = x.attempts, round = x.round,
              run_at = CASE WHEN x.state = 'PARKED' THEN 'infinity' ELSE clock_timestamp() + make_interval(secs => x.delay) END
       FROM jsonb_to_recordset($1::jsonb) AS x(order_id text, state text, delay float8, attempts int, round int)
       WHERE j.order_id = x.order_id`, [JSON.stringify(updates)],
    );
  }

  private async recordEvents(tx: Tx, events: { orderId: string; type: string; data: object }[]) {
    await tx.query(
      `INSERT INTO order_events (order_id, type, actor, data)
       SELECT order_id, type, 'dispatcher', data FROM jsonb_to_recordset($1::jsonb) AS x(order_id text, type text, data jsonb)`,
      [JSON.stringify(events.map((e) => ({ order_id: e.orderId, type: e.type, data: e.data })))],
    );
  }
}
