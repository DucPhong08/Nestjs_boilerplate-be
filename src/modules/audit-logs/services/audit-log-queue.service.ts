import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bull';
import type { Queue } from 'bull';
import { AuditLogJob, QueueName } from '@/common/constants';
import { clipVarchar } from '@/common/utils';
import type { AuditLogJobPayload, LogActionData } from '../dto/audit-log.dto';
import { AuditLogService } from './audit-log.service';

const CLIENT_TEXT_FIELDS = [
  'entityId',
  'uEmail',
  'ipAddress',
  'userAgent',
  'endpoint',
] as const satisfies readonly (keyof LogActionData)[];

function fitColumns(data: LogActionData): LogActionData {
  const fitted = { ...data };
  for (const field of CLIENT_TEXT_FIELDS) {
    if (fitted[field]) fitted[field] = clipVarchar(fitted[field]);
  }
  return fitted;
}

@Injectable()
export class AuditLogQueueService {
  private readonly logger = new Logger(AuditLogQueueService.name);

  constructor(
    private readonly auditLogService: AuditLogService,
    @Optional()
    @InjectQueue(QueueName.AUDIT_LOG)
    private readonly auditQueue?: Queue<AuditLogJobPayload>,
  ) {}

  dispatch(data: LogActionData): void {
    const log = fitColumns(data);

    // Redis mất kết nối thì Bull giữ job trong RAM của Node, nên ghi thẳng vào database
    if (this.auditQueue?.client.status !== 'ready') {
      this.writeDirect(log);
      return;
    }

    this.auditQueue
      .add(
        AuditLogJob.PROCESS_BATCH,
        { log },
        {
          attempts: 3,
          backoff: 1000,
          removeOnComplete: true,
          removeOnFail: 500,
        },
      )
      .catch((err) => {
        // Redis của hàng đợi từ chối ghi khi đầy
        this.logger.error('Failed to dispatch audit log to queue:', err);
        this.writeDirect(log);
      });
  }

  private writeDirect(log: LogActionData): void {
    this.auditLogService.log(log).catch((err) => {
      this.logger.error(
        `Direct audit log write failed: ${(err as Error).message}`,
      );
    });
  }
}
