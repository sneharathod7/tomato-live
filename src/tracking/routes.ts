import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireRole } from '../auth/guard.js';
import type { Ctx } from '../context.js';
import { getOrderFor } from '../orders/service.js';
import { isFinal } from '../orders/stateMachine.js';
import { channels } from '../redis.js';
import type { RiderPosition } from '../riders/locationStore.js';
import { bearer } from '../shared/schemas.js';
import { buildView, loadTrackingState, type TrackingState } from './view.js';

const REFRESH_MS = 15_000;

/** Browsers' EventSource cannot send headers, so this route also accepts ?access_token=. */
async function tokenFromQuery(req: FastifyRequest): Promise<void> {
  const token = (req.query as { access_token?: string }).access_token;
  if (token && !req.headers.authorization) req.headers.authorization = `Bearer ${token}`;
}

/**
 * One customer's live view of one order. Two things can change it:
 *  - the order itself (status, rider): re-read from Postgres, the source of truth;
 *  - a rider ping: recompute the ETA in memory, with no database work.
 * It also refreshes every 15 seconds, so a lost pub/sub message heals itself.
 */
class TrackingSession {
  private state!: TrackingState;
  private position: (RiderPosition & { online?: boolean }) | null = null;
  private followed: string | null = null;
  private stops: (() => void)[] = [];
  private stopFollowing: () => void = () => undefined;
  private busy = false;
  private again = false;
  private closed = false;
  private sequence = 0;
  private lastStatus: string | null = null;

  constructor(private ctx: Ctx, private orderId: string, private write: (chunk: string) => void, private end: () => void) {}

  async open(): Promise<void> {
    // Subscribe before the first read, so nothing can slip through between the two.
    this.stops.push(await this.ctx.bus.subscribe(channels.order(this.orderId), () => void this.refresh()));
    const timer = setInterval(() => void this.refresh(), REFRESH_MS);
    this.stops.push(() => clearInterval(timer));
    await this.refresh();
    if (this.closed) this.close(); // the customer left while we were still opening
  }

  close(): void {
    this.closed = true;
    this.stopFollowing();
    for (const stop of this.stops.splice(0)) stop();
  }

  /** Runs one read at a time; changes that arrive meanwhile trigger exactly one more. */
  private async refresh(): Promise<void> {
    if (this.busy) {
      this.again = true;
      return;
    }
    this.busy = true;
    try {
      do {
        this.again = false;
        this.state = await loadTrackingState(this.ctx, this.orderId);
        await this.followRider(this.state.riderId);
        this.send(this.state.status === this.lastStatus ? 'update' : 'status');
        this.lastStatus = this.state.status;
      } while (this.again && !this.closed);
    } catch (err) {
      this.ctx.log.warn({ err, orderId: this.orderId }, 'tracking refresh failed');
    } finally {
      this.busy = false;
    }
    if (this.state && isFinal(this.state.status) && !this.closed) {
      this.close();
      this.end();
    }
  }

  private async followRider(riderId: string | null): Promise<void> {
    if (riderId === this.followed) return;
    this.stopFollowing();
    this.stopFollowing = () => undefined;
    this.followed = riderId;
    this.position = null;
    if (!riderId) return;
    const stop = await this.ctx.bus.subscribe(channels.rider(riderId), (message) => {
      const event = JSON.parse(message) as RiderPosition | { changed: string };
      if ('changed' in event) {
        // Another order on this rider's route changed, so our ETA did too.
        if (event.changed !== this.orderId) void this.refresh();
        return;
      }
      this.position = event;
      if (!this.busy) this.send('location');
    });
    if (this.closed) return stop();
    this.stopFollowing = stop;
    this.position ??= await this.ctx.locations.last(riderId).catch(() => null);
  }

  private send(type: 'status' | 'location' | 'update'): void {
    if (this.closed) return;
    const view = { type, ...buildView(this.state, this.position) };
    this.write(`id: ${++this.sequence}\nevent: ${type}\ndata: ${JSON.stringify(view)}\n\n`);
  }
}

export async function trackingRoutes(app: FastifyInstance, ctx: Ctx): Promise<void> {
  const open = new Set<() => void>();
  app.addHook('preClose', async () => { for (const end of open) end(); });

  app.withTypeProvider<ZodTypeProvider>().get('/api/orders/:id/track', {
    onRequest: [tokenFromQuery, requireRole()],
    schema: {
      tags: ['Tracking'], security: bearer,
      summary: 'Live order status, rider position and ETA (Server-Sent Events)',
      description:
        'Events: `status` (first event, and on every status change), `location` (each rider ping) and `update` ' +
        '(periodic refresh). Every event carries the complete view: order_id, status, rider {id, lat, lng}, ' +
        'eta_seconds, eta_at, promised_at, late. The stream closes once the order is delivered or cancelled. ' +
        'Browsers may pass the token as `?access_token=`.',
      params: z.object({ id: z.string() }),
      querystring: z.object({ access_token: z.string().optional() }),
    },
  }, async (req, reply) => {
    await getOrderFor(ctx, req.params.id, req.actor); // 403 and 404 are normal JSON errors
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*',
    });
    const end = () => reply.raw.end();
    const session = new TrackingSession(ctx, req.params.id, (chunk) => reply.raw.write(chunk), end);
    open.add(end);
    reply.raw.on('close', () => {
      session.close();
      open.delete(end);
    });
    reply.raw.write('retry: 2000\n\n');
    await session.open();
  });
}
