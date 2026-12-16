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
import {
  AUDIT_LOG_KEY,
  AUDIT_LOG_METADATA,
  type AuditLogProps,
} from '@/common/constants';
import { getRequestId, redactSensitive } from '@/common/utils';
import type { LogActionData } from '../dto/audit-log.dto';
import { AuditLogQueueService } from '../services/audit-log-queue.service';

type AuditedRequest = Request & {
  [AUDIT_LOG_METADATA]?: Partial<LogActionData>;
};

export function toAuditError(err: unknown): unknown {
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

function initialAuditLog(
  context: ExecutionContext,
  kind: 'http' | 'rpc',
  props: AuditLogProps,
): LogActionData {
  const requestId = getRequestId();
  const base: Partial<LogActionData> = {
    sourceId: props.sourceId,
    uCode: props.uCode,
    uName: props.uName,
    uEmail: props.uEmail,
    description: props.description,
    metadata: {
      ...(requestId && { requestId }),
      ...props.metadata,
    },
  };

  if (kind === 'rpc') {
    const rpc = context.switchToRpc();
    return {
      ...base,
      action: props.action || 'RPC_ACTION',
      uId: props.uId || 'unknown',
      requestType: 'rpc',
      data: {
        context: redactSensitive(rpc.getContext<unknown>()),
        data: redactSensitive(rpc.getData<unknown>()),
      },
    };
  }

  const req = context.switchToHttp().getRequest<AuditedRequest>();
  const body = req.body as Record<string, unknown> | undefined;
  const paramId =
    typeof req.params?.id === 'string' ? req.params.id : undefined;
  const bodyId = typeof body?.id === 'string' ? body.id : undefined;

  return {
    ...base,
    action:
      props.action ||
      `${req.method} ${req.baseUrl || ''}${req.path || req.url || ''}`.toLowerCase(),
    entityType: context
      .getClass()
      .name.replace(/Controller$/, '')
      .toLowerCase(),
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
    if (!props) return next.handle();

    const kind = context.getType<'http' | 'rpc'>();
    if (kind !== 'http' && kind !== 'rpc') return next.handle();

    const log = initialAuditLog(context, kind, props);
    if (props.logResponse === false) {
      this.auditQueue.dispatch(log);
      return next.handle();
    }

    return next.handle().pipe(
      map((data: unknown) => {
        const hasInlineMeta = Boolean(
          data && typeof data === 'object' && AUDIT_LOG_METADATA in data,
        );
        const inlineMeta = hasInlineMeta
          ? (data as Record<string, Partial<LogActionData>>)[AUDIT_LOG_METADATA]
          : kind === 'http'
            ? context.switchToHttp().getRequest<AuditedRequest>()?.[
                AUDIT_LOG_METADATA
              ]
            : undefined;

        if (inlineMeta) {
          Object.assign(log, inlineMeta, {
            metadata: { ...log.metadata, ...inlineMeta.metadata },
          });
        }

        let cleanData: unknown = data;
        if (hasInlineMeta) {
          const { [AUDIT_LOG_METADATA]: _ignored, ...clean } = data as Record<
            string | symbol,
            unknown
          >;
          void _ignored;
          cleanData = clean;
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
