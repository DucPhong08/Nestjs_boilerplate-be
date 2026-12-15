import { Injectable } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/core';
import { InjectOrm } from '@/infra/repositories/common/repository';
import { MikroOrmRepository } from '@/infra/repositories/mikro-orm/mikro-orm.repository';
import { Setting } from '../entities/setting.entity';
import type { SettingRepository } from './setting-repository.interface';

@Injectable()
export class SettingMikroRepository
  extends MikroOrmRepository<Setting>
  implements SettingRepository
{
  constructor(@InjectOrm(Setting) orm: MikroORM) {
    super(orm.em, Setting);
  }

  async upsertByKey(
    key: string,
    value: Record<string, unknown>,
  ): Promise<Setting> {
    await this.upsertMany([{ key, value }], ['key']);
    return this.getOne({ key });
  }
}
