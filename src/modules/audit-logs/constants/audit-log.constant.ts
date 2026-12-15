import {
  AUDIT_LOG_KEY,
  AUDIT_LOG_METADATA,
  AuditAction,
  type AuditLogProps,
} from '@/common/constants/audit.constant';
import type { AuditLog } from '../entities/audit-log.entity';

export { AUDIT_LOG_KEY, AUDIT_LOG_METADATA, AuditAction };
export type { AuditLogProps };

export type LogActionData = Omit<
  Partial<AuditLog>,
  'id' | 'createdAt' | 'updatedAt' | 'action'
> & {
  action: string;
};
