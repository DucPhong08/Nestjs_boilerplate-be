import {
  applyDecorators,
  Body,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Query,
  type Type,
} from '@nestjs/common';
import {
  ApiBody,
  ApiExtraModels,
  ApiProperty,
  ApiQuery,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { Type as TransformType } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsObject,
  IsString,
  ValidateNested,
} from 'class-validator';
import { AuditAction } from '@/common/constants';
import { Access, Auditable, ReqUser } from '@/common/decorators';
import type { BaseRecord } from '@/common/entity/base.entity';
import type { AuthUser } from '@/common/interfaces/auth-user';
import type { ColumnDef } from '@/infra/excel/workbook';
import {
  exportConfig,
  importConfig,
  type ExportOption,
  type ImportOption,
} from '@/infra/exchange/service';
import {
  applyScope,
  RequestQueryPipe,
  scopeClause,
  SelectQueryPipe,
  type AccessPolicy,
  type ParsedQueryInput,
  type ParsedSelectInput,
  type QueryPolicy,
  type ScopeFn,
} from '@/infra/query/query.pipe';
import {
  ABSOLUTE_MAX_LIMIT,
  type ActionContext,
  type BulkResult,
  type PageResult,
  type WhereFilter,
} from '@/infra/repositories/common/repository';
import type { BaseService } from '@/infra/services/base.service';
import { addExchangeRoutes } from './exchange.routes';

const READ_ROUTES = ['getPage', 'getMany', 'getOne', 'getById'] as const;
const OPT_IN_ONE_ROUTES = ['getOne', 'updateOne', 'deleteOne'] as const;

export type OptInOneRoute = (typeof OPT_IN_ONE_ROUTES)[number];
export type RouteName =
  | (typeof READ_ROUTES)[number]
  | 'create'
  | 'updateById'
  | 'updateOne'
  | 'updateMany'
  | 'deleteById'
  | 'deleteOne'
  | 'deleteMany'
  | 'restore';

export interface BaseControllerConfig<
  E extends BaseRecord,
  C extends object = Partial<E>,
  U extends object = Partial<E>,
  CD extends object = Partial<E>,
  I extends object = C,
> {
  entity: Type<E>;
  tag?: string;
  softDelete?: boolean;
  dto?: {
    create?: Type<C>;
    update?: Type<U>;
    condition?: Type<CD>;
    import?: Type<I>;
  };
  routes?: {
    only?: readonly RouteName[];
    except?: readonly RouteName[];
    include?: readonly OptInOneRoute[];
  };
  access?: AccessPolicy;
  query?: QueryPolicy<E>;
  scope?: ScopeFn<E>;
  columns?: Record<string, ColumnDef>;
  import?: ImportOption<E, I>;
  export?: ExportOption;
}

const READ_SET = new Set<string>(READ_ROUTES);
const OPT_IN_ONE = new Set<string>(OPT_IN_ONE_ROUTES);
const COUNT_SCHEMA = {
  type: 'object',
  required: ['count'],
  properties: { count: { type: 'integer' } },
};

interface RouteWireContext<E extends BaseRecord> {
  entity: Type<unknown>;
  CreateDto: Type<unknown>;
  UpdateDto: Type<unknown>;
  BulkUpdateDto: Type<unknown>;
  ConditionDto?: Type<unknown>;
  queryPipe: RequestQueryPipe<E>;
  selectPipe: SelectQueryPipe<E>;
}

function okEnvelope(
  data: Record<string, unknown>,
  status = HttpStatus.OK,
): MethodDecorator {
  return ApiResponse({
    status,
    schema: {
      type: 'object',
      required: ['success', 'data'],
      properties: { success: { type: 'boolean', enum: [true] }, data },
    },
  });
}

interface RouteSpec {
  decorators: MethodDecorator[];
  paramTypes?: unknown[];
}

interface RouteSpecCtx {
  CreateDto: Type<unknown>;
  UpdateDto: Type<unknown>;
  BulkUpdateDto: Type<unknown>;
  ref: Record<string, unknown>;
  filterDoc: MethodDecorator[];
  okEntity: MethodDecorator;
}

const NOT_FOUND_RES = ApiResponse({ status: HttpStatus.NOT_FOUND });
const NO_CONTENT: MethodDecorator[] = [
  HttpCode(HttpStatus.NO_CONTENT),
  ApiResponse({ status: HttpStatus.NO_CONTENT }),
];
const OK_COUNT = okEnvelope(COUNT_SCHEMA);
const AUDIT_CREATE = Auditable({ action: AuditAction.CREATE });
const AUDIT_UPDATE = Auditable({ action: AuditAction.UPDATE });
const AUDIT_DELETE = Auditable({ action: AuditAction.DELETE });

