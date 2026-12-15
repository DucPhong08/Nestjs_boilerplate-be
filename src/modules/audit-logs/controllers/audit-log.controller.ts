import {
  Controller,
  Delete,
  HttpStatus,
  ParseIntPipe,
  Query,
} from '@nestjs/common';
import { ApiQuery, ApiTags } from '@nestjs/swagger';
import { Role } from '@/common/constants/role.constant';
import { Authorize } from '@/common/decorators/authorize.decorator';
import { BaseController } from '@/infra/controllers/base.controller';
import { AuditLogConditionDto } from '../dto/audit-log-condition.dto';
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
  @ApiQuery({ name: 'days', required: false, type: Number, example: 90 })
  async cleanup(
    @Query(
      'days',
      new ParseIntPipe({
        optional: true,
        errorHttpStatusCode: HttpStatus.BAD_REQUEST,
      }),
    )
    days = 90,
  ): Promise<{ deleted: number }> {
    const deleted = await this.auditLogService.cleanup(days);
    return { deleted };
  }
}
