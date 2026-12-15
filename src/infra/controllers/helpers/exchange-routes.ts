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
import { ApiConsumes } from '@nestjs/swagger';
import type { Response } from 'express';
import { AuditAction } from '@/common/constants/audit.constant';
import { Role } from '@/common/constants/role.constant';
import { Auditable } from '@/common/decorators/auditable.decorator';
import { Authorize } from '@/common/decorators/authorize.decorator';
import { Public } from '@/common/decorators/public.decorator';
import { ReqUser } from '@/common/decorators/request-user.decorator';
import { SetTimeout } from '@/common/interceptors/timeout.interceptor';
import type { BaseEntity } from '@/common/entity/base.entity';
import { AppError } from '@/common/errors/app.error';
import type { IAuthUser } from '@/common/interfaces/auth-user.interface';
import {
  buildImportErrorWorkbook,
  buildImportTemplate,
  commitImport,
  exportToWritable,
  resolveExchangeColumns,
  validateImport,
} from '@/infra/exchange/exchange.service';
import {
  resolveExportConfig,
  resolveImportConfig,
  type ImportCommitResult,
  type ImportValidationResult,
} from '@/infra/exchange/exchange.types';
import { parseQuery } from '@/infra/query/query-parser';
import type { BaseService } from '@/infra/services/base.service';
import type { BaseControllerConfig } from '../base-controller.types';
import {
  ImportRequestDto,
  toImportPayload,
  type UploadedBinaryFile,
} from '../dto/import-request.dto';

const EXCEL_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const UPLOAD = UseInterceptors(
  FileInterceptor('file', { limits: { fileSize: 10 * 1024 * 1024 } }),
);
const CONSUMES_IMPORT = ApiConsumes('multipart/form-data', 'application/json');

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

function ExchangeRoute<
  E extends BaseEntity,
  C extends object,
  U extends object,
  CD extends object,
  I extends object,
>(
  route: ExchangeRouteName,
  config: BaseControllerConfig<E, C, U, CD, I>,
): MethodDecorator {
  const isExport = route === 'exportXlsx';
  const enabled = isExport
    ? Boolean(resolveExportConfig(config.export))
    : Boolean(resolveImportConfig(config.import) && config.dto?.import);
  if (!enabled) return applyDecorators();

  const policy = isExport
    ? config.access?.export === 'public'
      ? 'public'
      : config.access?.export?.length
        ? [...config.access.export]
        : config.access?.read === 'public'
          ? 'public'
          : config.access?.read?.length
            ? [...config.access.read]
            : [Role.ADMIN]
    : config.access?.import?.length
      ? [...config.access.import]
      : config.access?.write?.length
        ? [...config.access.write]
        : [Role.ADMIN];
  const authDec = policy === 'public' ? Public() : Authorize(...policy);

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

export function mountExchangeRoutes<
  E extends BaseEntity,
  C extends object,
  U extends object,
  CD extends object,
  I extends object,
>(
  CrudBase: Type<{ readonly service: BaseService<E, C, U> }>,
  config: BaseControllerConfig<E, C, U, CD, I>,
): Type<{ readonly service: BaseService<E, C, U> }> {
  const slug = config.tag ?? config.entity.name.toLowerCase();

  class ExchangeControllerHost extends CrudBase {
    @ExchangeRoute('importTemplate', config)
    async importTemplate(@Res() res: Response): Promise<void> {
      const buf = await buildImportTemplate(config);
      sendWorkbook(res, `mau-nhap-${slug}.xlsx`, buf);
    }

    @ExchangeRoute('importValidate', config)
    importValidate(
      @ReqUser() user: IAuthUser,
      @UploadedFile() file: UploadedBinaryFile | undefined,
      @Body() body: ImportRequestDto,
      @Query() raw: Record<string, unknown>,
    ): Promise<ImportValidationResult<I>> {
      const payload = toImportPayload(file, body, raw);
      return validateImport(payload, config, this.service.repo, user);
    }

    @ExchangeRoute('importErrors', config)
    async importErrors(
      @ReqUser() user: IAuthUser,
      @UploadedFile() file: UploadedBinaryFile | undefined,
      @Body() body: ImportRequestDto,
      @Res() res: Response,
    ): Promise<void> {
      const buf = await buildImportErrorWorkbook(
        toImportPayload(file, body),
        config,
        this.service.repo,
        user,
      );
      sendWorkbook(res, `loi-nhap-${slug}.xlsx`, buf);
    }

    @ExchangeRoute('importCommit', config)
    importCommit(
      @ReqUser() user: IAuthUser,
      @UploadedFile() file: UploadedBinaryFile | undefined,
      @Body() body: ImportRequestDto,
      @Query() raw: Record<string, unknown>,
    ): Promise<ImportCommitResult> {
      const payload = toImportPayload(file, body, raw);
      return commitImport(payload, config, this.service.repo, user);
    }

    @ExchangeRoute('exportXlsx', config)
    async exportXlsx(
      @ReqUser() user: IAuthUser | undefined,
      @Query() raw: Record<string, unknown>,
      @Res() res: Response,
    ): Promise<void> {
      const cols = resolveExchangeColumns(config, 'export');
      if (!cols.length) {
        throw AppError.badRequest('EXPORT_COLUMNS_NOT_CONFIGURED');
      }
      const exportCfg = resolveExportConfig(config.export);
      setWorkbookHeaders(res, exportCfg?.fileName ?? `${slug}.xlsx`);
      await exportToWritable({
        stream: res,
        cols,
        query: parseQuery(raw, config, user),
        resource: config,
        repo: this.service.repo,
      });
    }
  }

  Object.defineProperty(ExchangeControllerHost, 'name', {
    value: `${config.entity.name}ExchangeController`,
  });
  return ExchangeControllerHost;
}
