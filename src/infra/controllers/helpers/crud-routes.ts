import {
  applyDecorators,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Put,
  type Type,
} from '@nestjs/common';
import { ApiBody, ApiQuery, ApiResponse, getSchemaPath } from '@nestjs/swagger';
import { AuditAction } from '@/common/constants/audit.constant';
import { Role } from '@/common/constants/role.constant';
import { Auditable } from '@/common/decorators/auditable.decorator';
import { Authorize } from '@/common/decorators/authorize.decorator';
import { Public } from '@/common/decorators/public.decorator';
import { DeleteManyByIdsDto } from '@/common/dto/delete-many-by-ids.dto';
import type { BaseEntity } from '@/common/entity/base.entity';
import type { BaseControllerConfig, RouteName } from '../base-controller.types';

const READ_SET = new Set<RouteName>([
  'getPage',
  'getMany',
  'getOne',
  'getById',
]);
const OPT_IN_ONE = new Set<RouteName>(['getOne', 'updateOne', 'deleteOne']);
const COUNT_SCHEMA = {
  type: 'object',
  required: ['count'],
  properties: { count: { type: 'integer' } },
};

export interface RouteWireContext {
  entity: Type<unknown>;
  CreateDto: Type<unknown>;
  UpdateDto: Type<unknown>;
  BulkUpdateDto: Type<unknown>;
  ConditionDto?: Type<unknown>;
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

function isRouteEnabled<
  E extends BaseEntity,
  C extends object,
  U extends object,
  CD extends object,
  I extends object,
>(route: RouteName, config: BaseControllerConfig<E, C, U, CD, I>): boolean {
  if (route === 'restore' && !config.softDelete) return false;
  if (config.routes?.only) return config.routes.only.includes(route);
  if (config.routes?.except?.includes(route)) return false;
  if (OPT_IN_ONE.has(route)) {
    return Boolean(
      config.routes?.include?.includes(
        route as 'getOne' | 'updateOne' | 'deleteOne',
      ),
    );
  }
  return true;
}

function resolveRoutePolicy<
  E extends BaseEntity,
  C extends object,
  U extends object,
  CD extends object,
  I extends object,
>(
  route: RouteName,
  config: BaseControllerConfig<E, C, U, CD, I>,
): 'public' | Role[] {
  if (route === 'restore') {
    return config.access?.restore?.length
      ? [...config.access.restore]
      : [Role.ADMIN];
  }
  if (READ_SET.has(route)) {
    if (config.access?.read === 'public') return 'public';
    return config.access?.read?.length ? [...config.access.read] : [Role.ADMIN];
  }
  return config.access?.write?.length ? [...config.access.write] : [Role.ADMIN];
}

function buildReadRouteMeta(
  route: 'getPage' | 'getMany' | 'getOne' | 'getById',
  ref: Record<string, string>,
  filterDoc: MethodDecorator[],
): RouteMeta {
  const notFound = ApiResponse({ status: HttpStatus.NOT_FOUND });
  switch (route) {
    case 'getPage':
      return {
        decorators: [
          Get(),
          ...filterDoc,
          okEnvelope({
            type: 'object',
            required: [
              'data',
              'total',
              'page',
              'limit',
              'totalPages',
              'hasNext',
            ],
            properties: {
              data: { type: 'array', items: ref },
              total: { type: 'integer' },
              page: { type: 'integer' },
              limit: { type: 'integer' },
              totalPages: { type: 'integer' },
              hasNext: { type: 'boolean' },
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
      return {
        decorators: [Get('one'), ...filterDoc, okEnvelope(ref), notFound],
      };
    case 'getById':
      return { decorators: [Get(':id'), okEnvelope(ref), notFound] };
  }
}

function buildWriteRouteMeta(
  route: Exclude<RouteName, 'getPage' | 'getMany' | 'getOne' | 'getById'>,
  ctx: RouteWireContext,
  ref: Record<string, string>,
  filterDoc: MethodDecorator[],
): RouteMeta {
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

  const specs: Record<typeof route, RouteMeta> = {
    create: {
      paramTypes: [Object, ctx.CreateDto],
      decorators: [
        Post(),
        aCreate,
        ApiBody({ type: ctx.CreateDto }),
        okEnvelope(ref, HttpStatus.CREATED),
      ],
    },
    updateOne: {
      paramTypes: [Object, Object, ctx.UpdateDto],
      decorators: [
        Put('one'),
        aUpdate,
        ...filterDoc,
        ApiBody({ type: ctx.UpdateDto }),
        okEntity,
      ],
    },
    updateMany: {
      paramTypes: [Object, ctx.BulkUpdateDto],
      decorators: [
        Put('bulk'),
        aUpdate,
        ApiBody({ type: ctx.BulkUpdateDto }),
        okCount,
      ],
    },
    deleteOne: {
      decorators: [Delete('one'), aDelete, ...filterDoc, ...noContent],
    },
    deleteMany: {
      decorators: [
        Delete('bulk'),
        aDelete,
        ApiBody({ type: DeleteManyByIdsDto }),
        okCount,
      ],
    },
    restore: {
      decorators: [
        Post(':id/restore'),
        HttpCode(HttpStatus.OK),
        aUpdate,
        okEntity,
      ],
    },
    updateById: {
      paramTypes: [Object, String, ctx.UpdateDto],
      decorators: [
        Put(':id'),
        aUpdate,
        ApiBody({ type: ctx.UpdateDto }),
        okEntity,
        notFound,
      ],
    },
    deleteById: {
      decorators: [Delete(':id'), aDelete, ...noContent, notFound],
    },
  };
  return specs[route];
}

function buildRouteMeta(route: RouteName, ctx: RouteWireContext): RouteMeta {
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
  if (
    route === 'getPage' ||
    route === 'getMany' ||
    route === 'getOne' ||
    route === 'getById'
  ) {
    return buildReadRouteMeta(route, ref, filterDoc);
  }
  return buildWriteRouteMeta(route, ctx, ref, filterDoc);
}

export function BaseRoute<
  E extends BaseEntity,
  C extends object,
  U extends object,
  CD extends object,
  I extends object,
>(
  route: RouteName,
  config: BaseControllerConfig<E, C, U, CD, I>,
  ctx: RouteWireContext,
): MethodDecorator {
  if (!isRouteEnabled(route, config)) return applyDecorators();

  const meta = buildRouteMeta(route, ctx);
  const policy = resolveRoutePolicy(route, config);
  const authDec = policy === 'public' ? Public() : Authorize(...policy);
  const paramDec: MethodDecorator = (target, key) => {
    if (meta.paramTypes) {
      Reflect.defineMetadata('design:paramtypes', meta.paramTypes, target, key);
    }
  };

  return applyDecorators(paramDec, authDec, ...meta.decorators);
}
