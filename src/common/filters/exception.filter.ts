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

const RETRY_AFTER_SEC = 10;

const VALIDATION_SQLSTATES = new Set<string>(['22P02', '22001', '22003']);

const DB_EXCEPTION_NAMES = new Set<string>([
  'UniqueConstraintViolationException',
  'ForeignKeyConstraintViolationException',
  'NotNullConstraintViolationException',
  'CheckConstraintViolationException',
  'NotFoundError',
]);

interface DbRule {
  names: readonly string[];
  codes: readonly (string | number)[];
  status: number;
  code: string;
}

const DB_RULES: readonly DbRule[] = [
  {
    names: ['UniqueConstraintViolationException'],
    codes: ['23505', 11000],
    status: HttpStatus.CONFLICT,
    code: 'UNIQUE_VIOLATION',
  },
  {
    names: ['ForeignKeyConstraintViolationException'],
    codes: ['23503'],
    status: HttpStatus.CONFLICT,
    code: 'FOREIGN_KEY_VIOLATION',
  },
  {
    names: ['NotNullConstraintViolationException'],
    codes: ['23502'],
    status: HttpStatus.BAD_REQUEST,
    code: 'NOT_NULL_VIOLATION',
  },
  {
    names: ['CheckConstraintViolationException'],
    codes: ['23514'],
    status: HttpStatus.BAD_REQUEST,
    code: 'CHECK_VIOLATION',
  },
  {
    // Hết thời gian, chờ khóa, deadlock, mất hoặc hết kết nối: gửi lại có thể thành công
    names: [],
    codes: [
      '57014',
      '55P03',
      '25P03',
      '40001',
      '40P01',
      '53300',
      '57P01',
      '57P02',
      '57P03',
      '08000',
      '08001',
      '08003',
      '08004',
      '08006',
    ],
    status: HttpStatus.SERVICE_UNAVAILABLE,
    code: 'SERVICE_UNAVAILABLE',
  },
];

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
  if (!constraint) return undefined;

  const cleanTable =
    typeof driver.table === 'string'
      ? driver.table.trim().replace(/^"+|"+$/g, '')
      : undefined;
  if (
    cleanTable &&
    constraint.toLowerCase().startsWith(`${cleanTable.toLowerCase()}_`)
  ) {
    const rest = constraint.slice(cleanTable.length + 1);
    const stripped = rest.replace(
      /_(?:unique|uk|uq|key|fkey|fk|check|chk|idx)$/i,
      '',
    );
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

function pickName(current: unknown, next: unknown): unknown {
  if (typeof next !== 'string' || !next) return current;
  if (typeof current === 'string' && DB_EXCEPTION_NAMES.has(current)) {
    return current;
  }
  if (DB_EXCEPTION_NAMES.has(next)) return next;
  if (typeof current === 'string' && current && current !== 'Error') {
    return current;
  }
  return next;
}

function driverInfo(err: unknown): DriverErrorShape {
  const driver: DriverErrorShape = {};
  const seen = new Set<object>();
  let cur: unknown = err;
  while (typeof cur === 'object' && cur !== null && seen.size < 6) {
    if (seen.has(cur)) break;
    seen.add(cur);
    const node = cur as DriverErrorShape;
    driver.name = pickName(driver.name, node.name);
    driver.code ??= node.code;
    driver.detail ??= node.detail;
    driver.table ??= node.table;
    driver.constraint ??= node.constraint;
    driver.column ??= node.column;
    driver.keyPattern ??= node.keyPattern;
    driver.keyValue ??= node.keyValue;
    cur = node.previous ?? node.cause;
  }
  return driver;
}

function fromAppError(err: unknown, t: TranslateFn): ResolvedError | null {
  if (!(err instanceof AppError)) return null;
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

function fromDbError(err: unknown, t: TranslateFn): ResolvedError | null {
  const driver = driverInfo(err);
  const dbCode = driver.code;
  const errName = typeof driver.name === 'string' ? driver.name : '';

  for (const rule of DB_RULES) {
    const matched =
      rule.names.includes(errName) ||
      ((typeof dbCode === 'string' || typeof dbCode === 'number') &&
        rule.codes.includes(dbCode));
    if (!matched) continue;
    const field = dbField(driver);
    const code =
      rule.code === 'UNIQUE_VIOLATION' && field === 'email'
        ? 'EMAIL_TAKEN'
        : rule.code;
    return fieldError(rule.status, code, field, t);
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

function fromHttpException(err: unknown, t: TranslateFn): ResolvedError | null {
  if (!(err instanceof HttpException)) return null;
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

function fromStatusError(err: unknown, t: TranslateFn): ResolvedError | null {
  if (
    !(err instanceof Error) ||
    !('status' in err) ||
    typeof err.status !== 'number'
  ) {
    return null;
  }
  const s = err.status;
  const status = s >= 400 && s < 600 ? s : HttpStatus.INTERNAL_SERVER_ERROR;
  return {
    status,
    code: STATUS_CODES[status] ?? 'HTTP_ERROR',
    message: status < 500 ? err.message : t('INTERNAL_ERROR'),
  };
}

function toError(err: unknown, t: TranslateFn): ResolvedError {
  return (
    fromAppError(err, t) ??
    fromDbError(err, t) ??
    fromHttpException(err, t) ??
    fromStatusError(err, t) ?? {
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      code: 'INTERNAL_ERROR',
      message: t('INTERNAL_ERROR'),
    }
  );
}

@Catch()
export class AppExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(AppExceptionFilter.name);

  private log(line: string, status: number, err: unknown): void {
    if (status >= 500) {
      this.logger.error(line, err instanceof Error ? err.stack : undefined);
      return;
    }
    this.logger.warn(line);
  }

  catch(err: unknown, host: ArgumentsHost): void {
    const hostType =
      typeof host.getType === 'function' ? host.getType<string>() : 'http';
    const requestId = getRequestId();
    const prefix = requestId ? `[${requestId}] ` : '';

    if (hostType !== 'http') {
      const { status, code, message } = toError(err, (k) => k);
      this.log(
        `${prefix}[${hostType.toUpperCase()}] [${status}] ${code}: ${message}`,
        status,
        err,
      );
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
    this.log(line, status, err);

    if (!res || typeof res.status !== 'function') return;
    if (res.headersSent) {
      // end() sẽ khiến client tưởng file tải dở là tải xong
      if (!res.writableEnded) res.destroy();
      return;
    }

    if (status === 503) res.setHeader('Retry-After', RETRY_AFTER_SEC);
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
