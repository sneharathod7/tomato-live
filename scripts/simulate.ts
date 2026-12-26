/**
 * Dinner-rush simulator. It talks to a running server only through its public API, the
 * way the real apps would, and checks the core promises from the outside.
 *
 *   npm run simulate                                          200 orders, 100 riders, 60 s
 *   npm run simulate -- --orders 300 --seconds 120            the brief's evaluation load
 *   npm run simulate -- --url https://your-app.onrender.com
 *
 * Needs ENABLE_EVAL_HOOKS=true and ENABLE_MOCK_PAYMENTS=true on the server.
 * Exits with code 1 if any promise is broken or any order is left undelivered.
 */
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { distanceMeters, offsetPoint, type Point } from '../src/shared/geo.js';

const { values: args } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:3000' },
    orders: { type: 'string', default: '200' },
    riders: { type: 'string', default: '100' },
    seconds: { type: 'string', default: '60' },
    capacity: { type: 'string', default: '2' },
    /** Riders move this many times faster than real life, so a run takes minutes. */
    speedup: { type: 'string', default: '30' },
    /** Share of offers riders ignore, to exercise the 30 second timeout. */
    ignore: { type: 'string', default: '0.05' },
    watchers: { type: 'string', default: '20' },
  },
});
const ORDERS = Number(args.orders);
const RIDERS = Number(args.riders);
const SECONDS = Number(args.seconds);
const CAPACITY = Number(args.capacity);
const IGNORE = Number(args.ignore);
const METERS_PER_TICK = 6 * Number(args.speedup) * 0.5;
const CENTER = { lat: 12.9716, lng: 77.5946 };

interface Person { id: string; token: string }
type Kitchen = Person & Point;
interface Trip { orderId: string; pickup: Point; drop: Point; pickedUp: boolean }
interface Rider extends Person { at: Point; trips: Trip[]; ignored: Set<string>; answered: Set<string> }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const problems: string[] = [];
const latencies: number[] = [];
let requests = 0;
let serverErrors = 0;

async function call<T>(method: string, path: string, token?: string, body?: object, headers = {}): Promise<{ status: number; body: T }> {
  const started = performance.now();
  requests++;
  const res = await fetch(args.url + path, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = (await res.json()) as T;
  latencies.push(performance.now() - started);
  if (res.status >= 500) serverErrors++;
  return { status: res.status, body: json };
}

/** Retries network failures, as a phone app would. */
async function must<T>(...request: Parameters<typeof call>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const res = await call<T>(...request).catch(() => null);
    if (res && res.status < 300) return res.body;
    if (attempt === 5) throw new Error(`${request[0]} ${request[1]} failed: ${JSON.stringify(res?.body)}`);
    await sleep(300 * attempt);
  }
}

const scatter = (p: Point, m: number) => offsetPoint(p, (Math.random() - 0.5) * 2 * m, (Math.random() - 0.5) * 2 * m);
function step(from: Point, to: Point): Point {
  const left = distanceMeters(from, to);
  const f = left <= METERS_PER_TICK ? 1 : METERS_PER_TICK / left;
  return { lat: from.lat + (to.lat - from.lat) * f, lng: from.lng + (to.lng - from.lng) * f };
}

const readyAt = new Map<string, number>();
const assignedTo = new Map<string, string>();
const waits: number[] = [];
let delivered = 0;
let placed = 0;

async function runOrder(customer: Person, kitchen: Kitchen): Promise<string> {
  const drop = scatter(kitchen, 2500);
  const key = randomUUID();
  const place = () => must<{ id: string }>('POST', '/api/orders', customer.token,
    { restaurant_id: kitchen.id, items: [{ name: 'Thali', quantity: 1, price: 180 }], drop }, { 'idempotency-key': key });
  // Every tenth customer double-taps the button.
  const [order, twin] = await Promise.all([place(), Math.random() < 0.1 ? place() : null]);
  if (twin && twin.id !== order.id) problems.push(`duplicate order for one idempotency key: ${order.id}, ${twin.id}`);
  placed++;
  await must('POST', '/api/payments/mock/pay', customer.token, { order_id: order.id });
  await must('POST', `/api/orders/${order.id}/status`, kitchen.token, { status: 'ACCEPTED' });
  await sleep(500 + Math.random() * 3000);
  readyAt.set(order.id, Date.now());
  await must('POST', `/api/orders/${order.id}/status`, kitchen.token, { status: 'READY' });
  return order.id;
}

async function answerOffers(rider: Rider): Promise<void> {
  const { offers } = await must<{ offers: { offer_id: string; order_id: string; pickup: Point; drop: Point }[] }>(
    'GET', `/api/riders/${rider.id}/offers`, rider.token);
  for (const offer of offers) {
    if (rider.ignored.has(offer.offer_id) || rider.answered.has(offer.offer_id)) continue;
    if (Math.random() < IGNORE) {
      rider.ignored.add(offer.offer_id);
      continue;
    }
    rider.answered.add(offer.offer_id);
    const res = await call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider.token);
    if (res.status !== 200) continue;
    const other = assignedTo.get(offer.order_id);
    if (other) problems.push(`order ${offer.order_id} accepted by both ${other} and ${rider.id}`);
    assignedTo.set(offer.order_id, rider.id);
    waits.push((Date.now() - readyAt.get(offer.order_id)!) / 1000);
    rider.trips.push({ orderId: offer.order_id, pickup: offer.pickup, drop: offer.drop, pickedUp: false });
    if (rider.trips.length > CAPACITY) problems.push(`rider ${rider.id} is carrying ${rider.trips.length} orders`);
  }
}

