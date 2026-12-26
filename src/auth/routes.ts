import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../context.js';
import { withTx } from '../db.js';
import { AppError, badRequest, conflict } from '../shared/errors.js';
import { newId } from '../shared/ids.js';
import { DEFAULT_MENU } from '../shared/menu.js';
import { bearer, errorResponses, PointInput } from '../shared/schemas.js';
import { requireRole, type Role } from './guard.js';
import { hashPassword, verifyPassword } from './passwords.js';

const Session = z.object({
  token: z.string(),
  user: z.object({ id: z.string(), role: z.string(), name: z.string() }),
});

// Compared against when the email is unknown, so timing does not reveal which emails exist.
const DUMMY_HASH = hashPassword('no-such-user');

export async function authRoutes(app: FastifyInstance, ctx: Ctx): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.post('/api/auth/register', {
    config: { limit: { max: 20, windowSeconds: 60 } },
    schema: {
      tags: ['Auth'],
      summary: 'Create a customer, restaurant or rider account',
      description: 'Admin accounts cannot be created here. Restaurants must send a location.',
      body: z.object({
        role: z.enum(['customer', 'restaurant', 'rider']),
        name: z.string().trim().min(1).max(100),
        email: z.email().toLowerCase(),
        password: z.string().min(8).max(200),
        location: PointInput.optional(),
        capacity: z.int().min(1).max(10).default(2),
      }),
      response: { 201: Session, ...errorResponses(400, 409, 429) },
    },
  }, async (req, reply) => {
    const { role, name, email, password, location, capacity } = req.body;
    if (role === 'restaurant' && !location) {
      throw badRequest('LOCATION_REQUIRED', 'A restaurant needs a location');
    }
    const id = newId(({ customer: 'cus', restaurant: 'rst', rider: 'rdr' } as const)[role]);
    const hash = await hashPassword(password);
    await withTx(ctx.db, async (tx) => {
      const created = await tx.query(
        `INSERT INTO users (id, role, name, email, password_hash) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (email) DO NOTHING`,
        [id, role, name, email, hash],
      );
      if (created.rowCount === 0) throw conflict('EMAIL_TAKEN', 'This email is already registered');
      if (role === 'restaurant') {
        await tx.query('INSERT INTO restaurants (id, lat, lng, menu) VALUES ($1, $2, $3, $4)', [
          id, location!.lat, location!.lng, JSON.stringify(DEFAULT_MENU),
        ]);
      }
      if (role === 'rider') await tx.query('INSERT INTO riders (id, capacity) VALUES ($1, $2)', [id, capacity]);
    });
    return reply.code(201).send({ token: app.jwt.sign({ sub: id, role }), user: { id, role, name } });
  });

  r.post('/api/auth/login', {
    config: { limit: { max: 20, windowSeconds: 60 } },
    schema: {
      tags: ['Auth'],
      summary: 'Exchange email and password for a token',
      body: z.object({ email: z.email().toLowerCase(), password: z.string().min(1).max(200) }),
      response: { 200: Session, ...errorResponses(400, 401, 429) },
    },
  }, async (req) => {
    const { rows } = await ctx.db.query<{ id: string; role: Role; name: string; password_hash: string | null }>(
      'SELECT id, role, name, password_hash FROM users WHERE email = $1', [req.body.email],
    );
    const user = rows[0];
    const ok = await verifyPassword(req.body.password, user?.password_hash ?? (await DUMMY_HASH));
    if (!user || !ok) throw new AppError(401, 'BAD_CREDENTIALS', 'Wrong email or password');
    const { id, role, name } = user;
    return { token: app.jwt.sign({ sub: id, role }), user: { id, role, name } };
  });

  r.get('/api/auth/me', {
    onRequest: requireRole(),
    schema: { tags: ['Auth'], summary: 'Who this token belongs to', security: bearer },
  }, async (req) => req.actor);

  r.get('/api/restaurants', {
    schema: { tags: ['Orders'], summary: 'Restaurants and their menus (first 50)' },
  }, async () => {
    const { rows } = await ctx.db.query(
      `SELECT r.id, u.name, r.lat, r.lng, r.prep_minutes, r.menu
       FROM restaurants r JOIN users u ON u.id = r.id WHERE r.fleet IS NULL ORDER BY u.created_at LIMIT 50`,
    );
    return { restaurants: rows };
  });
}
