import { IsArray, IsIn, IsOptional } from 'class-validator';
import type {
  ImportCommitMode,
  ImportConflictStrategy,
  ImportPayload,
} from '@/infra/exchange/exchange.types';

export interface UploadedBinaryFile {
  buffer: Buffer;
  originalname?: string;
  mimetype?: string;
  size?: number;
}

export class ImportRequestDto {
  @IsOptional()
  @IsArray()
  rows?: Record<string, unknown>[];

  @IsOptional()
  @IsIn(['upsert', 'skip', 'error'])
  onConflict?: ImportConflictStrategy;

  @IsOptional()
  @IsIn(['all-or-nothing', 'partial'])
  mode?: ImportCommitMode;
}

export function toImportPayload(
  file: UploadedBinaryFile | undefined,
  body: ImportRequestDto | undefined,
  rawQuery?: Record<string, unknown>,
): ImportPayload {
  const qConflict = rawQuery?.onConflict;
  const qMode = rawQuery?.mode;
  return {
    buffer: file?.buffer,
    rows: body?.rows,
    onConflict:
      body?.onConflict ??
      (qConflict === 'upsert' || qConflict === 'skip' || qConflict === 'error'
        ? qConflict
        : undefined),
    mode:
      body?.mode ??
      (qMode === 'all-or-nothing' || qMode === 'partial' ? qMode : undefined),
  };
}
