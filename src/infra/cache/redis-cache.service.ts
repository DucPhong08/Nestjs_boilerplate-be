import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { RedisClientType } from 'redis';
import type { CacheConfig } from '@/config/configuration';

const SCAN_BATCH = 500;

@Injectable()
export class RedisCacheService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisCacheService.name);
  private readonly cfg: CacheConfig;
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private client: RedisClientType | null = null;

  constructor(configService: ConfigService) {
    this.cfg = configService.getOrThrow<CacheConfig>('cache');
  }

  private get ready(): RedisClientType | null {
    return this.client?.isReady ? this.client : null;
  }

  private fullKey(key: string): string {
    return `${this.cfg.prefix}:${key}`;
  }

  async onModuleInit(): Promise<void> {
    const redis = this.cfg.redis;
    if (!redis?.host) {
      this.logger.log('Không cấu hình Redis, chạy không cache');
      return;
    }

    try {
      const { createClient } = await import('redis');
      this.client = createClient({
        socket: {
          host: redis.host,
          port: redis.port,
          reconnectStrategy: (retries: number) =>
            retries > 10
              ? new Error('Redis vượt quá 10 lần thử kết nối lại')
              : Math.min(retries * 200, 3000),
        },
        password: redis.password,
        database: redis.db,
      }) as RedisClientType;

      this.client.on('error', (err: Error) =>
        this.logger.warn(`Redis: ${err.message}`),
      );
      this.client.on('ready', () => this.logger.log('Redis sẵn sàng'));
      this.client.on('end', () => this.logger.warn('Redis đã ngắt kết nối'));

      await this.client.connect();
    } catch (err) {
      this.logger.warn(
        `Không kết nối được Redis, chạy không cache: ${(err as Error).message}`,
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (!this.client?.isOpen) return;
    try {
      await this.client.quit();
    } catch {
      this.client.destroy();
    }
  }

  private async run<T>(
    action: (client: RedisClientType) => Promise<T>,
    fallback: T,
  ): Promise<T> {
    const client = this.ready;
    if (!client) return fallback;
    try {
      return await action(client);
    } catch (err) {
      this.logger.warn(`Redis: ${(err as Error).message}`);
      return fallback;
    }
  }

  async ping(): Promise<'up' | 'disabled' | 'down'> {
    if (!this.cfg.redis?.host) return 'disabled';
    const pong = await this.run((client) => client.ping(), '');
    return pong === 'PONG' ? 'up' : 'down';
  }

  get<T>(key: string): Promise<T | null> {
    return this.run<T | null>(async (client) => {
      const raw = await client.get(this.fullKey(key));
      return raw ? (JSON.parse(raw) as T) : null;
    }, null);
  }

  async set<T>(key: string, value: T, ttl = this.cfg.ttl): Promise<void> {
    await this.run(async (client) => {
      await client.setEx(this.fullKey(key), ttl, JSON.stringify(value));
    }, undefined);
  }

  /**
   * Đọc cache kèm cơ chế chống Cache Stampede (single-flight):
   * - Nếu có sẵn trong Redis -> trả ngay.
   * - Nếu nhiều request cùng miss một key đồng thời -> chỉ chạy `loader()` đúng 1 lần.
   */
  async remember<T>(
    key: string,
    loader: () => Promise<T>,
    ttl = this.cfg.ttl,
  ): Promise<T> {
    const cached = await this.get<T>(key);
    if (cached !== null) return cached;

    const existing = this.inFlight.get(key) as Promise<T> | undefined;
    if (existing) return existing;

    const task = (async () => {
      try {
        const fresh = await loader();
        await this.set(key, fresh, ttl);
        return fresh;
      } finally {
        this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, task);
    return task;
  }

  async del(key: string): Promise<void> {
    await this.run(async (client) => {
      await client.unlink(this.fullKey(key));
    }, undefined);
  }

  async delByPattern(pattern: string): Promise<void> {
    await this.run(async (client) => {
      let batch: string[] = [];
      for await (const found of client.scanIterator({
        MATCH: this.fullKey(pattern),
        COUNT: 100,
      })) {
        batch.push(...(Array.isArray(found) ? found : [found]));
        if (batch.length >= SCAN_BATCH) {
          await client.unlink(batch);
          batch = [];
        }
      }
      if (batch.length) await client.unlink(batch);
    }, undefined);
  }

  clear(): Promise<void> {
    return this.delByPattern('*');
  }

  tryLock(key: string, ttlSec: number): Promise<boolean> {
    return this.run(async (client) => {
      const res = await client.set(this.fullKey(`lock:${key}`), '1', {
        NX: true,
        EX: ttlSec,
      });
      return res === 'OK';
    }, true);
  }

  has(key: string): Promise<boolean> {
    return this.run(
      async (client) => (await client.exists(this.fullKey(key))) > 0,
      false,
    );
  }
}
