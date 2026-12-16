import { AsyncLocalStorage } from 'node:async_hooks';
import type { ValidationError } from '@nestjs/common';
import type { ErrorDetail } from './errors/app.error';

const traceStore = new AsyncLocalStorage<string>();

export const getRequestId = (): string | undefined => traceStore.getStore();

export const runWithRequestId = <T>(requestId: string, fn: () => T): T =>
  traceStore.run(requestId, fn);

export function readProp(target: object, key: string): unknown {
  return (target as Record<string, unknown>)[key];
}

export function isPlainObject(val: unknown): val is Record<string, unknown> {
  if (typeof val !== 'object' || val === null) return false;
  const proto: unknown = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

export function stripUndefined<T extends object>(target: T): T {
  const rec = target as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (rec[key] === undefined) delete rec[key];
  }
  return target;
}

const SENSITIVE_KEY_RE =
  /^(password|newpassword|oldpassword|currentpassword|secret|token|refreshtoken|accesstoken|pincode|pin|hash|authorization|cookie)$/i;

export function redactSensitive(val: unknown, depth = 0): unknown {
  if (depth > 5 || val === null || typeof val !== 'object') return val;
  if (Buffer.isBuffer(val) || val instanceof Date) return val;
  if (Array.isArray(val)) {
    return val.map((item) => redactSensitive(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    out[k] = SENSITIVE_KEY_RE.test(k)
      ? '[REDACTED]'
      : redactSensitive(v, depth + 1);
  }
  return out;
}

export interface FlattenOptions {
  parentPath?: string;
  mapWhitelistCode?: boolean;
}

export function flattenErrors(
  errors: ValidationError[],
  options?: FlattenOptions,
): ErrorDetail[] {
  const parentPath = options?.parentPath ?? '';
  const mapWhitelistCode = Boolean(options?.mapWhitelistCode);
  const details: ErrorDetail[] = [];

  for (const err of errors) {
    const field = parentPath ? `${parentPath}.${err.property}` : err.property;
    if (err.constraints) {
      for (const [rule, message] of Object.entries(err.constraints)) {
        details.push({
          field,
          code:
            mapWhitelistCode && rule === 'whitelistValidation'
              ? 'FIELD_NOT_ALLOWED'
              : rule,
          message,
        });
      }
    }
    if (err.children?.length) {
      details.push(
        ...flattenErrors(err.children, {
          parentPath: field,
          mapWhitelistCode,
        }),
      );
    }
  }

  return details;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}
