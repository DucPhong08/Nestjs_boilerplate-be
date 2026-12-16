import { Injectable, Optional } from '@nestjs/common';
import { RedisCacheService } from '@/infra/cache/redis-cache.service';
import {
  InjectRepository,
  type BaseRepository,
} from '@/infra/repositories/common/repository';
import { BaseService } from '@/infra/services/base.service';
import type { SettingKey, SettingValue } from '../dto/setting.dto';
import { Setting } from '../entities/setting.entity';

const SETTING_CACHE_TTL_SEC = 600;
const cacheKeyOf = (key: string): string => `setting:${key}`;

@Injectable()
export class SettingService extends BaseService<Setting> {
  constructor(
    @InjectRepository(Setting) repo: BaseRepository<Setting>,
    @Optional() private readonly cache?: RedisCacheService,
  ) {
    super(repo);
  }

  async get<K extends SettingKey>(
    key: K,
  ): Promise<{ key: K; value: SettingValue<K> }> {
    const load = async () => {
      const row = await this.getOne({ key });
      return { key, value: row.value as SettingValue<K> };
    };
    return this.cache
      ? this.cache.remember(cacheKeyOf(key), load, SETTING_CACHE_TTL_SEC)
      : load();
  }

  async set<K extends SettingKey>(
    key: K,
    value: SettingValue<K>,
  ): Promise<Setting> {
    const payload = { ...value } as Record<string, unknown>;
    const saved = await this.transactional(async (tx) => {
      await this.repo.upsertMany(
        [{ key, value: payload, deletedAt: null }],
        ['key'],
        { tx },
      );
      return this.repo.getOne({ key }, { tx, refresh: true });
    });
    await this.cache?.del(cacheKeyOf(key));
    return saved;
  }
}
