import type { Type } from '@nestjs/common';
import type { FilterQuery } from '@mikro-orm/core';
import type { BaseEntity } from '@/common/entity/base.entity';
import type { IAuthUser } from '@/common/interfaces/auth-user.interface';
import type { ColumnDef } from '@/infra/excel/workbook';
import type {
  ExportOption,
  ImportOption,
} from '@/infra/exchange/exchange.types';
import type { AccessPolicy, QueryPolicy } from '@/infra/query/query-parser';

export type RouteName =
  | 'getPage'
  | 'getMany'
  | 'getOne'
  | 'getById'
  | 'create'
  | 'updateById'
  | 'updateOne'
  | 'updateMany'
  | 'deleteById'
  | 'deleteOne'
  | 'deleteMany'
  | 'restore';

export interface BaseControllerConfig<
  E extends BaseEntity,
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
    include?: readonly ('getOne' | 'updateOne' | 'deleteOne')[];
  };
  access?: AccessPolicy;
  query?: QueryPolicy<E>;
  scope?: (user?: IAuthUser) => FilterQuery<E>;
  columns?: Partial<Record<keyof E & string, ColumnDef>> &
    Record<string, ColumnDef>;
  import?: ImportOption<E, I>;
  export?: ExportOption;
}
