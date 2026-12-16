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
  ArrayMinSize,
  IsArray,
  IsObject,
  IsString,
  ValidateNested,
} from 'class-validator';
import { AuditAction, Role } from '@/common/constants';
import { Auditable, Authorize, Public, ReqUser } from '@/common/decorators';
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
  resolveScopeClause,
  SelectQueryPipe,
  type AccessPolicy,
  type ParsedQueryInput,
  type ParsedSelectInput,
  type QueryPolicy,
} from '@/infra/query/query.pipe';
import type {
  ActionContext,
  BulkResult,
  PageResult,
  WhereFilter,
} from '@/infra/repositories/common/repository';
import type { BaseService } from '@/infra/services/base.service';
import { addExchangeRoutes } from './exchange.routes';

export const READ_ROUTES = ['getPage', 'getMany', 'getOne', 'getById'] as const;
export const OPT_IN_ONE_ROUTES = ['getOne', 'updateOne', 'deleteOne'] as const;
export const WRITE_ROUTES = [
  'create',
  'updateById',
  'updateOne',
  'updateMany',
  'deleteById',
  'deleteOne',
  'deleteMany',
  'restore',
] as const;
export const ROUTE_NAMES = [...READ_ROUTES, ...WRITE_ROUTES] as const;

export type ReadRoute = (typeof READ_ROUTES)[number];
export type WriteRoute = (typeof WRITE_ROUTES)[number];
export type OptInOneRoute = (typeof OPT_IN_ONE_ROUTES)[number];
export type RouteName = (typeof ROUTE_NAMES)[number];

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
  scope?: (user?: AuthUser) => WhereFilter<E>;
  columns?: Partial<Record<keyof E & string, ColumnDef>> &
    Record<string, ColumnDef>;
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

interface RouteMeta {
  decorators: MethodDecorator[];
  paramTypes?: unknown[];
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

function routeMeta<E extends BaseRecord>(
  route: RouteName,
  ctx: RouteWireContext<E>,
): RouteMeta {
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
  const notFound = ApiResponse({ status: HttpStatus.NOT_FOUND });
  const noContent = [
    HttpCode(HttpStatus.NO_CONTENT),
    ApiResponse({ status: HttpStatus.NO_CONTENT }),
  ];
  const okEntity = okEnvelope(ref);
  const okCount = okEnvelope(COUNT_SCHEMA);
  const aCreate = Auditable({ action: AuditAction.CREATE });
  const aUpdate = Auditable({ action: AuditAction.UPDATE });
  const aDelete = Auditable({ action: AuditAction.DELETE });

  switch (route) {
    case 'getPage':
      return {
        decorators: [
          Get(),
          ...filterDoc,
          okEnvelope({
            type: 'object',
            required: ['data', 'total', 'page', 'limit', 'totalPages'],
            properties: {
              data: { type: 'array', items: ref },
              total: { type: 'integer' },
              page: { type: 'integer' },
              limit: { type: 'integer' },
              totalPages: { type: 'integer' },
            },
          }),
        ],
      };
    case 'getMany':
      return {
        decorators: [
          Get('many'),
          ...filterDoc,
          okEnvelope({ type: 'array', items: ref }),
        ],
      };
    case 'getOne':
      return { decorators: [Get('one'), ...filterDoc, okEntity, notFound] };
    case 'getById':
      return { decorators: [Get(':id'), okEntity, notFound] };
    case 'create':
      return {
        paramTypes: [Object, ctx.CreateDto],
        decorators: [
          Post(),
          aCreate,
          ApiBody({ type: ctx.CreateDto }),
          okEnvelope(ref, HttpStatus.CREATED),
        ],
      };
    case 'updateOne':
      return {
        paramTypes: [Object, Object, ctx.UpdateDto],
        decorators: [
          Put('one'),
          aUpdate,
          ...filterDoc,
          ApiBody({ type: ctx.UpdateDto }),
          okEntity,
        ],
      };
    case 'updateMany':
      return {
        paramTypes: [Object, ctx.BulkUpdateDto],
        decorators: [
          Put('bulk'),
          aUpdate,
          ApiBody({ type: ctx.BulkUpdateDto }),
          okCount,
        ],
      };
    case 'deleteOne':
      return {
        decorators: [Delete('one'), aDelete, ...filterDoc, ...noContent],
      };
    case 'deleteMany':
      return {
        decorators: [
          Delete('bulk'),
          aDelete,
          ApiBody({ type: DeleteManyDto }),
          okCount,
        ],
      };
    case 'restore':
      return {
        decorators: [
          Post(':id/restore'),
          HttpCode(HttpStatus.OK),
          aUpdate,
          okEntity,
        ],
      };
    case 'updateById':
      return {
        paramTypes: [Object, String, ctx.UpdateDto],
        decorators: [
          Put(':id'),
          aUpdate,
          ApiBody({ type: ctx.UpdateDto }),
          okEntity,
          notFound,
        ],
      };
    case 'deleteById':
      return {
        decorators: [Delete(':id'), aDelete, ...noContent, notFound],
      };
  }
}

function BaseRoute<
  E extends BaseRecord,
  C extends object,
  U extends object,
  CD extends object,
  I extends object,
>(
  route: RouteName,
  config: BaseControllerConfig<E, C, U, CD, I>,
  ctx: RouteWireContext<E>,
): MethodDecorator {
  if (route === 'restore' && !config.softDelete) return applyDecorators();
  if (config.routes?.only) {
    if (!config.routes.only.includes(route)) return applyDecorators();
  } else if (
    config.routes?.except?.includes(route) ||
    (OPT_IN_ONE.has(route) &&
      !config.routes?.include?.includes(route as OptInOneRoute))
  ) {
    return applyDecorators();
  }

  let policy: 'public' | Role[];
  if (route === 'restore') {
    policy = config.access?.restore?.length
      ? [...config.access.restore]
      : [Role.ADMIN];
  } else if (READ_SET.has(route)) {
    policy =
      config.access?.read === 'public'
        ? 'public'
        : config.access?.read?.length
          ? [...config.access.read]
          : [Role.ADMIN];
  } else {
    policy = config.access?.write?.length
      ? [...config.access.write]
      : [Role.ADMIN];
  }

  const meta = routeMeta(route, ctx);
  const authDec = policy === 'public' ? Public() : Authorize(...policy);
  const paramDec: MethodDecorator = (target, key) => {
    if (meta.paramTypes) {
      Reflect.defineMetadata('design:paramtypes', meta.paramTypes, target, key);
    }
  };

  return applyDecorators(paramDec, authDec, ...meta.decorators);
}

class EmptyDto {}

export class DeleteManyDto {
  @ApiProperty({ type: [String] })
  @IsArray()
  @IsString({ each: true })
  @ArrayMinSize(1)
  ids!: string[];
}

function bulkUpdateDto<U extends object>(
  UpdateDto: Type<U>,
  entityName: string,
): Type<{ ids: string[]; data: U }> {
  class BulkUpdateDto {
    @ApiProperty({ type: [String] })
    @IsArray()
    @IsString({ each: true })
    @ArrayMinSize(1)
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

function scopedAction<
  E extends BaseRecord,
  C extends object,
  U extends object,
  CD extends object,
  I extends object,
>(
  config: BaseControllerConfig<E, C, U, CD, I>,
  user: AuthUser,
): ActionContext<E> {
  const scope = resolveScopeClause(config.scope, user);
  return { user, ...(scope && { scope: scope as WhereFilter<E> }) };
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
