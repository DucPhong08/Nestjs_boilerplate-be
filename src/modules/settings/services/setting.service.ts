import { Injectable, Logger, Optional, type Type } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AppError } from '@/common/errors/app.error';
import { RedisCacheService } from '@/infra/cache/redis-cache.service';
import { InjectRepository } from '@/infra/repositories/common/repository';
import {
  SETTING_SCHEMA,
  type SettingKey,
  type SettingValue,
} from '../constants/setting-key.constant';
import { Setting } from '../entities/setting.entity';
import type { SettingRepository } from '../repositories/setting-repository.interface';

const SETTING_CACHE_TTL_SEC = 600;
const cacheKeyOf = (key: string): string => `setting:${key}`;

@Injectable()
export class SettingService {
  private readonly logger = new Logger(SettingService.name);

  constructor(
    @InjectRepository(Setting) private readonly repo: SettingRepository,
    @Optional() private readonly cache?: RedisCacheService,
  ) {}

  async get<K extends SettingKey>(
    key: K,
  ): Promise<{ key: K; value: SettingValue<K> }> {
    const load = async () => {
      const row = await this.repo.getOne({ key });
      return { key, value: row.value as SettingValue<K> };
    };
    return this.cache
      ? this.cache.remember(cacheKeyOf(key), load, SETTING_CACHE_TTL_SEC)
      : load();
  }

  async set<K extends SettingKey>(key: K, value: unknown): Promise<Setting> {
    if (
      !(key in SETTING_SCHEMA) ||
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value)
    ) {
      throw AppError.badRequest('error-setting-invalid');
    }

    const ValueClass: Type<object> = SETTING_SCHEMA[key];
    const instance = plainToInstance(ValueClass, value);
    const errors = await validate(instance, {
      whitelist: true,
      stopAtFirstError: true,
    });
    if (errors.length > 0) {
      this.logger.warn(`Setting "${key}" validation failed`);
      throw AppError.badRequest('error-setting-invalid');
    }

    const saved = await this.repo.upsertByKey(key, { ...instance });
    await this.cache?.del(cacheKeyOf(key));
    return saved;
  }
}
