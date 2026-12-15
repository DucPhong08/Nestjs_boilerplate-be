import { Injectable } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/core';
import { InjectOrm } from '@/infra/repositories/common/repository';
import { MikroOrmRepository } from '@/infra/repositories/mikro-orm/mikro-orm.repository';
import type { BulkResult } from '@/infra/repositories/common/repository.types';
import type { LogActionData } from '../constants/audit-log.constant';
import { AuditLog } from '../entities/audit-log.entity';
import type { AuditLogRepository } from './audit-log-repository.interface';

@Injectable()
export class AuditLogMikroRepository
  extends MikroOrmRepository<AuditLog>
  implements AuditLogRepository
{
  constructor(@InjectOrm(AuditLog) orm: MikroORM) {
    super(orm.em, AuditLog);
  }

  createDetached(data: LogActionData): Promise<AuditLog> {
    return this.create(data, { tx: this.fork() });
  }

  insertDetached(rows: LogActionData[]): Promise<BulkResult> {
    if (!rows.length) return Promise.resolve({ count: 0 });
    return this.insertMany(rows, { tx: this.fork() });
  }

  async purgeBefore(cutoff: Date): Promise<number> {
    const { count } = await this.deleteMany(
      { createdAt: { $lt: cutoff } },
      { hard: true, tx: this.fork() },
    );
    return count;
  }
}
