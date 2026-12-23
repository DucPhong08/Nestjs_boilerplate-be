import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, Min } from 'class-validator';
import { OmitConditionDto } from '@/infra/dto/mapper';
import { AuditLog } from '../entities/audit-log.entity';

export type LogActionData = Omit<
  Partial<AuditLog>,
  'id' | 'createdAt' | 'updatedAt' | 'action'
> & {
  action: string;
};

export type AuditLogJobPayload = {
  log: LogActionData;
};

export class AuditLogConditionDto extends OmitConditionDto(AuditLog) {}

export class CleanupAuditLogQueryDto {
  @ApiPropertyOptional({ type: Number, default: 90, minimum: 1, example: 90 })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'INVALID_INT' })
  @Min(1, { message: 'INVALID_RANGE' })
  days = 90;
}
