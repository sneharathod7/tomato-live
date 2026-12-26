import type { Ctx } from './context.js';
import { hashPassword } from './auth/passwords.js';
import { withTx } from './db.js';
import { DEFAULT_MENU } from './shared/menu.js';

/** Public demo logins, listed in the README. They protect nothing but demo data. */
export const DEMO_PASSWORD = 'tomato-demo';
const DEMO = [
  { id: 'cus_demo', role: 'customer', name: 'Asha (demo customer)', email: 'customer@tomato.demo' },
  { id: 'rst_demo', role: 'restaurant', name: 'Tomato Kitchen', email: 'restaurant@tomato.demo' },
  { id: 'rdr_demo', role: 'rider', name: 'Ravi (demo rider)', email: 'rider@tomato.demo' },
  { id: 'adm_demo', role: 'admin', name: 'Ops (demo admin)', email: 'admin@tomato.demo' },
];

export async function seedDemoUsers(ctx: Ctx): Promise<void> {
  const { rowCount } = await ctx.db.query(`SELECT 1 FROM users WHERE id = 'adm_demo'`);
  if (rowCount) return;
  const hash = await hashPassword(DEMO_PASSWORD);
  await withTx(ctx.db, async (tx) => {
    for (const u of DEMO) {
      await tx.query(
        'INSERT INTO users (id, role, name, email, password_hash) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING',
        [u.id, u.role, u.name, u.email, hash],
      );
    }
    await tx.query(
      `INSERT INTO restaurants (id, lat, lng, prep_minutes, menu) VALUES ('rst_demo', 12.9716, 77.5946, 15, $1) ON CONFLICT DO NOTHING`,
      [JSON.stringify(DEFAULT_MENU)],
    );
    await tx.query(`INSERT INTO riders (id, capacity) VALUES ('rdr_demo', 2) ON CONFLICT DO NOTHING`);
  });
}
