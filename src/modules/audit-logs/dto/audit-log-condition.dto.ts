import { OmitConditionDto } from '@/infra/dto/dto-mapper';
import { AuditLog } from '../entities/audit-log.entity';

export class AuditLogConditionDto extends OmitConditionDto(AuditLog, [
  'deletedAt',
] as const) {}
