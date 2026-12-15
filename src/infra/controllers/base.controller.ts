import { Body, Param, Query, type Type } from '@nestjs/common';
import { ApiExtraModels, ApiTags } from '@nestjs/swagger';
import type { FilterQuery } from '@mikro-orm/core';
import { Type as TransformType } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsObject,
  IsString,
  ValidateNested,
} from 'class-validator';
import { ReqUser } from '@/common/decorators/request-user.decorator';
import { DeleteManyByIdsDto } from '@/common/dto/delete-many-by-ids.dto';
import type { BaseEntity } from '@/common/entity/base.entity';
import type { IAuthUser } from '@/common/interfaces/auth-user.interface';
import {
  resolveExportConfig,
  resolveImportConfig,
} from '@/infra/exchange/exchange.types';
import { parseQuery } from '@/infra/query/query-parser';
import type {
  BulkResult,
  PageResult,
} from '@/infra/repositories/common/repository.types';
import type { BaseService } from '@/infra/services/base.service';
import type { BaseControllerConfig } from './base-controller.types';
import { BaseRoute, type RouteWireContext } from './helpers/crud-routes';
import { mountExchangeRoutes } from './helpers/exchange-routes';

type RawQuery = Record<string, unknown>;

class EmptyDto {}

function createBulkUpdateDto<U extends object>(
  UpdateDto: Type<U>,
  entityName: string,
): Type<{ ids: string[]; data: U }> {
  class BulkUpdateDto {
    @IsArray()
    @IsString({ each: true })
    @ArrayMinSize(1)
    ids!: string[];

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

function resolveScope<
  E extends BaseEntity,
  C extends object,
  U extends object,
  CD extends object,
  I extends object,
>(
  config: BaseControllerConfig<E, C, U, CD, I>,
  user?: IAuthUser,
): RawQuery | null {
  if (!config.scope) return null;
  const clause = config.scope(user) as RawQuery;
  return Object.keys(clause).length > 0 ? clause : null;
}

function scopedId<
  E extends BaseEntity,
  C extends object,
  U extends object,
  CD extends object,
  I extends object,
>(
  svc: BaseService<E, C, U>,
  config: BaseControllerConfig<E, C, U, CD, I>,
  id: string,
  user?: IAuthUser,
): FilterQuery<E> | null {
  const scope = resolveScope(config, user);
  return scope ? svc.repo.where({ $and: [{ id }, scope] }) : null;
}

function scopedIds<
  E extends BaseEntity,
  C extends object,
  U extends object,
  CD extends object,
  I extends object,
>(
  svc: BaseService<E, C, U>,
  config: BaseControllerConfig<E, C, U, CD, I>,
  ids: string[],
  user?: IAuthUser,
): FilterQuery<E> {
  const scope = resolveScope(config, user);
  return scope
    ? svc.repo.where({ $and: [{ id: { $in: ids } }, scope] })
    : svc.repo.byIds(ids);
}

function createReadHost<
  E extends BaseEntity,
  C extends object,
  U extends object,
  CD extends object,
  I extends object,
>(config: BaseControllerConfig<E, C, U, CD, I>, ctx: RouteWireContext) {
  class ReadControllerHost {
    constructor(public readonly service: BaseService<E, C, U>) {
      if (config.softDelete) service?.repo?.enableSoftDelete();
    }

    @BaseRoute('getPage', config, ctx)
    getPage(
      @ReqUser() user?: IAuthUser,
      @Query() raw: RawQuery = {},
    ): Promise<PageResult<E>> {
      const q = parseQuery(raw, config, user);
      return this.service.getPage(q.where, q);
    }

    @BaseRoute('getMany', config, ctx)
    getMany(
      @ReqUser() user?: IAuthUser,
      @Query() raw: RawQuery = {},
    ): Promise<E[]> {
      const q = parseQuery(raw, config, user);
      return this.service.getMany(q.where, q);
    }

    @BaseRoute('getOne', config, ctx)
    getOne(
      @ReqUser() user?: IAuthUser,
      @Query() raw: RawQuery = {},
    ): Promise<E> {
      const q = parseQuery(raw, config, user);
      return this.service.getOne(q.where, { withDeleted: q.withDeleted });
    }

    @BaseRoute('getById', config, ctx)
    getById(
      @ReqUser() user: IAuthUser | undefined,
      @Param('id') id: string,
      @Query() raw: RawQuery = {},
    ): Promise<E> {
      const opts = { withDeleted: parseQuery(raw, config, user).withDeleted };
      const where = scopedId(this.service, config, id, user);
      return where
        ? this.service.getOne(where, opts)
        : this.service.getById(id, opts);
    }

    @BaseRoute('restore', config, ctx)
    restore(@ReqUser() user: IAuthUser, @Param('id') id: string): Promise<E> {
      const scope = resolveScope(config, user);
      return this.service.restore(id, { user, ...(scope && { scope }) });
    }
  }

  return ReadControllerHost;
}

function createCrudHost<
  E extends BaseEntity,
  C extends object,
  U extends object,
  CD extends object,
  I extends object,
>(
  config: BaseControllerConfig<E, C, U, CD, I>,
  ctx: RouteWireContext,
  extraModels: Type<unknown>[],
): Type<{ readonly service: BaseService<E, C, U> }> {
  const ReadBase = createReadHost(config, ctx);

  @ApiTags(config.tag ?? config.entity.name)
  @ApiExtraModels(...extraModels)
  class CrudControllerHost extends ReadBase {
    @BaseRoute('create', config, ctx)
    create(@ReqUser() user: IAuthUser, @Body() body: C): Promise<E> {
      return this.service.create(body, { user });
    }

    @BaseRoute('updateOne', config, ctx)
    updateOne(
      @ReqUser() user: IAuthUser,
      @Query() raw: RawQuery,
      @Body() body: U,
    ): Promise<E> {
      const q = parseQuery(raw, config, user);
      return this.service.updateOne(q.where, body, { user });
    }

    @BaseRoute('updateMany', config, ctx)
    updateMany(
      @ReqUser() u: IAuthUser,
      @Body() b: { ids: string[]; data: U },
    ): Promise<BulkResult> {
      const w = scopedIds(this.service, config, b.ids, u);
      return this.service.updateMany(w, b.data, { user: u });
    }

    @BaseRoute('deleteOne', config, ctx)
    deleteOne(@ReqUser() u: IAuthUser, @Query() raw: RawQuery): Promise<void> {
      return this.service.deleteOne(parseQuery(raw, config, u).where, {
        user: u,
      });
    }

    @BaseRoute('deleteMany', config, ctx)
    deleteMany(
      @ReqUser() u: IAuthUser,
      @Body() b: DeleteManyByIdsDto,
    ): Promise<BulkResult> {
      const w = scopedIds(this.service, config, b.ids, u);
      return this.service.deleteMany(w, { user: u });
    }

    @BaseRoute('updateById', config, ctx)
    updateById(
      @ReqUser() u: IAuthUser,
      @Param('id') id: string,
      @Body() b: U,
    ): Promise<E> {
      const w = scopedId(this.service, config, id, u);
      return w
        ? this.service.updateOne(w, b, { user: u })
        : this.service.updateById(id, b, { user: u });
    }

    @BaseRoute('deleteById', config, ctx)
    deleteById(
      @ReqUser() u: IAuthUser,
      @Param('id') id: string,
    ): Promise<void> {
      const w = scopedId(this.service, config, id, u);
      return w
        ? this.service.deleteOne(w, { user: u })
        : this.service.deleteById(id, { user: u });
    }
  }

  Object.defineProperty(CrudControllerHost, 'name', {
    value: `${config.entity.name}BaseController`,
  });
  return CrudControllerHost;
}

export function BaseController<
  E extends BaseEntity,
  C extends object = Partial<E>,
  U extends object = Partial<E>,
  CD extends object = Partial<E>,
  I extends object = C,
>(
  rawConfig: BaseControllerConfig<E, C, U, CD, I>,
): Type<{ readonly service: BaseService<E, C, U> }> {
  const importEnabled = Boolean(resolveImportConfig(rawConfig.import));
  const exportEnabled = Boolean(resolveExportConfig(rawConfig.export));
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
  const BulkUpdateDto = createBulkUpdateDto(UpdateDto, config.entity.name);
  const extraModels: Type<unknown>[] = [
    config.entity,
    ...(ConditionDto ? [ConditionDto] : []),
    ...(config.dto?.import ? [config.dto.import] : []),
  ];

  const CrudHost = createCrudHost(
    config,
    {
      entity: config.entity,
      CreateDto,
      UpdateDto,
      BulkUpdateDto,
      ConditionDto,
    },
    extraModels,
  );

  return importEnabled || exportEnabled
    ? mountExchangeRoutes(CrudHost, config)
    : CrudHost;
}
