import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { I18nContext } from 'nestjs-i18n';
import { AppError, type ErrorDetail } from '../errors/app.error';
import { getRequestId, isPlainObject } from '../utils';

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
} as const satisfies Record<number, string>;

const VALIDATION_SQLSTATES = new Set<string>(['22P02', '22001', '22003']);

const DB_EXCEPTION_NAMES = new Set<string>([
  'UniqueConstraintViolationException',
  'ForeignKeyConstraintViolationException',
  'NotNullConstraintViolationException',
  'CheckConstraintViolationException',
  'NotFoundError',
]);

const VALIDATION_FALLBACK_CODES = new Set<string>([
  'FIELD_NOT_ALLOWED',
  'isString',
  'isEmail',
  'isNotEmpty',
  'isInt',
  'isObject',
  'isBoolean',
  'isNumber',
  'isArray',
  'isDate',
  'isIn',
  'isUrl',
  'isDefined',
  'min',
  'max',
  'minLength',
  'maxLength',
  'arrayMinSize',
  'arrayMaxSize',
  'isUuid',
  'isEnum',
  'matches',
  'isPositive',
  'whitelistValidation',
  'MISSING_HEADER',
]);

type TranslateFn = (key: string, args?: Record<string, unknown>) => string;

interface ResolvedError {
  status: number;
  code: string;
  message: string;
  details?: ErrorDetail[];
}

interface DriverErrorShape {
  name?: unknown;
  code?: unknown;
  detail?: unknown;
  table?: unknown;
  constraint?: unknown;
  column?: unknown;
  keyPattern?: unknown;
  keyValue?: unknown;
  previous?: unknown;
  cause?: unknown;
}