const ROUTE_SPECS: Record<RouteName, (s: RouteSpecCtx) => RouteSpec> = {
  getPage: (s) => ({
    decorators: [
      Get(),
      ...s.filterDoc,
      okEnvelope({
        type: 'object',
        required: ['data', 'total', 'page', 'limit', 'totalPages'],
        properties: {
          data: { type: 'array', items: s.ref },
          total: { type: 'integer' },
          page: { type: 'integer' },
          limit: { type: 'integer' },
          totalPages: { type: 'integer' },
        },
      }),
    ],
  }),
  getMany: (s) => ({
    decorators: [
      Get('many'),
      ...s.filterDoc,
      okEnvelope({ type: 'array', items: s.ref }),
    ],
  }),
  getOne: (s) => ({
    decorators: [Get('one'), ...s.filterDoc, s.okEntity, NOT_FOUND_RES],
  }),
  getById: (s) => ({
    decorators: [Get(':id'), s.okEntity, NOT_FOUND_RES],
  }),
  create: (s) => ({
    paramTypes: [Object, s.CreateDto],
    decorators: [
      Post(),
      AUDIT_CREATE,
      ApiBody({ type: s.CreateDto }),
      okEnvelope(s.ref, HttpStatus.CREATED),
    ],
  }),
  updateOne: (s) => ({
    paramTypes: [Object, Object, s.UpdateDto],
    decorators: [
      Put('one'),
      AUDIT_UPDATE,
      ...s.filterDoc,
      ApiBody({ type: s.UpdateDto }),
      s.okEntity,
    ],
  }),
  updateMany: (s) => ({
    paramTypes: [Object, s.BulkUpdateDto],
    decorators: [
      Put('bulk'),
      AUDIT_UPDATE,
      ApiBody({ type: s.BulkUpdateDto }),
      OK_COUNT,
    ],
  }),
  deleteOne: (s) => ({
    decorators: [Delete('one'), AUDIT_DELETE, ...s.filterDoc, ...NO_CONTENT],
  }),
  deleteMany: () => ({
    decorators: [
      Delete('bulk'),
      AUDIT_DELETE,
      ApiBody({ type: DeleteManyDto }),
      OK_COUNT,
    ],
  }),
  restore: (s) => ({
    decorators: [
      Post(':id/restore'),
      HttpCode(HttpStatus.OK),
      AUDIT_UPDATE,
      s.okEntity,
    ],
  }),
  updateById: (s) => ({
    paramTypes: [Object, String, s.UpdateDto],
    decorators: [
      Put(':id'),
      AUDIT_UPDATE,
      ApiBody({ type: s.UpdateDto }),
      s.okEntity,
      NOT_FOUND_RES,
    ],
  }),
  deleteById: () => ({
    decorators: [Delete(':id'), AUDIT_DELETE, ...NO_CONTENT, NOT_FOUND_RES],
  }),
};

function isRouteEnabled<E extends BaseRecord>(
  route: RouteName,
  config: Pick<BaseControllerConfig<E>, 'softDelete' | 'routes'>,
): boolean {
  if (route === 'restore' && !config.softDelete) return false;
  if (config.routes?.only) return config.routes.only.includes(route);
  if (config.routes?.except?.includes(route)) return false;
  if (
    OPT_IN_ONE.has(route) &&
    !config.routes?.include?.includes(route as OptInOneRoute)
  ) {
    return false;
  }
  return true;
}

function routeAccess(
  route: RouteName,
  access?: AccessPolicy,
): AccessPolicy['read'] {
  if (route === 'restore') return access?.restore;
  if (READ_SET.has(route)) return access?.read;
  return access?.write;
}

