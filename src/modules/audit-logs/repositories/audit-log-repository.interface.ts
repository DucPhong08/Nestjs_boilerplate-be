import type { BaseRepository } from '@/infra/repositories/common/base-repository.interface';
import type { BulkResult } from '@/infra/repositories/common/repository.types';
import type { LogActionData } from '../constants/audit-log.constant';
import type { AuditLog } from '../entities/audit-log.entity';

export interface AuditLogRepository extends BaseRepository<AuditLog> {
  createDetached(data: LogActionData): Promise<AuditLog>;
  insertDetached(rows: LogActionData[]): Promise<BulkResult>;
  purgeBefore(cutoff: Date): Promise<number>;
}
