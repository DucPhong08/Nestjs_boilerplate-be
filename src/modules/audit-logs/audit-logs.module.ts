import { Global, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { BullModule } from '@nestjs/bull';
import { QueueName } from '@/common/constants';
import { hasRedisConfigured } from '@/config/env';
import {
  RepositoryProvider,
  repoToken,
} from '@/infra/repositories/common/repository';
import { AuditLogController } from './controllers/audit-log.controller';
import { AuditLog } from './entities/audit-log.entity';
import { AuditInterceptor } from './interceptors/audit.interceptor';
import { AuditLogProcessor } from './processors/audit-log.processor';
import { AuditLogQueueService } from './services/audit-log-queue.service';
import { AuditLogService } from './services/audit-log.service';

const hasRedis = hasRedisConfigured();

@Global()
@Module({
  imports: [
    ...(hasRedis
      ? [BullModule.registerQueue({ name: QueueName.AUDIT_LOG })]
      : []),
  ],
  controllers: [AuditLogController],
  providers: [
    ...RepositoryProvider(AuditLog),
    AuditLogService,
    AuditLogQueueService,
    ...(hasRedis ? [AuditLogProcessor] : []),
    AuditInterceptor,
    { provide: APP_INTERCEPTOR, useExisting: AuditInterceptor },
  ],
  exports: [
    repoToken(AuditLog),
    AuditInterceptor,
    AuditLogQueueService,
    AuditLogService,
    ...(hasRedis ? [BullModule] : []),
  ],
})
export class AuditLogsModule {}
