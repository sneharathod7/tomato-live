import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Role } from '../auth/guard.js';
import type { Ctx } from '../context.js';
import { withTx } from '../db.js';
import { channels } from '../redis.js';
import { offsetPoint, type Point } from '../shared/geo.js';
import { newId } from '../shared/ids.js';
import { DEFAULT_MENU } from '../shared/menu.js';
import { PointInput } from '../shared/schemas.js';

const BENGALURU = { lat: 12.9716, lng: 77.5946 };
const count = z.int().min(0).max(500).default(0);

/** A random point within `meters` of the centre, spread evenly over the area. */
function scatter(center: Point, meters: number): Point {
  const angle = Math.random() * 2 * Math.PI;
  const distance = Math.sqrt(Math.random()) * meters;
  return offsetPoint(center, Math.cos(angle) * distance, Math.sin(angle) * distance);
}

/** Test hook from the brief. Registered only when ENABLE_EVAL_HOOKS=true. It never creates admins. */
export async function evaluationRoutes(app: FastifyInstance, ctx: Ctx): Promise<void> {
  app.withTypeProvider<ZodTypeProvider>().post('/api/eval/actors', {
    config: { limit: { max: 120, windowSeconds: 60 } },
    schema: {
      tags: ['Test hooks'],
      summary: 'Create riders, restaurants and customers for a test run',
      description: 'Restaurants are placed within 1 km of `near`. Riders get a provisional position until their first ping.',
      body: z.object({
        riders: count, restaurants: count, customers: count,
        near: PointInput.default(BENGALURU),
        rider_capacity: z.int().min(1).max(10).default(2),
      }),
    },
  }, async (req) => {
    const { near, rider_capacity: capacity } = req.body;
    const fleet = randomUUID();
    const ids = (n: number, prefix: 'rdr' | 'rst' | 'cus') => Array.from({ length: n }, () => newId(prefix));
    const riders = ids(req.body.riders, 'rdr');
    const restaurants = ids(req.body.restaurants, 'rst').map((id) => ({ id, ...scatter(near, 1000) }));
    const customers = ids(req.body.customers, 'cus');

    await withTx(ctx.db, async (tx) => {
      const addUsers = (list: string[], role: Role, name: string) =>
        tx.query(`INSERT INTO users (id, role, name) SELECT id, $2, $3 || n FROM unnest($1::text[]) WITH ORDINALITY AS u(id, n)`,
          [list, role, name]);
      await addUsers(riders, 'rider', 'Test Rider ');
      await addUsers(restaurants.map((r) => r.id), 'restaurant', 'Test Kitchen ');
      await addUsers(customers, 'customer', 'Test Customer ');
      await tx.query('INSERT INTO riders (id, capacity, fleet) SELECT id, $2, $3 FROM unnest($1::text[]) AS id', [riders, capacity, fleet]);
      await tx.query(
        `INSERT INTO restaurants (id, lat, lng, menu, open_menu, fleet)
         SELECT id, lat, lng, $2, true, $3 FROM jsonb_to_recordset($1::jsonb) AS x(id text, lat float8, lng float8)`,
        [JSON.stringify(restaurants), JSON.stringify(DEFAULT_MENU), fleet],
      );
    });
    await Promise.all(riders.map((id) => ctx.locations.ping(id, scatter(near, 2000), false)));
    if (riders.length > 0) await ctx.bus.publish(channels.dispatch);

    const token = (sub: string, role: Role) => app.jwt.sign({ sub, role });
    return {
      riders: riders.map((id) => ({ id, token: token(id, 'rider'), capacity })),
      restaurants: restaurants.map((r) => ({ id: r.id, token: token(r.id, 'restaurant'), lat: r.lat, lng: r.lng })),
      customers: customers.map((id) => ({ id, token: token(id, 'customer') })),
    };
  });
}
