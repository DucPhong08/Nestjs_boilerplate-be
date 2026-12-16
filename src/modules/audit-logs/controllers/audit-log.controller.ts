import { Controller, Delete, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Role } from '@/common/constants';
import { Authorize } from '@/common/decorators';
import { BaseController } from '@/infra/controllers/base.controller';
import {
  AuditLogConditionDto,
  CleanupAuditLogQueryDto,
} from '../dto/audit-log.dto';
import { AuditLog } from '../entities/audit-log.entity';
import { AuditLogService } from '../services/audit-log.service';

@Controller('audit-logs')
@ApiTags('audit-logs')
export class AuditLogController extends BaseController({
  entity: AuditLog,
  dto: {
    condition: AuditLogConditionDto,
  },
  routes: {
    only: ['getPage', 'getMany', 'getById'],
  },
}) {
  constructor(private readonly auditLogService: AuditLogService) {
    super(auditLogService);
  }

  @Delete('cleanup')
  @Authorize(Role.ADMIN)
  async cleanup(
    @Query() query: CleanupAuditLogQueryDto,
  ): Promise<{ deleted: number }> {
    const deleted = await this.auditLogService.cleanup(query.days);
    return { deleted };
  }
}