function BaseRoute<E extends BaseRecord>(
  route: RouteName,
  config: Pick<BaseControllerConfig<E>, 'softDelete' | 'routes' | 'access'>,
  ctx: RouteWireContext<E>,
): MethodDecorator {
  if (!isRouteEnabled(route, config)) return applyDecorators();

  const ref = { $ref: getSchemaPath(ctx.entity) };
  const filterDoc = ctx.ConditionDto
    ? [
        ApiQuery({
          name: 'filter',
          required: false,
          style: 'deepObject',
          explode: true,
          type: ctx.ConditionDto,
        }),
      ]
    : [];
  const { decorators, paramTypes } = ROUTE_SPECS[route]({
    CreateDto: ctx.CreateDto,
    UpdateDto: ctx.UpdateDto,
    BulkUpdateDto: ctx.BulkUpdateDto,
    ref,
    filterDoc,
    okEntity: okEnvelope(ref),
  });

  const authDec = Access(routeAccess(route, config.access));
  // Ghi đè design:paramtypes thủ công vì ValidationPipe cần kiểu DTO sinh động lúc runtime thay cho generic C/U.
  const paramDec: MethodDecorator = (target, key) => {
    if (paramTypes) {
      Reflect.defineMetadata('design:paramtypes', paramTypes, target, key);
    }
  };

  return applyDecorators(paramDec, authDec, ...decorators);
}

class EmptyDto {}

export class DeleteManyDto {
  @ApiProperty({ type: [String], maxItems: ABSOLUTE_MAX_LIMIT })
  @IsArray()
  @IsString({ each: true })
  @ArrayMinSize(1)
  @ArrayMaxSize(ABSOLUTE_MAX_LIMIT)
  ids!: string[];
}

function bulkUpdateDto<U extends object>(
  UpdateDto: Type<U>,
  entityName: string,
): Type<{ ids: string[]; data: U }> {
  class BulkUpdateDto {
    @ApiProperty({ type: [String], maxItems: ABSOLUTE_MAX_LIMIT })
    @IsArray()
    @IsString({ each: true })
    @ArrayMinSize(1)
    @ArrayMaxSize(ABSOLUTE_MAX_LIMIT)
    ids!: string[];

    @ApiProperty({ type: () => UpdateDto })
    @IsObject()
    @ValidateNested()
    @TransformType(() => UpdateDto)
    data!: U;
  }
  Object.defineProperty(BulkUpdateDto, 'name', {
    value: `BulkUpdate${entityName}Dto`,
  });
  return BulkUpdateDto;
}

function scopedAction<E extends BaseRecord>(
  config: Pick<BaseControllerConfig<E>, 'scope'>,
  user: AuthUser,
): ActionContext<E> {
  const scope = scopeClause(config.scope, user);
  return { user, ...(scope && { scope }) };
}

function crudHost<
  E extends BaseRecord,
  C extends object,
  U extends object,
  CD extends object,
  I extends object,
