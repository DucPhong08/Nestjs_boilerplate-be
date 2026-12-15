import { SetMetadata } from '@nestjs/common';
import {
  AUDIT_LOG_KEY,
  AUDIT_LOG_METADATA,
  type AuditAction,
  type AuditLogProps,
} from '@/common/constants/audit.constant';

export { AUDIT_LOG_KEY, AUDIT_LOG_METADATA };
export type { AuditLogProps };

export interface AuditableOptions extends Omit<AuditLogProps, 'action'> {
  action?: AuditAction | (string & {});
}

export const Auditable = (
  options: AuditableOptions = {},
): MethodDecorator & ClassDecorator => SetMetadata(AUDIT_LOG_KEY, options);
