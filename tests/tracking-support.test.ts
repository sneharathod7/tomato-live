import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { analyseDelay } from '../src/support/delay.js';
import type { OrderRow } from '../src/orders/types.js';
import { offsetPoint } from '../src/shared/geo.js';
import { Api, reset, startApp, until } from './helpers.js';

const HUB = { lat: 12.97, lng: 77.59 };
let app: App;
let api: Api;
let base: string;

// A stand-in for an OpenAI-compatible model. Each test decides what it says.
let modelReply: (body: { messages: { role: string; content: string }[] }) => object;
let model: Server;

beforeAll(async () => {
  model = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d)).on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: modelReply(JSON.parse(raw)) }] }));
    });
  }).listen(0);
  app = await startApp({
    LLM_BASE_URL: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`, LLM_API_KEY: 'test', LLM_MODEL: 'test',
  });
  api = new Api(app);
  await reset(app);
  await app.server.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.server.server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await app.server.close();
  model.close();
});

async function assignedOrder() {
  const { riders: [rider], restaurants: [kitchen], customers: [customer, stranger] } =
    await api.actors({ riders: 1, restaurants: 1, customers: 2, near: HUB });
  await api.ping(rider!, offsetPoint(kitchen!, 1500, 0));
  const order = await api.readyOrder(customer!, kitchen!);
  const [offer] = await api.waitForOffers(rider!);
  await api.accept(rider!, offer!.offer_id);
  return { rider: rider!, kitchen: kitchen!, customer: customer!, stranger: stranger!, order };
}

/** Collects events from a real HTTP stream. */
function listen(orderId: string, token: string) {
  const events: { type: string; status: string; eta_seconds: number; rider: { lat: number } | null }[] = [];
  const state = { closed: false };
  void fetch(`${base}/api/orders/${orderId}/track`, { headers: { authorization: `Bearer ${token}` } }).then(async (res) => {
    let buffer = '';
    for await (const chunk of res.body!) {
      buffer += Buffer.from(chunk).toString();
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop()!;
      for (const b of blocks) {
        const data = /^data: (.*)$/m.exec(b)?.[1];
        if (data) events.push(JSON.parse(data));
      }
    }
    state.closed = true;
  });
  return { events, state };
}

describe('live tracking', () => {
  it('streams rider movement with a falling ETA, each status, and closes on delivery', async () => {
    const { rider, kitchen, customer, order } = await assignedOrder();
    const { events, state } = listen(order.id, customer.token);
    await until(async () => events.length > 0);
    expect(events[0]).toMatchObject({ type: 'status', status: 'READY', rider: { id: rider.id } });

    // A ping that lands during a refresh is delivered inside an 'update' event, so look for the position itself.
    const etas: number[] = [];
    for (const metres of [1000, 500, 0]) {
      const spot = offsetPoint(kitchen, metres, 0);
      await api.ping(rider, spot);
      etas.push((await until(async () => events.find((e) => e.rider?.lat === spot.lat))).eta_seconds);
    }
    expect(etas[0]!).toBeGreaterThan(etas[1]!);
    expect(etas[1]!).toBeGreaterThan(etas[2]!);

    await api.status(rider, order.id, 'PICKED_UP');
    await until(async () => events.some((e) => e.status === 'PICKED_UP'));
    await api.status(rider, order.id, 'DELIVERED');
    await until(async () => state.closed);
    expect(events.at(-1)).toMatchObject({ type: 'status', status: 'DELIVERED', eta_seconds: 0, rider: null });
    expect((app.ctx.bus as unknown as { handlers: Map<string, unknown> }).handlers.size).toBe(1); // only the dispatcher's
  });
});

describe('support', () => {
  const ask = (token: string, question: string, order_id?: string) => api.call('POST', '/api/support/ask', token, { question, order_id });
  const useTool = (name: string) => ({ role: 'assistant', content: null, tool_calls: [{ id: '1', type: 'function', function: { name, arguments: '{"order_id":"ord_someone_else"}' } }] });

  it('uses the model when its reply matches the facts', async () => {
    const { customer, order } = await assignedOrder();
    modelReply = ({ messages }) => {
      const tool = messages.find((m) => m.role === 'tool');
      if (!tool) return useTool('get_order_status');
      return { role: 'assistant', content: `Your rider is heading to the restaurant. About ${JSON.parse(tool.content).eta_minutes} minutes to go.` };
    };
    const { body } = await ask(customer.token, 'where is my order?');
    expect(body).toMatchObject({ source: 'llm', status: 'READY', order_id: order.id });
    expect(body.tool_calls[0].arguments.order_id).toBe(order.id); // not the id the model tried
  });

  it('throws away an invented status, an answer without tools, and survives an outage', async () => {
    const { customer } = await assignedOrder();
    const replies: (typeof modelReply)[] = [
      ({ messages }) => messages.some((m) => m.role === 'tool') ? { role: 'assistant', content: 'Your order has been delivered.' } : useTool('get_order_status'),
      () => ({ role: 'assistant', content: 'It is on the way!' }),
      () => { throw new Error('unused'); },
    ];
    for (const [i, reply] of replies.entries()) {
      modelReply = i === 2 ? () => ({}) : reply;
      const { body } = await ask(customer.token, 'where is my order?');
      expect(body.source).toBe('rules');
      expect(body.answer).toContain('a rider is on the way to collect it');
    }
  });

  it('explains a late order from its timestamps', async () => {
    const { customer, order } = await assignedOrder();
    modelReply = () => ({});
    expect((await ask(customer.token, 'why is it late?', order.id)).body.answer).toContain('not running late');
    await app.ctx.db.query(
      `UPDATE orders SET promised_at = now() - interval '10 min', created_at = created_at - interval '50 min', paid_at = paid_at - interval '50 min',
              accepted_at = accepted_at - interval '50 min' WHERE id = $1`, [order.id]);
    const { body } = await ask(customer.token, 'why is it late?', order.id);
    expect(body.delay).toMatchObject({ is_late: true, primary_reason: 'KITCHEN_DELAY' });
    expect(body.answer).toContain('kitchen needed more time');
    const ops = await api.call('GET', '/api/ops/delays', await api.admin());
    expect(ops.body.by_reason).toMatchObject({ KITCHEN_DELAY: 1 });
  });

  it('will not discuss someone else\'s order', async () => {
    const { stranger, order } = await assignedOrder();
    modelReply = () => ({});
    expect((await ask(stranger.token, `where is ${order.id}?`)).status).toBe(404);
    expect((await ask(stranger.token, 'where is my order?')).body).toMatchObject({ order_id: null, status: null });
  });
});

describe('delay classification', () => {
  const T0 = new Date('2026-12-27T12:00:00Z');
  const min = (m: number) => new Date(T0.getTime() + m * 60_000);
  const base = { created_at: T0, paid_at: min(0.5), promised_at: min(40), drop_lat: 12.98, drop_lng: 77.6, expected_pickup_secs: 300 } as OrderRow;
  const run = (o: Partial<OrderRow>, now: Date) => analyseDelay({ order: { ...base, ...o } as OrderRow, prepMinutes: 15, restaurant: HUB, etaSeconds: 600, now });

  it.each([
    ['RESTAURANT_ACCEPT_DELAY', {}, min(45)],
    ['KITCHEN_DELAY', { accepted_at: min(1) }, min(45)],
    ['RIDER_SHORTAGE', { accepted_at: min(1), ready_at: min(15) }, min(45)],
    ['RIDER_PICKUP_DELAY', { accepted_at: min(1), ready_at: min(15), assigned_at: min(15.5) }, min(45)],
    ['TRANSIT_DELAY', { accepted_at: min(1), ready_at: min(15), assigned_at: min(15.5), picked_up_at: min(20) }, min(60)],
  ])('%s', (reason, order, now) => expect(run(order as Partial<OrderRow>, now).primary_reason).toBe(reason));

  it('gives no reason when the order is on time', () => {
    expect(run({ accepted_at: min(1) }, min(5))).toMatchObject({ is_late: false, primary_reason: null });
  });
});
