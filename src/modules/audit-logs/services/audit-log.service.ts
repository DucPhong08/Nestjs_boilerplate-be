import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { RedisCacheService } from '@/infra/cache/redis-cache.service';
import {
  InjectRepository,
  type BaseRepository,
  type BulkResult,
} from '@/infra/repositories/common/repository';
import { BaseService } from '@/infra/services/base.service';
import type { LogActionData } from '../dto/audit-log.dto';
import { AuditLog } from '../entities/audit-log.entity';

const DEFAULT_RETENTION_DAYS = 90;

@Injectable()
export class AuditLogService extends BaseService<AuditLog> {
  private readonly logger = new Logger(AuditLogService.name);

  constructor(
    @InjectRepository(AuditLog) repo: BaseRepository<AuditLog>,
    @Optional() private readonly cache?: RedisCacheService,
  ) {
    super(repo);
  }

  log(data: LogActionData): Promise<AuditLog> {
    return this.repo.create(data, { detached: true });
  }

  logMany(rows: LogActionData[]): Promise<BulkResult> {
    return this.repo.insertMany(rows, { detached: true });
  }

  async cleanup(days: number): Promise<number> {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - days);
    const { count } = await this.repo.deleteMany(
      { createdAt: { $lt: cutoff } },
      { hard: true, detached: true },
    );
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
