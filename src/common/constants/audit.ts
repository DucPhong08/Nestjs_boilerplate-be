export const AUDIT_LOG_KEY = 'audit-log';
export const AUDIT_LOG_METADATA = '__audit_log_metadata__';

export const AuditAction = {
  CREATE: 'CREATE',
  UPDATE: 'UPDATE',
  DELETE: 'DELETE',
} as const;

export type AuditAction = (typeof AuditAction)[keyof typeof AuditAction];

export interface AuditLogProps {
  action?: string;
  description?: string;
  sourceId?: string;
  metadata?: Record<string, unknown>;
  logResponse?: boolean;
  logError?: boolean;
  uId?: string;
  uCode?: string;
  uName?: string;
  uEmail?: string;
}
