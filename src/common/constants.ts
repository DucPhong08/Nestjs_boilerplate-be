export const Role = {
  ADMIN: 'admin',
  USER: 'user',
} as const;

export type Role = (typeof Role)[keyof typeof Role];

export const QueueName = {
  AUDIT_LOG: 'audit-log',
} as const;

export type QueueName = (typeof QueueName)[keyof typeof QueueName];

export const AuditLogJob = {
  PROCESS_BATCH: 'process-batch',
} as const;

export type AuditLogJob = (typeof AuditLogJob)[keyof typeof AuditLogJob];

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