function toCamelField(raw?: string): string | undefined {
  const trimmed = raw?.trim().replace(/^"+|"+$/g, '');
  if (!trimmed) return undefined;
  if (trimmed === '_id') return 'id';
  return trimmed.replace(/_([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
}

function driverName(current: unknown, candidate: unknown): unknown {
  if (typeof current === 'string' && DB_EXCEPTION_NAMES.has(current)) {
    return current;
  }
  if (typeof candidate === 'string' && DB_EXCEPTION_NAMES.has(candidate)) {
    return candidate;
  }
  if (typeof current === 'string' && current && current !== 'Error') {
    return current;
  }
  if (typeof candidate === 'string' && candidate) return candidate;
  return current;
}

function driverShape(err: unknown): DriverErrorShape {
  const acc: DriverErrorShape = {};
  const seen = new Set<object>();
  let cur: unknown = err;

  while (typeof cur === 'object' && cur !== null && seen.size < 6) {
    if (seen.has(cur)) break;
    seen.add(cur);
    const node = cur as DriverErrorShape;
    acc.name = driverName(acc.name, node.name);
    acc.code ??= node.code;
    acc.detail ??= node.detail;
    acc.table ??= node.table;
    acc.constraint ??= node.constraint;
    acc.column ??= node.column;
    acc.keyPattern ??= node.keyPattern;
    acc.keyValue ??= node.keyValue;
    cur = node.previous ?? node.cause;
  }
  return acc;
}

function constraintField(
  constraint?: string,
  table?: string,
): string | undefined {
  if (!constraint) return undefined;
  const suffixRe = /_(?:unique|uk|uq|key|fkey|fk|check|chk|idx)$/i;
  const cleanTable = table?.trim().replace(/^"+|"+$/g, '');
  if (
    cleanTable &&
    constraint.toLowerCase().startsWith(`${cleanTable.toLowerCase()}_`)
  ) {
    const rest = constraint.slice(cleanTable.length + 1);
    const stripped = rest.replace(suffixRe, '');
    if (stripped && stripped !== rest) return toCamelField(stripped);
  }
  // Chuẩn tên constraint phổ biến: <table>_<col>_<unique|key|fkey|check|chk|idx>
  const match =
    /^[a-z0-9]+_([a-z0-9_]+)_(?:unique|uk|uq|key|fkey|fk|check|chk|idx)$/i.exec(
      constraint,
    );
  if (match?.[1]) return toCamelField(match[1]);
  if (constraint.toLowerCase().includes('email')) return 'email';
  return undefined;
}

function dbField(driver: DriverErrorShape): string | undefined {
  if (typeof driver.column === 'string' && driver.column.trim()) {
    return toCamelField(driver.column);
  }
  const detail = typeof driver.detail === 'string' ? driver.detail : undefined;
  const parsed = detail?.match(/\(([^)]+)\)=/)?.[1]?.trim();
  if (parsed && !parsed.includes(',')) return toCamelField(parsed);

  const keyObj = isPlainObject(driver.keyPattern)
    ? driver.keyPattern
    : isPlainObject(driver.keyValue)
      ? driver.keyValue
      : undefined;
  if (keyObj) {
    const keys = Object.keys(keyObj);
    if (keys.length === 1) return toCamelField(keys[0]);
  }

  const constraint =
    typeof driver.constraint === 'string' ? driver.constraint : undefined;
  const table = typeof driver.table === 'string' ? driver.table : undefined;
  return constraintField(constraint, table);
}

function fieldError(
  status: number,
  code: string,
  field: string | undefined,
  t: (key: string) => string,
): ResolvedError {
  const message = t(code);
  return {
    status,
    code,
    message,
    details: field ? [{ field, code, message }] : undefined,
  };
}

function dbError(
  err: unknown,
  t: (key: string) => string,
): ResolvedError | null {
  const driver = driverShape(err);
  const dbCode = driver.code;
  const errName = typeof driver.name === 'string' ? driver.name : '';

  if (
    errName === 'UniqueConstraintViolationException' ||
    dbCode === '23505' ||
    dbCode === 11000
  ) {
    const field = dbField(driver);
    const code = field === 'email' ? 'EMAIL_TAKEN' : 'UNIQUE_VIOLATION';
    return fieldError(HttpStatus.CONFLICT, code, field, t);
  }
  if (
    errName === 'ForeignKeyConstraintViolationException' ||
    dbCode === '23503'
  ) {
    return fieldError(
      HttpStatus.CONFLICT,
      'FOREIGN_KEY_VIOLATION',
      dbField(driver),
      t,
    );
  }
  if (errName === 'NotNullConstraintViolationException' || dbCode === '23502') {
    return fieldError(
      HttpStatus.BAD_REQUEST,
      'NOT_NULL_VIOLATION',
      dbField(driver),
      t,
    );
  }
  if (errName === 'CheckConstraintViolationException' || dbCode === '23514') {
    return fieldError(
      HttpStatus.BAD_REQUEST,
      'CHECK_VIOLATION',
      dbField(driver),
      t,
    );
  }
  if (errName === 'NotFoundError') {
    return {
      status: HttpStatus.NOT_FOUND,
      code: 'RECORD_NOT_FOUND',
      message: t('RECORD_NOT_FOUND'),
    };
  }
  if (typeof dbCode === 'string' && VALIDATION_SQLSTATES.has(dbCode)) {
    return fieldError(
      HttpStatus.BAD_REQUEST,
      'VALIDATION_ERROR',
      dbField(driver),
      t,
    );
  }
  return null;
}

function httpError(err: HttpException, t: TranslateFn): ResolvedError {
  const status = err.getStatus();
  const raw = err.getResponse();
  const rawMsg =
    typeof raw === 'string'
      ? raw
      : isPlainObject(raw) && 'message' in raw
        ? raw.message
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
  const translated = t(key);
  return {
    status,
    code: isCode ? key : (STATUS_CODES[status] ?? 'HTTP_ERROR'),
    message: isCode || translated !== key ? translated : key,
  };
}

function toError(err: unknown, t: TranslateFn): ResolvedError {
  if (err instanceof AppError) {
    return {
      status: err.status,
      code: err.code,
      message: t(err.code, err.args),
      details: err.details?.map((d) => {
        const { args, ...detail } = d;
        const translated = t(d.message, args);
        const message =
          translated === d.message && VALIDATION_FALLBACK_CODES.has(d.code)
            ? t(d.code, args)
            : translated;
        return { ...detail, message };
      }),
    };
  }

  const dbErr = dbError(err, t);
  if (dbErr) return dbErr;

  if (err instanceof HttpException) {
    return httpError(err, t);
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
export class AppExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(AppExceptionFilter.name);

  catch(err: unknown, host: ArgumentsHost): void {
    const hostType =
      typeof host.getType === 'function' ? host.getType<string>() : 'http';
    const requestId = getRequestId();
    const prefix = requestId ? `[${requestId}] ` : '';

    if (hostType !== 'http') {
      const { status, code, message } = toError(err, (k) => k);
      const nonHttpLine = `${prefix}[${hostType.toUpperCase()}] [${status}] ${code}: ${message}`;
      if (status >= 500) {
        this.logger.error(
          nonHttpLine,
          err instanceof Error ? err.stack : undefined,
        );
      } else {
        this.logger.warn(nonHttpLine);
      }
      return;
    }

    let i18n: I18nContext<Record<string, unknown>> | undefined;
    try {
      i18n = I18nContext.current(host);
    } catch {
      i18n = undefined;
    }
    const t: TranslateFn = (key, args) => {
      if (!i18n) return key;
      const fullKey = `error-message.${key}`;
      const out = String(i18n.t(fullKey, args ? { args } : undefined));
      return out !== fullKey ? out : key;
    };

    const { status, code, message, details } = toError(err, t);

    const http = host.switchToHttp();
    const res = http.getResponse<Response | undefined>();
    const req = http.getRequest<Request | undefined>();
    const line = `${prefix}[${req?.method ?? 'UNKNOWN'}] ${req?.url ?? ''} [${status}] ${code}: ${message}`;

    if (status >= 500) {
      this.logger.error(line, err instanceof Error ? err.stack : undefined);
    } else {
      this.logger.warn(line);
    }

    if (!res || typeof res.status !== 'function') return;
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
