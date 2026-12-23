import {
  applyDecorators,
  Body,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Res,
  UploadedFile,
  UseInterceptors,
  type Type,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiConsumes, ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsIn, IsOptional } from 'class-validator';
import type { Response } from 'express';
import { AuditAction } from '@/common/constants';
import { Access, Auditable, ReqUser } from '@/common/decorators';
import type { BaseRecord } from '@/common/entity/base.entity';
import { AppError } from '@/common/errors/app.error';
import { SetTimeout } from '@/common/interceptors/timeout.interceptor';
import type { AuthUser } from '@/common/interfaces/auth-user';
import {
  commitImport,
  errorWorkbook,
  exchangeColumns,
  exportConfig,
  exportToWritable,
  IMPORT_COMMIT_MODES,
  IMPORT_CONFLICT_STRATEGIES,
  importConfig,
  importTemplate,
  validateImport,
  type ConflictStrategy,
  type ExchangeConfig,
  type ImportCommitMode,
  type ImportCommitResult,
  type ImportCheckResult,
  type ImportOption,
  type ImportPayload,
} from '@/infra/exchange/service';
import {
  applyScope,
  type AccessPolicy,
  type ParsedQueryInput,
  type RequestQueryPipe,
} from '@/infra/query/query.pipe';
import type { BaseService } from '@/infra/services/base.service';
import type { BaseControllerConfig } from './base.controller';

export interface UploadedBinaryFile {
  buffer: Buffer;
  originalname?: string;
  mimetype?: string;
  size?: number;
}

export class ImportQueryDto {
  @ApiPropertyOptional({ enum: IMPORT_CONFLICT_STRATEGIES })
  @IsOptional()
  @IsIn(IMPORT_CONFLICT_STRATEGIES)
  onConflict?: ConflictStrategy;

  @ApiPropertyOptional({ enum: IMPORT_COMMIT_MODES })
  @IsOptional()
  @IsIn(IMPORT_COMMIT_MODES)
  mode?: ImportCommitMode;
}

export class ImportDto extends ImportQueryDto {
  @ApiPropertyOptional({ type: 'array', items: { type: 'object' } })
  @IsOptional()
  @IsArray()
  rows?: Record<string, unknown>[];
}

export function toImportPayload(
  file: UploadedBinaryFile | undefined,
  body: ImportDto | undefined,
  query?: ImportQueryDto,
): ImportPayload {
  return {
    buffer: file?.buffer,
    rows: body?.rows,
    onConflict: body?.onConflict ?? query?.onConflict,
    mode: body?.mode ?? query?.mode,
  };
}

const EXCEL_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const UPLOAD = UseInterceptors(
  FileInterceptor('file', {
    limits: {
      fileSize: 10 * 1024 * 1024,
      files: 1,
      fields: 5,
      parts: 6,
      fieldSize: 1024,
    },
  }),
);
const MAX_CONCURRENT_IMPORTS = 2;
const MAX_CONCURRENT_EXPORTS = 2;
const CONSUMES_IMPORT = ApiConsumes('multipart/form-data', 'application/json');

/**
 * Đếm theo lượt chạy thật chứ không theo request: request hết giờ hoặc bị ngắt thì việc vẫn còn chạy.
 * Nhập và xuất đếm riêng để client tải chậm không chặn người đang nhập.
 */
function limitConcurrency(max: number) {
  let active = 0;
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (active >= max) throw AppError.serviceUnavailable('EXCHANGE_BUSY');
    active++;
    try {
      return await work();
    } finally {
      active--;
    }
  };
}

const runImport = limitConcurrency(MAX_CONCURRENT_IMPORTS);
const runExport = limitConcurrency(MAX_CONCURRENT_EXPORTS);

type ExchangeRouteName =
  | 'importTemplate'
  | 'importValidate'
  | 'importErrors'
  | 'importCommit'
  | 'exportXlsx';

function setWorkbookHeaders(
  res: Response,
  fileName: string,
  byteLength?: number,
): void {
  res.setHeader('Content-Type', EXCEL_CONTENT_TYPE);
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${encodeURIComponent(fileName)}"`,
  );
  if (byteLength !== undefined) res.setHeader('Content-Length', byteLength);
}

function sendWorkbook(res: Response, fileName: string, buf: Buffer): void {
  setWorkbookHeaders(res, fileName, buf.length);
  res.end(buf);
}

function exchangeAccess(
  isExport: boolean,
  access?: AccessPolicy,
): AccessPolicy['read'] {
  if (!isExport) return access?.import?.length ? access.import : access?.write;
  const exportAccess = access?.export;
  if (exportAccess === 'public' || exportAccess?.length) return exportAccess;
  return access?.read;
}

