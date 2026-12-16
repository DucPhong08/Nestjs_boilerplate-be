import { BaseEntity } from '@/common/entity/base.entity';
import { EntityMeta, Field } from '@/infra/dto/field.decorator';

@EntityMeta({ table: 'audit_logs', context: 'logs' })
export class AuditLog extends BaseEntity {
  @Field({ index: true })
  action!: string;

  @Field({ nullable: true })
  entityType?: string;

  @Field({ nullable: true })
  entityId?: string;

  @Field({ nullable: true })
  sourceId?: string;

  @Field({ type: 'json', nullable: true })
  changes?: Record<string, unknown>;

  @Field({ nullable: true, index: true })
  uId?: string;

  @Field({ nullable: true })
  uCode?: string;

  @Field({ nullable: true })
  uName?: string;

  @Field({ nullable: true })
  uEmail?: string;

  @Field({ nullable: true })
  ipAddress?: string;

  @Field({ nullable: true })
  userAgent?: string;

  @Field({ nullable: true })
  endpoint?: string;

  @Field({ nullable: true })
  method?: string;

  @Field({ nullable: true })
  requestType?: string;

  @Field({ type: 'text', nullable: true })
  description?: string;

  @Field({ type: 'json', nullable: true })
  metadata?: Record<string, unknown>;

  @Field({ type: 'json', nullable: true })
  data?: unknown;

  @Field({ type: 'json', nullable: true })
  query?: unknown;

  @Field({ type: 'json', nullable: true })
  param?: unknown;

  @Field({ type: 'json', nullable: true })
  response?: unknown;

  @Field({ type: 'json', nullable: true })
  error?: unknown;
}
