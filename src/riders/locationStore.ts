import type { Redis } from 'ioredis';
import { channels } from '../redis.js';
import type { Point } from '../shared/geo.js';

export interface RiderPosition extends Point {
  /** Milliseconds since epoch. */
  at: number;
}
export interface NearbyRider extends Point {
  id: string;
  distanceMeters: number;
  /** False if the rider was placed by a test hook and has not pinged yet. */
  confirmed: boolean;
}

const GEO = 'riders:geo';
const SEEN = 'riders:seen';
const UNCONFIRMED = 'riders:unconfirmed';
const lastKey = (id: string) => `riders:last:${id}`;

/**
 * Live positions, in Redis only. A ping overwrites the previous one, so storage stays
 * constant per rider and Postgres never sees this traffic. Losing it is harmless:
 * riders ping every 5 seconds, so it rebuilds itself.
 */
export class LocationStore {
  constructor(private redis: Redis, private offlineSeconds: number) {}

  /** Records a ping in one round trip. Returns true if the rider just came online. */
  async ping(riderId: string, p: Point, confirmed = true): Promise<boolean> {
    const at = Date.now();
    const position: RiderPosition = { lat: p.lat, lng: p.lng, at };
    const results = await this.redis.pipeline()
      .zadd(SEEN, at, riderId)
      .geoadd(GEO, p.lng, p.lat, riderId)
      .set(lastKey(riderId), JSON.stringify(position), 'EX', 86_400)
      [confirmed ? 'srem' : 'sadd'](UNCONFIRMED, riderId)
      .publish(channels.rider(riderId), JSON.stringify(position))
      .exec();
    for (const [err] of results ?? []) if (err) throw err;
    return results?.[0]?.[1] === 1;
  }

  /** Online riders within the radius, nearest first. */
  async nearby(center: Point, radiusMeters: number, limit?: number): Promise<NearbyRider[]> {
    const args: (string | number)[] = [
      'FROMLONLAT', center.lng, center.lat, 'BYRADIUS', radiusMeters, 'm', 'ASC',
      ...(limit ? ['COUNT', limit] : []), 'WITHCOORD', 'WITHDIST',
    ];
    const found = (await this.redis.call('GEOSEARCH', GEO, ...args)) as [string, string, [string, string]][];
    if (found.length === 0) return [];
    const ids = found.map(([id]) => id);
    const [seen, unconfirmed] = await Promise.all([
      this.redis.zmscore(SEEN, ...ids),
      this.redis.smismember(UNCONFIRMED, ...ids),
    ]);
    const cutoff = Date.now() - this.offlineSeconds * 1000;
    return found.flatMap(([id, distance, [lng, lat]], i) =>
      Number(seen[i] ?? 0) < cutoff
        ? []
        : [{ id, distanceMeters: Number(distance), lat: Number(lat), lng: Number(lng), confirmed: !unconfirmed[i] }]);
  }

  /** Last known position, even if the rider has since gone offline. */
  async last(riderId: string): Promise<(RiderPosition & { online: boolean }) | null> {
    const raw = await this.redis.get(lastKey(riderId));
    if (!raw) return null;
    const position = JSON.parse(raw) as RiderPosition;
    return { ...position, online: Date.now() - position.at <= this.offlineSeconds * 1000 };
  }

  /** Removes silent riders from the live index, so their next ping counts as coming online. */
  async sweepOffline(): Promise<string[]> {
    const cutoff = Date.now() - this.offlineSeconds * 1000;
    const stale = await this.redis.zrangebyscore(SEEN, 0, cutoff, 'LIMIT', 0, 500);
    if (stale.length > 0) {
      await this.redis.pipeline().zrem(SEEN, ...stale).zrem(GEO, ...stale).srem(UNCONFIRMED, ...stale).exec();
    }
    return stale;
  }

  onlineCount = () => this.redis.zcount(SEEN, Date.now() - this.offlineSeconds * 1000, '+inf');
}
