import type { Type } from '@nestjs/common';
import type { EntityManager } from '@mikro-orm/core';
import type { BaseEntity } from '@/common/entity/base.entity';
import type { ErrorDetail } from '@/common/errors/app.error';
import type { IAuthUser } from '@/common/interfaces/auth-user.interface';
import type { ColumnDef } from '@/infra/excel/workbook';
import type { QueryParseConfig } from '@/infra/query/query-parser';

export type ImportConflictStrategy = 'upsert' | 'skip' | 'error';
export type ImportCommitMode = 'all-or-nothing' | 'partial';

export interface RowIssue extends ErrorDetail {
  rowIndex?: number;
}

export type ImportRow<C extends object = Record<string, unknown>> =
  | {
      rowNumber: number;
      status: 'VALID';
      raw: Record<string, unknown>;
      data: C;
    }
  | {
      rowNumber: number;
      status: 'EXISTS_WILL_UPDATE';
      raw: Record<string, unknown>;
      data: C;
      existingId: string;
    }
  | {
      rowNumber: number;
      status: 'EXISTS_WILL_SKIP';
      raw: Record<string, unknown>;
      data: C;
    }
  | {
      rowNumber: number;
      status: 'INVALID' | 'DUPLICATE_IN_FILE';
      raw: Record<string, unknown>;
      errors: ErrorDetail[];
    };

export interface ImportSummary {
  total: number;
  valid: number;
  invalid: number;
  willCreate: number;
  willUpdate: number;
  willSkip: number;
}

export interface ImportValidationResult<
  C extends object = Record<string, unknown>,
> {
  summary: ImportSummary;
  rows: ImportRow<C>[];
}

export interface ImportCommitResult {
  created: number;
  updated: number;
  skipped: number;
  failed: number;
}

export interface ImportContext<E extends BaseEntity> {
  user: IAuthUser;
  tx?: EntityManager;
  existing: ReadonlyMap<string, E>;
  mode: ImportCommitMode;
}

export interface ImportConfig<E extends BaseEntity, I extends object> {
  enabled?: boolean;
  onConflict?: ImportConflictStrategy;
  mode?: ImportCommitMode;
  chunkSize?: number;
  validateBatch?: (
    rows: I[],
    ctx: ImportContext<E>,
  ) => Promise<RowIssue[]> | RowIssue[];
  beforeSave?: (
    rows: I[],
    ctx: ImportContext<E>,
  ) => Promise<object[]> | object[];
  afterCommit?: (
    result: ImportCommitResult,
    ctx: { user: IAuthUser },
  ) => Promise<void> | void;
}

export interface ExportConfig {
  enabled?: boolean;
  fileName?: string;
  batchSize?: number;
}

export type ImportOption<E extends BaseEntity, I extends object> =
  | boolean
  | ImportConfig<E, I>;

export type ExportOption = boolean | ExportConfig;

export function resolveImportConfig<E extends BaseEntity, I extends object>(
  opt?: ImportOption<E, I>,
): ImportConfig<E, I> | null {
  if (!opt) return null;
  if (opt === true) return { enabled: true };
  return opt.enabled === false ? null : { ...opt, enabled: true };
}

export function resolveExportConfig(opt?: ExportOption): ExportConfig | null {
  if (!opt) return null;
  if (opt === true) return { enabled: true };
  return opt.enabled === false ? null : { ...opt, enabled: true };
}

export interface ImportPayload {
  buffer?: Buffer;
  rows?: Record<string, unknown>[];
  onConflict?: ImportConflictStrategy;
  mode?: ImportCommitMode;
}

export interface ExchangeConfig<
  E extends BaseEntity,
  I extends object = Partial<E>,
> extends QueryParseConfig<E> {
  entity: Type<E>;
  dto?: { condition?: Type<unknown>; import?: Type<I> };
  columns?: Partial<Record<keyof E & string, ColumnDef>> &
    Record<string, ColumnDef>;
  import?: ImportOption<E, I>;
  export?: ExportOption;
}
