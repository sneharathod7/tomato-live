import { describe, expect, it } from 'vitest';
import { minCostAssignment } from '../src/dispatch/hungarian.js';
import { matchOrders, type Candidate, type WaitingOrder } from '../src/dispatch/matcher.js';
import { surgeAt } from '../src/dispatch/surge.js';
import { STATUSES, isLegal } from '../src/orders/stateMachine.js';
import { sign, verifySignature } from '../src/payments/signature.js';
import { distanceMeters, offsetPoint } from '../src/shared/geo.js';
import { planRoute } from '../src/shared/route.js';
import { isGrounded } from '../src/support/grounding.js';

const HUB = { lat: 12.97, lng: 77.59 };
const at = (north: number, east: number) => offsetPoint(HUB, north, east);
const order = (id: string, o: Partial<WaitingOrder> = {}): WaitingOrder => ({
  id, pickup: HUB, drop: at(2000, 0), waitedSeconds: 0, radiusMeters: 5000, fleet: null, excluded: new Set(), ...o,
});
const rider = (id: string, position = HUB, o: Partial<Candidate> = {}): Candidate => ({
  id, at: position, freeSlots: 2, confirmed: true, fleet: null, orders: [], ...o,
});

describe('state machine', () => {
  it('allows exactly the transitions in the brief', () => {
    const legal = STATUSES.flatMap((a) => STATUSES.filter((b) => isLegal(a, b)).map((b) => `${a}>${b}`));
    expect(legal.sort()).toEqual([
      'ACCEPTED>CANCELLED', 'ACCEPTED>READY', 'PICKED_UP>DELIVERED', 'PLACED>ACCEPTED',
      'PLACED>CANCELLED', 'READY>CANCELLED', 'READY>PICKED_UP',
    ]);
  });
});

describe('minimum-cost assignment', () => {
  it('matches brute force on random tables', () => {
    const permutations = (n: number, k: number): number[][] =>
      k === 0 ? [[]] : permutations(n, k - 1).flatMap((p) => [...Array(n).keys()].filter((c) => !p.includes(c)).map((c) => [...p, c]));
    for (let run = 0; run < 200; run++) {
      const rows = 1 + (run % 4);
      const columns = rows + (run % 3);
      const cost = Array.from({ length: rows }, () => Array.from({ length: columns }, () => Math.floor(Math.random() * 100) - 20));
      const total = (p: number[]) => p.reduce((sum, c, r) => sum + cost[r]![c]!, 0);
      const found = minCostAssignment(cost);
      expect(new Set(found).size).toBe(rows);
      expect(total(found)).toBe(Math.min(...permutations(columns, rows).map(total)));
    }
  });
});

