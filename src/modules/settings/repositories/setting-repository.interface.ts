import type { BaseRepository } from '@/infra/repositories/common/base-repository.interface';
import type { Setting } from '../entities/setting.entity';

export interface SettingRepository extends BaseRepository<Setting> {
  upsertByKey(key: string, value: Record<string, unknown>): Promise<Setting>;
}
