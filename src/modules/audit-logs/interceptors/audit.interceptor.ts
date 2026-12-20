import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import type { Observable } from 'rxjs';
import { catchError, map } from 'rxjs/operators';
import { AUDIT_LOG_KEY, AUDIT_LOG_METADATA } from '@/common/constants';
import type { AuditLogProps } from '@/common/decorators';
import { getRequestId, redactSensitive } from '@/common/utils';
import type { LogActionData } from '../dto/audit-log.dto';
import { AuditLogQueueService } from '../services/audit-log-queue.service';

type AuditedRequest = Request & {
  [AUDIT_LOG_METADATA]?: Partial<LogActionData>;
};

function toAuditError(err: unknown): unknown {
  if (!(err instanceof Error)) return redactSensitive(err);
  const ext = err as Error & {
    code?: unknown;
    status?: unknown;
    details?: unknown;
  };
  return {
    name: err.name,
    message: err.message,
    ...(typeof ext.code === 'string' && { code: ext.code }),
    ...(typeof ext.status === 'number' && { status: ext.status }),
    ...(ext.details !== undefined && { details: redactSensitive(ext.details) }),
    ...(err.stack && { stack: err.stack }),
  };
}

function toAuditLog(
  req: AuditedRequest,
  props: AuditLogProps,
  controllerName: string,
  requestId?: string,
): LogActionData {
  const body = req.body as Record<string, unknown> | undefined;
  const paramId =
    typeof req.params?.id === 'string' ? req.params.id : undefined;
  const bodyId = typeof body?.id === 'string' ? body.id : undefined;

  return {
    sourceId: props.sourceId,
    uCode: props.uCode,
    uName: props.uName,
    description: props.description,
    metadata: {
      ...(requestId && { requestId }),
      ...props.metadata,
    },
    action:
      props.action ||
      `${req.method} ${req.baseUrl || ''}${req.path || req.url || ''}`.toLowerCase(),
    entityType: controllerName.replace(/Controller$/, '').toLowerCase(),
    entityId: paramId || bodyId || props.sourceId || 'unknown',
    uId: props.uId || req.user?.id || 'unknown',
    uEmail: props.uEmail || req.user?.email,
    requestType: 'http',
    ipAddress: req.ip || req.socket?.remoteAddress || 'unknown',
    userAgent: req.headers?.['user-agent'] || '',
    endpoint: req.originalUrl || req.url,
    method: req.method,
    data: redactSensitive(req.body),
    query: redactSensitive(req.query),
    param: req.params,
  };
}

function splitInlineMeta(
  data: unknown,
  req: AuditedRequest,
): { cleanData: unknown; inlineMeta?: Partial<LogActionData> } {
  const hasInlineMeta = Boolean(
    data && typeof data === 'object' && AUDIT_LOG_METADATA in data,
  );
  if (!hasInlineMeta) {
    return { cleanData: data, inlineMeta: req[AUDIT_LOG_METADATA] };
  }
  const { [AUDIT_LOG_METADATA]: inlineMeta, ...cleanData } = data as Record<
    string | symbol,
    unknown
  > & { [AUDIT_LOG_METADATA]?: Partial<LogActionData> };
  return { cleanData, inlineMeta };
}

@Injectable()
export class AuditInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly auditQueue: AuditLogQueueService,
  ) {}

  intercept(
    context: ExecutionContext,
    next: CallHandler<unknown>,
  ): Observable<unknown> {
    const props = this.reflector.getAllAndOverride<AuditLogProps>(
      AUDIT_LOG_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!props || context.getType<string>() !== 'http') {
      return next.handle();
    }

    const req = context.switchToHttp().getRequest<AuditedRequest>();
    const log = toAuditLog(req, props, context.getClass().name, getRequestId());

    if (props.logResponse === false) {
      this.auditQueue.dispatch(log);
      return next.handle();
    }

    return next.handle().pipe(
      map((data: unknown) => {
        const { cleanData, inlineMeta } = splitInlineMeta(data, req);
        if (inlineMeta) {
          Object.assign(log, inlineMeta, {
            metadata: { ...log.metadata, ...inlineMeta.metadata },
          });
        }
        if (props.logResponse) {
          log.response = redactSensitive(cleanData);
        }
        this.auditQueue.dispatch(log);
        return cleanData;
      }),
      catchError((err: unknown) => {
        if (props.logError) {
          log.error = toAuditError(err);
          this.auditQueue.dispatch(log);
        }
        throw err;
      }),
    );
  }
}
