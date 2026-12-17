import { Processor, Process, OnQueueFailed } from '@nestjs/bull';
import { Logger } from '@nestjs/common';
import type { Job } from 'bull';
import { AuditLogJob, QueueName } from '@/common/constants';
import { AuditLogService } from '../services/audit-log.service';
import type { LogActionData } from '../dto/audit-log.dto';

export type AuditLogJobPayload = {
  log: LogActionData;
};

@Processor(QueueName.AUDIT_LOG)
export class AuditLogProcessor {
  private readonly logger = new Logger(AuditLogProcessor.name);

  constructor(private readonly auditLogService: AuditLogService) {}

  @OnQueueFailed()
  onFailed(job: Job, error: Error): void {
    this.logger.error(
      `Failed Audit Log job ${job.id} with error: ${error.message}`,
    );
  }

  @Process(AuditLogJob.PROCESS_BATCH)
  async writeLog(job: Job<AuditLogJobPayload>): Promise<void> {
    const { log } = job.data;
    if (!log) return;
    await this.auditLogService.log(log);
  }
}
