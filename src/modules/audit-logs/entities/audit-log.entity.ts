import { Entity, Index, Property } from '@mikro-orm/core';
import { BaseEntity } from '@/common/entity/base.entity';

@Entity({ tableName: 'audit_logs' })
@Index({ properties: ['uId', 'createdAt'] })
@Index({ properties: ['action', 'createdAt'] })
export class AuditLog extends BaseEntity {
  @Property()
  action!: string;

  @Property({ nullable: true })
  entityType?: string;

  @Property({ nullable: true })
  entityId?: string;

  @Property({ nullable: true })
  sourceId?: string;

  @Property({ type: 'json', nullable: true })
  changes?: Record<string, unknown>;

  @Property({ nullable: true })
  uId?: string;

  @Property({ nullable: true })
  uCode?: string;

  @Property({ nullable: true })
  uName?: string;

  @Property({ nullable: true })
  uEmail?: string;

  @Property({ nullable: true })
  ipAddress?: string;

  @Property({ nullable: true })
  userAgent?: string;

  @Property({ nullable: true })
  endpoint?: string;

  @Property({ nullable: true })
  method?: string;

  @Property({ nullable: true })
  requestType?: string;

  @Property({ type: 'text', nullable: true })
  description?: string;

  @Property({ type: 'json', nullable: true })
  metadata?: Record<string, unknown>;

  @Property({ type: 'json', nullable: true })
  data?: unknown;

  @Property({ type: 'json', nullable: true })
  query?: unknown;

  @Property({ type: 'json', nullable: true })
  param?: unknown;

  @Property({ type: 'json', nullable: true })
  response?: unknown;

  @Property({ type: 'json', nullable: true })
  error?: unknown;
}
