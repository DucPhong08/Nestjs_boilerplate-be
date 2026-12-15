import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { AppError } from '@/common/errors/app.error';
import { RedisCacheService } from '@/infra/cache/redis-cache.service';
import { InjectRepository } from '@/infra/repositories/common/repository';
import type { BulkResult } from '@/infra/repositories/common/repository.types';
import { BaseService } from '@/infra/services/base.service';
import type { LogActionData } from '../constants/audit-log.constant';
import { AuditLog } from '../entities/audit-log.entity';
import type { AuditLogRepository } from '../repositories/audit-log-repository.interface';

const DEFAULT_RETENTION_DAYS = 90;

@Injectable()
export class AuditLogService extends BaseService<
  AuditLog,
  Partial<AuditLog>,
  Partial<AuditLog>,
  AuditLogRepository
> {
  private readonly logger = new Logger(AuditLogService.name);

  constructor(
    @InjectRepository(AuditLog) repo: AuditLogRepository,
    @Optional() private readonly cache?: RedisCacheService,
  ) {
    super(repo);
  }

  log(data: LogActionData): Promise<AuditLog> {
    return this.repo.createDetached(data);
  }

  logMany(rows: LogActionData[]): Promise<BulkResult> {
    return this.repo.insertDetached(rows);
  }

  async cleanup(days: number): Promise<number> {
    if (!Number.isInteger(days) || days < 1) {
      throw AppError.badRequest('VALIDATION_ERROR', [
        { field: 'days', code: 'INVALID_RANGE', message: 'days >= 1' },
      ]);
    }

    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - days);
    const count = await this.repo.purgeBefore(cutoff);
    this.logger.log(
      `Audit log cleanup (${days}d retention) removed ${count} records`,
    );
    return count;
  }

  @Cron(CronExpression.EVERY_DAY_AT_2AM)
  async dailyCleanup(): Promise<void> {
    try {
      const locked = this.cache
        ? await this.cache.tryLock('cron:audit-log-cleanup', 300)
        : true;
      if (!locked) return;
      await this.cleanup(DEFAULT_RETENTION_DAYS);
    } catch (err) {
      this.logger.error(
        'Scheduled audit log cleanup failed',
        err instanceof Error ? err.stack : String(err),
      );
    }
  }
}