describe('matching', () => {
  it('gives a lone order to the nearest rider', () => {
    const [m] = matchOrders([order('o1')], [rider('far', at(900, 0)), rider('near', at(0, 200)), rider('mid', at(500, 0))]);
    expect(m!.riderId).toBe('near');
  });

  it('beats greedy when two orders compete for one good rider', () => {
    // A sits between both kitchens. Greedy gives A to order 1 and sends B a long way for order 2.
    const orders = [order('o1', { pickup: at(0, 0), drop: at(0, -500) }), order('o2', { pickup: at(0, 1000), drop: at(0, 1500) })];
    const riders = [rider('A', at(0, 400), { freeSlots: 1 }), rider('B', at(0, -500), { freeSlots: 1 })];
    const pairs = Object.fromEntries(matchOrders(orders, riders).map((m) => [m.orderId, m.riderId]));
    expect(pairs).toEqual({ o1: 'B', o2: 'A' });
  });

  it('skips riders outside the radius, without a free slot, or already asked', () => {
    const riders = [rider('far', at(9000, 0)), rider('full', HUB, { freeSlots: 0 }), rider('asked')];
    expect(matchOrders([order('o1', { excluded: new Set(['asked']) })], riders)).toEqual([]);
  });

  it('batches two orders from one kitchen going the same way', () => {
    const matches = matchOrders([order('o1'), order('o2', { drop: at(2200, 100) })], [rider('r1', at(100, 0)), rider('r2', at(0, 300))]);
    expect(matches.map((m) => m.riderId)).toEqual(['r1', 'r1']);
    expect(matches.every((m) => m.batched)).toBe(true);
  });

  it('does not batch orders going opposite ways, or onto a rider with one slot', () => {
    const riders = [rider('r1', at(100, 0)), rider('r2', at(0, 300))];
    const apart = matchOrders([order('o1', { drop: at(3000, 0) }), order('o2', { drop: at(-3000, 0) })], riders);
    expect(new Set(apart.map((m) => m.riderId)).size).toBe(2);
    const small = riders.map((r) => ({ ...r, freeSlots: 1 }));
    expect(new Set(matchOrders([order('o1'), order('o2')], small).map((m) => m.riderId)).size).toBe(2);
  });

  it('serves the longest-waiting order first when riders are scarce', () => {
    const orders = [order('new'), order('old', { drop: at(-2000, 0), waitedSeconds: 900 })];
    expect(matchOrders(orders, [rider('r1', HUB, { freeSlots: 1 })]).map((m) => m.orderId)).toEqual(['old']);
  });

  it('prefers riders with a real ping over provisional test positions', () => {
    const [m] = matchOrders([order('o1')], [rider('provisional', HUB, { confirmed: false }), rider('real', at(1500, 0))]);
    expect(m!.riderId).toBe('real');
  });
});

describe('route and surge', () => {
  it('always collects before it delivers, and later stops take longer', () => {
    const route = planRoute(HUB, [
      { id: 'a', pickup: at(500, 0), drop: at(1500, 0), pickedUp: false },
      { id: 'b', pickup: at(600, 0), drop: at(1600, 0), pickedUp: false },
    ]);
    for (const id of ['a', 'b']) expect(route.pickedUpIn.get(id)!).toBeLessThan(route.deliveredIn.get(id)!);
    expect(route.stops).toHaveLength(4);
  });

  it('measures distance correctly', () => {
    expect(distanceMeters(HUB, at(1000, 0))).toBeCloseTo(1000, -1);
  });

  it('is 1 with enough riders, rises with demand, and is capped', () => {
    expect(surgeAt(HUB, [HUB], [{ at: HUB, slots: 4 }])).toBe(1);
    expect(surgeAt(HUB, [HUB, HUB, HUB, HUB], [{ at: HUB, slots: 2 }])).toBe(2);
    expect(surgeAt(HUB, Array(50).fill(HUB), [])).toBe(2.5);
  });
});

describe('webhook signature', () => {
  const body = '{"id":"evt_1"}';
  const check = (header: string | undefined, raw = body) => () => verifySignature('secret', header, Buffer.from(raw), 300);
  it('accepts a correct signature', () => expect(check(sign('secret', body))).not.toThrow());
  it.each([
    ['a wrong secret', sign('other', body)],
    ['a missing header', undefined],
    ['a malformed header', 't=1,v1=zz'],
    ['an old timestamp', sign('secret', body, Math.floor(Date.now() / 1000) - 400)],
    ['a refreshed timestamp', sign('secret', body, 1000).replace('t=1000', `t=${Math.floor(Date.now() / 1000)}`)],
  ])('rejects %s', (_name, header) => expect(check(header)).toThrow());
  it('rejects a changed body', () => expect(check(sign('secret', body), '{"id":"evt_2"}')).toThrow());
});

describe('grounding check', () => {
  const facts = [{ status: 'ACCEPTED', eta_minutes: 24 }];
  it.each([
    ['The kitchen is preparing it. About 24 minutes to go.', true],
    ['It should arrive in 10 minutes.', false],
    ['Your order has been delivered!', false],
    ['Your order has not been delivered yet.', true],
    ['It is out for delivery.', false],
    ['We will tell you once it has been picked up.', true],
    ['', false],
  ])('%s -> %s', (reply, expected) => expect(isGrounded(reply, 'ACCEPTED', facts)).toBe(expected));
});
