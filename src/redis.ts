import { Redis } from 'ioredis';

export function createRedis(url: string, onError: (err: Error) => void): Redis {
  const redis = new Redis(url, { maxRetriesPerRequest: 2, enableReadyCheck: true });
  redis.on('error', onError);
  return redis;
}

type Handler = (message: string) => void;

/**
 * Redis pub/sub with one shared subscriber connection, however many customers are
 * watching. Works across processes, so the API and the worker can run separately.
 */
export class EventBus {
  private handlers = new Map<string, Set<Handler>>();
  private subscriber: Redis;

  constructor(private redis: Redis, onError: (err: Error) => void) {
    this.subscriber = redis.duplicate();
    this.subscriber.on('error', onError);
    this.subscriber.on('message', (channel: string, message: string) => {
      for (const handler of this.handlers.get(channel) ?? []) handler(message);
    });
  }

  /** Events are hints to re-read the truth, so a failed publish must not fail the request. */
  async publish(channel: string, payload: unknown = {}): Promise<void> {
    await this.redis.publish(channel, JSON.stringify(payload)).catch(() => undefined);
  }

  /** Returns a function that unsubscribes. */
  async subscribe(channel: string, handler: Handler): Promise<() => void> {
    let set = this.handlers.get(channel);
    if (!set) {
      set = new Set();
      this.handlers.set(channel, set);
    }
    set.add(handler);
    await this.subscriber.subscribe(channel);
    return () => {
      set.delete(handler);
      if (set.size === 0 && this.handlers.get(channel) === set) {
        this.handlers.delete(channel);
        void this.subscriber.unsubscribe(channel).catch(() => undefined);
      }
    };
  }

  close(): void {
    this.subscriber.disconnect();
  }
}

export const channels = {
  order: (id: string) => `order:${id}`,
  rider: (id: string) => `rider:${id}`,
  dispatch: 'dispatch:kick',
};
