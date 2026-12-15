import { Global, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { BullModule } from '@nestjs/bull';
import { QueueName } from '@/common/constants/queue.constant';
import { RepositoryProvider } from '@/infra/repositories/common/repository';
import { AuditLogController } from './controllers/audit-log.controller';
import { AuditLog } from './entities/audit-log.entity';
import { AuditInterceptor } from './interceptors/audit.interceptor';
import { AuditLogProcessor } from './processors/audit-log.processor';
import { AuditLogMikroRepository } from './repositories/audit-log-mikro.repository';
import { AuditLogQueueService } from './services/audit-log-queue.service';
import { AuditLogService } from './services/audit-log.service';

const hasRedis = Boolean(process.env.REDIS_HOST);

@Global()
@Module({
  imports: [
    ...(hasRedis
      ? [BullModule.registerQueue({ name: QueueName.AUDIT_LOG })]
      : []),
  ],
  controllers: [AuditLogController],
  providers: [
    RepositoryProvider(AuditLog, AuditLogMikroRepository),
    AuditLogService,
    AuditLogQueueService,
    ...(hasRedis ? [AuditLogProcessor] : []),
    AuditInterceptor,
    { provide: APP_INTERCEPTOR, useExisting: AuditInterceptor },
  ],
  exports: [
    AuditInterceptor,
    AuditLogQueueService,
    AuditLogService,
    ...(hasRedis ? [BullModule] : []),
  ],
})
export class AuditLogsModule {}