let running = true;
async function ride(rider: Rider): Promise<void> {
  await sleep(Math.random() * 1000); // riders are not synchronised
  let lastPing = 0;
  while (running) {
    if (Date.now() - lastPing > 5000) {
      lastPing = Date.now();
      await must('POST', `/api/riders/${rider.id}/location`, rider.token, rider.at);
    }
    await answerOffers(rider);
    // Collect everything first, then deliver.
    const next = rider.trips.find((t) => !t.pickedUp) ?? rider.trips[0];
    if (!next) {
      rider.at = step(rider.at, scatter(rider.at, 200));
    } else {
      const goal = next.pickedUp ? next.drop : next.pickup;
      rider.at = step(rider.at, goal);
      if (distanceMeters(rider.at, goal) < 5) {
        await must('POST', `/api/orders/${next.orderId}/status`, rider.token, { status: next.pickedUp ? 'DELIVERED' : 'PICKED_UP' });
        if (next.pickedUp) {
          rider.trips.splice(rider.trips.indexOf(next), 1);
          delivered++;
        }
        next.pickedUp = true;
      }
    }
    await sleep(500);
  }
}

const streams = { opened: 0, events: 0, finished: 0 };
async function watch(orderId: string, customer: Person): Promise<void> {
  const res = await fetch(`${args.url}/api/orders/${orderId}/track`, { headers: { authorization: `Bearer ${customer.token}` } });
  streams.opened++;
  let last = '';
  for await (const chunk of res.body!) {
    last = Buffer.from(chunk).toString();
    streams.events += last.match(/^data: /gm)?.length ?? 0;
  }
  if (last.includes('"status":"DELIVERED"')) streams.finished++;
}

const percentile = (list: number[], p: number) =>
  list.length === 0 ? NaN : [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * p))]!;

console.log(`${ORDERS} orders and ${RIDERS} riders over ${SECONDS}s against ${args.url}`);
const actors = await must<{ riders: Person[]; restaurants: Kitchen[]; customers: Person[] }>(
  'POST', '/api/eval/actors', undefined, { riders: RIDERS, restaurants: 12, customers: 40, near: CENTER, rider_capacity: CAPACITY });
const riders: Rider[] = actors.riders.map((r) => ({ ...r, at: scatter(CENTER, 2500), trips: [], ignored: new Set(), answered: new Set() }));
const riding = riders.map((r) => ride(r).catch((err: Error) => problems.push(`rider stopped: ${err.message}`)));

const watching: Promise<void>[] = [];
const ordering = Array.from({ length: ORDERS }, async (_, i) => {
  await sleep((i / ORDERS) * SECONDS * 1000);
  const customer = actors.customers[i % actors.customers.length]!;
  const id = await runOrder(customer, actors.restaurants[i % actors.restaurants.length]!);
  if (i < Number(args.watchers)) watching.push(watch(id, customer).catch((err: Error) => { problems.push(`stream failed: ${err.message}`); }));
}).map((p) => p.catch((err: Error) => { problems.push(err.message); }));

const started = Date.now();
const progress = setInterval(() => console.log(
  `  ${String(Math.round((Date.now() - started) / 1000)).padStart(4)}s  placed ${placed}  assigned ${assignedTo.size}  delivered ${delivered}`), 10_000);
await Promise.all(ordering);
const deadline = Date.now() + 180_000;
while (delivered < ORDERS && Date.now() < deadline) await sleep(250);
running = false;
clearInterval(progress);
await Promise.all(riding);
await Promise.race([Promise.all(watching), sleep(5000)]);
if (delivered < ORDERS) problems.push(`${ORDERS - delivered} orders were not delivered`);

// Ask the server to audit itself, if the demo admin exists there.
const login = await call<{ token?: string }>('POST', '/api/auth/login', undefined, { email: 'admin@tomato.demo', password: 'tomato-demo' });
const audit = login.body.token
  ? (await call<{ healthy: boolean; violations: object }>('GET', '/api/ops/invariants', login.body.token)).body : null;
if (audit && !audit.healthy) problems.push(`server self-audit failed: ${JSON.stringify(audit.violations)}`);

console.table({
  'orders delivered': `${delivered} / ${ORDERS}`,
  'double assignments': problems.filter((p) => p.includes('accepted by both')).length,
  'capacity breaches': problems.filter((p) => p.includes('is carrying')).length,
  'ready to accepted, p50 / p95': `${percentile(waits, 0.5).toFixed(1)}s / ${percentile(waits, 0.95).toFixed(1)}s`,
  'API latency, p50 / p95 / p99': [0.5, 0.95, 0.99].map((p) => `${percentile(latencies, p).toFixed(0)}ms`).join(' / '),
  'requests (server errors)': `${requests} (${serverErrors})`,
  'live streams finished / opened': `${streams.finished} / ${streams.opened}, ${streams.events} events`,
  'server self-audit': audit ? (audit.healthy ? 'healthy' : 'FAILED') : 'skipped',
});
for (const problem of problems.slice(0, 20)) console.error(`PROBLEM: ${problem}`);
process.exit(problems.length > 0 ? 1 : 0);