function ExchangeRoute<E extends BaseRecord>(
  route: ExchangeRouteName,
  config: Pick<BaseControllerConfig<E>, 'access' | 'export'> & {
    import?: ImportOption<E, never>;
    dto?: { import?: unknown };
  },
): MethodDecorator {
  const isExport = route === 'exportXlsx';
  const enabled = isExport
    ? Boolean(exportConfig(config.export))
    : Boolean(importConfig(config.import) && config.dto?.import);
  if (!enabled) return applyDecorators();

  const authDec = Access(exchangeAccess(isExport, config.access));

  const longTimeout = SetTimeout(120_000);
  const specs: Record<ExchangeRouteName, MethodDecorator[]> = {
    importTemplate: [Get('import/template')],
    importValidate: [
      Post('import/validate'),
      HttpCode(HttpStatus.OK),
      longTimeout,
      UPLOAD,
      CONSUMES_IMPORT,
    ],
    importErrors: [
      Post('import/errors.xlsx'),
      HttpCode(HttpStatus.OK),
      longTimeout,
      UPLOAD,
      CONSUMES_IMPORT,
    ],
    importCommit: [
      Post('import/commit'),
      HttpCode(HttpStatus.OK),
      longTimeout,
      UPLOAD,
      Auditable({ action: AuditAction.CREATE }),
      CONSUMES_IMPORT,
    ],
    exportXlsx: [Get('export.xlsx'), longTimeout],
  };

  return applyDecorators(authDec, ...specs[route]);
}

export function addExchangeRoutes<
  E extends BaseRecord,
  C extends object,
  U extends object,
  CD extends object,
  I extends object,
>(
  CrudBase: Type<{ readonly service: BaseService<E, C, U> }>,
  config: BaseControllerConfig<E, C, U, CD, I>,
  queryPipe: RequestQueryPipe<E>,
): Type<{ readonly service: BaseService<E, C, U> }> {
  const slug = config.tag ?? config.entity.name.toLowerCase();
  const exchangeCfg = config as ExchangeConfig<E, I>;

  class ExchangeHost extends CrudBase {
    @ExchangeRoute('importTemplate', config)
    async importTemplate(@Res() res: Response): Promise<void> {
      const buf = await importTemplate(exchangeCfg);
      sendWorkbook(res, `mau-nhap-${slug}.xlsx`, buf);
    }

    @ExchangeRoute('importValidate', config)
    importValidate(
      @ReqUser() user: AuthUser,
      @UploadedFile() file: UploadedBinaryFile | undefined,
      @Body() body: ImportDto,
      @Query() query: ImportQueryDto,
    ): Promise<ImportCheckResult<I>> {
      const payload = toImportPayload(file, body, query);
      return runImport(() =>
        validateImport(payload, exchangeCfg, this.service.repo, user),
      );
    }

    @ExchangeRoute('importErrors', config)
    async importErrors(
      @UploadedFile() file: UploadedBinaryFile | undefined,
      @Body() body: ImportDto,
      @Query() query: ImportQueryDto,
      @Res() res: Response,
    ): Promise<void> {
      const user = (res.req as { user?: AuthUser } | undefined)
        ?.user as AuthUser;
      const payload = toImportPayload(file, body, query);
      const buf = await runImport(() =>
        errorWorkbook(payload, exchangeCfg, this.service.repo, user),
      );
      sendWorkbook(res, `loi-nhap-${slug}.xlsx`, buf);
    }

    @ExchangeRoute('importCommit', config)
    importCommit(
      @ReqUser() user: AuthUser,
      @UploadedFile() file: UploadedBinaryFile | undefined,
      @Body() body: ImportDto,
      @Query() query: ImportQueryDto,
    ): Promise<ImportCommitResult> {
      const payload = toImportPayload(file, body, query);
      return runImport(() =>
        commitImport(payload, exchangeCfg, this.service, user),
      );
    }

    @ExchangeRoute('exportXlsx', config)
    async exportXlsx(
      @ReqUser() user: AuthUser | undefined,
      @Query(queryPipe) parsed: ParsedQueryInput<E>,
      @Res() res: Response,
    ): Promise<void> {
      const cols = exchangeColumns(exchangeCfg, 'export');
      if (!cols.length) {
        throw AppError.badRequest('EXPORT_COLUMNS_NOT_CONFIGURED');
      }
      const query = applyScope(parsed, config, user);
      const exportCfg = exportConfig(config.export);
      await runExport(() => {
        setWorkbookHeaders(res, exportCfg?.fileName ?? `${slug}.xlsx`);
        return exportToWritable({
          stream: res,
          cols,
          query,
          resource: exchangeCfg,
          repo: this.service.repo,
        });
      });
    }
  }

  Object.defineProperty(ExchangeHost, 'name', {
    value: `${config.entity.name}ExchangeController`,
  });
  return ExchangeHost;
}
