export const QueueName = {
  AUDIT_LOG: 'audit-log',
} as const;

export type QueueName = (typeof QueueName)[keyof typeof QueueName];

export const AuditLogJob = {
  PROCESS_BATCH: 'process-batch',
} as const;

export type AuditLogJob = (typeof AuditLogJob)[keyof typeof AuditLogJob];