>(
  config: BaseControllerConfig<E, C, U, CD, I>,
  ctx: RouteWireContext<E>,
  extraModels: Type<unknown>[],
): Type<{ readonly service: BaseService<E, C, U> }> {
  @ApiExtraModels(...extraModels)
  class CrudControllerHost {
    constructor(public readonly service: BaseService<E, C, U>) {
      if (
        config.softDelete &&
        service?.repo &&
        !service.repo.supportsSoftDelete
      ) {
        throw new Error(
          `BaseController(${config.entity.name}) bật softDelete nhưng repository không hỗ trợ softDelete.`,
        );
      }
    }

    @BaseRoute('getPage', config, ctx)
    getPage(
      @ReqUser() user: AuthUser | undefined,
      @Query(ctx.queryPipe) parsed: ParsedQueryInput<E>,
    ): Promise<PageResult<E>> {
      const q = applyScope(parsed, config, user);
      return this.service.getPage(q.where, q);
    }

    @BaseRoute('getMany', config, ctx)
    getMany(
      @ReqUser() user: AuthUser | undefined,
      @Query(ctx.queryPipe) parsed: ParsedQueryInput<E>,
    ): Promise<E[]> {
      const q = applyScope(parsed, config, user);
      return this.service.getMany(q.where, q);
    }

    @BaseRoute('getOne', config, ctx)
    getOne(
      @ReqUser() user: AuthUser | undefined,
      @Query(ctx.queryPipe) parsed: ParsedQueryInput<E>,
    ): Promise<E> {
      const q = applyScope(parsed, config, user);
      return this.service.getOne(q.where, {
        withDeleted: q.withDeleted,
        ...(q.select && { select: q.select }),
        ...(parsed.hasExplicitSort && { sort: q.sort }),
      });
    }

    @BaseRoute('getById', config, ctx)
    getById(
      @ReqUser() user: AuthUser | undefined,
      @Param('id') id: string,
      @Query(ctx.selectPipe) parsed: ParsedSelectInput<E>,
    ): Promise<E> {
      return this.service.getById(id, applyScope(parsed, config, user));
    }

    @BaseRoute('restore', config, ctx)
    restore(@ReqUser() user: AuthUser, @Param('id') id: string): Promise<E> {
      return this.service.restore(id, scopedAction(config, user));
    }

    @BaseRoute('create', config, ctx)
    create(@ReqUser() user: AuthUser, @Body() body: C): Promise<E> {
      return this.service.create(body, { user });
    }

    @BaseRoute('updateOne', config, ctx)
    updateOne(
      @ReqUser() u: AuthUser,
      @Query(ctx.queryPipe) parsed: ParsedQueryInput<E>,
      @Body() b: U,
    ): Promise<E> {
      return this.service.updateOne(parsed.where, b, scopedAction(config, u));
    }

    @BaseRoute('updateMany', config, ctx)
    updateMany(
      @ReqUser() u: AuthUser,
      @Body() b: { ids: string[]; data: U },
    ): Promise<BulkResult> {
      return this.service.updateMany(
        { [this.service.repo.idField]: { $in: b.ids } } as WhereFilter<E>,
        b.data,
        scopedAction(config, u),
      );
    }

    @BaseRoute('deleteOne', config, ctx)
    deleteOne(
      @ReqUser() u: AuthUser,
      @Query(ctx.queryPipe) parsed: ParsedQueryInput<E>,
    ): Promise<void> {
      return this.service.deleteOne(parsed.where, scopedAction(config, u));
    }

    @BaseRoute('deleteMany', config, ctx)
    deleteMany(
      @ReqUser() u: AuthUser,
      @Body() b: DeleteManyDto,
    ): Promise<BulkResult> {
      return this.service.deleteMany(
        { [this.service.repo.idField]: { $in: b.ids } } as WhereFilter<E>,
        scopedAction(config, u),
      );
    }

    @BaseRoute('updateById', config, ctx)
    updateById(
      @ReqUser() u: AuthUser,
      @Param('id') id: string,
      @Body() b: U,
    ): Promise<E> {
      return this.service.updateById(id, b, scopedAction(config, u));
    }

    @BaseRoute('deleteById', config, ctx)
    deleteById(@ReqUser() u: AuthUser, @Param('id') id: string): Promise<void> {
      return this.service.deleteById(id, scopedAction(config, u));
    }
  }

  if (config.tag) ApiTags(config.tag)(CrudControllerHost);
  Object.defineProperty(CrudControllerHost, 'name', {
    value: `${config.entity.name}BaseController`,
  });
  return CrudControllerHost;
}

export function BaseController<
  E extends BaseRecord,
  C extends object = Partial<E>,
  U extends object = Partial<E>,
  CD extends object = Partial<E>,
  I extends object = C,
>(
  rawConfig: BaseControllerConfig<E, C, U, CD, I>,
): Type<{ readonly service: BaseService<E, C, U> }> {
  const importEnabled = Boolean(importConfig(rawConfig.import));
  const exportEnabled = Boolean(exportConfig(rawConfig.export));
  if (importEnabled && !rawConfig.dto?.import) {
    throw new Error(
      `BaseController(${rawConfig.entity.name}) bật import nhưng thiếu khai báo dto.import.`,
    );
  }

  const config: BaseControllerConfig<E, C, U, CD, I> = {
    ...rawConfig,
    softDelete: Boolean(rawConfig.softDelete),
  };

  const CreateDto = (config.dto?.create ?? EmptyDto) as Type<C>;
  const UpdateDto = (config.dto?.update ?? EmptyDto) as Type<U>;
  const ConditionDto = config.dto?.condition as Type<unknown> | undefined;
  const BulkUpdateDto = bulkUpdateDto(UpdateDto, config.entity.name);
  const extraModels: Type<unknown>[] = [
    config.entity,
    ...(ConditionDto ? [ConditionDto] : []),
    ...(config.dto?.import ? [config.dto.import] : []),
  ];

  const queryPipe = new RequestQueryPipe(config);
  const selectPipe = new SelectQueryPipe(config);
  const CrudHost = crudHost(
    config,
    {
      entity: config.entity,
      CreateDto,
      UpdateDto,
      BulkUpdateDto,
      ConditionDto,
      queryPipe,
      selectPipe,
    },
    extraModels,
  );

  return importEnabled || exportEnabled
    ? addExchangeRoutes(CrudHost, config, queryPipe)
    : CrudHost;
}
