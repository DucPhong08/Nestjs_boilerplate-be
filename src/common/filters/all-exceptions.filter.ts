import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import {
  ForeignKeyConstraintViolationException,
  NotFoundError,
  NotNullConstraintViolationException,
  UniqueConstraintViolationException,
} from '@mikro-orm/core';
import type { Request, Response } from 'express';
import { I18nContext } from 'nestjs-i18n';
import { getRequestId } from '../context/request-trace';
import { AppError, type ErrorDetail } from '../errors/app.error';

const STATUS_CODES: Record<number, string> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'RECORD_NOT_FOUND',
  408: 'REQUEST_TIMEOUT',
  409: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  422: 'UNPROCESSABLE_ENTITY',
  429: 'TOO_MANY_REQUESTS',
  503: 'SERVICE_UNAVAILABLE',
};

interface ResolvedError {
  status: number;
  code: string;
  message: string;
  details?: ErrorDetail[];
}

function resolveOrmError(
  err: unknown,
  t: (key: string) => string,
): ResolvedError | null {
  if (err instanceof UniqueConstraintViolationException) {
    const driver = err as { detail?: string; constraint?: string };
    const parsed = driver.detail?.match(/\(([^)]+)\)=/)?.[1]?.trim();
    const field =
      parsed && !parsed.includes(',')
        ? parsed
        : driver.constraint?.includes('email')
          ? 'email'
          : undefined;
    const code = field === 'email' ? 'EMAIL_TAKEN' : 'UNIQUE_VIOLATION';
    const message = t(code);
    return {
      status: HttpStatus.CONFLICT,
      code,
      message,
      details: field ? [{ field, code, message }] : undefined,
    };
  }
  if (err instanceof ForeignKeyConstraintViolationException) {
    return {
      status: HttpStatus.CONFLICT,
      code: 'FOREIGN_KEY_VIOLATION',
      message: t('FOREIGN_KEY_VIOLATION'),
    };
  }
  if (err instanceof NotNullConstraintViolationException) {
    const field = (err as { column?: string }).column;
    const code = 'NOT_NULL_VIOLATION';
    const message = t(code);
    return {
      status: HttpStatus.BAD_REQUEST,
      code,
      message,
      details: field ? [{ field, code, message }] : undefined,
    };
  }
  if (err instanceof NotFoundError) {
    return {
      status: HttpStatus.NOT_FOUND,
      code: 'RECORD_NOT_FOUND',
      message: t('RECORD_NOT_FOUND'),
    };
  }
  if (
    err instanceof Error &&
    'code' in err &&
    (err as { code?: unknown }).code === '22P02'
  ) {
    return {
      status: HttpStatus.BAD_REQUEST,
      code: 'VALIDATION_ERROR',
      message: t('VALIDATION_ERROR'),
    };
  }
  return null;
}

function resolveError(err: unknown, t: (key: string) => string): ResolvedError {
  if (err instanceof AppError) {
    return {
      status: err.status,
      code: err.code,
      message: t(err.code),
      details: err.details?.map((d) => ({ ...d, message: t(d.message) })),
    };
  }

  const ormErr = resolveOrmError(err, t);
  if (ormErr) return ormErr;

  if (err instanceof HttpException) {
    const status = err.getStatus();
    const raw = err.getResponse();
    const rawMsg =
      typeof raw === 'string'
        ? raw
        : typeof raw === 'object' && raw !== null && 'message' in raw
          ? (raw as { message?: unknown }).message
          : err.message;
    if (Array.isArray(rawMsg)) {
      return {
        status,
        code: STATUS_CODES[status] ?? 'VALIDATION_ERROR',
        message: rawMsg.map((m) => t(String(m))).join(', '),
      };
    }
    const key = typeof rawMsg === 'string' ? rawMsg : err.message;
    const isCode = /^[A-Z0-9_]+$|^error-[a-z0-9-]+$/.test(key);
    return {
      status,
      code: isCode ? key : (STATUS_CODES[status] ?? 'HTTP_ERROR'),
      message: isCode ? t(key) : key,
    };
  }
  if (
    err instanceof Error &&
    'status' in err &&
    typeof err.status === 'number'
  ) {
    const s = err.status;
    const status = s >= 400 && s < 600 ? s : HttpStatus.INTERNAL_SERVER_ERROR;
    return {
      status,
      code: STATUS_CODES[status] ?? 'HTTP_ERROR',
      message: status < 500 ? err.message : t('INTERNAL_ERROR'),
    };
  }
  return {
    status: HttpStatus.INTERNAL_SERVER_ERROR,
    code: 'INTERNAL_ERROR',
    message: t('INTERNAL_ERROR'),
  };
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(err: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const res = http.getResponse<Response>();
    const req = http.getRequest<Request>();
    const i18n = I18nContext.current(host);

    const t = (key: string): string => {
      if (!i18n) return key;
      const fullKey = `error-message.${key}`;
      const out = String(i18n.t(fullKey));
      return out !== fullKey ? out : key;
    };

    const { status, code, message, details } = resolveError(err, t);
    const requestId = getRequestId();
    const prefix = requestId ? `[${requestId}] ` : '';
    const line = `${prefix}[${req?.method ?? 'UNKNOWN'}] ${req?.url ?? ''} [${status}] ${code}: ${message}`;

    if (status >= 500) {
      this.logger.error(line, err instanceof Error ? err.stack : undefined);
    } else {
      this.logger.warn(line);
    }

    if (res.headersSent) {
      res.end();
      return;
    }

    res.status(status).json({
      success: false,
      ...(requestId && { requestId }),
      error: {
        code,
        message,
        ...(details?.length && { details }),
      },
    });
  }
}
