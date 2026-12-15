import { randomUUID } from 'node:crypto';
import {
  Entity,
  Filter,
  Index,
  type Opt,
  PrimaryKey,
  Property,
} from '@mikro-orm/core';

export const SOFT_DELETE_FILTER = 'softDelete';

@Entity({ abstract: true })
@Index({ properties: ['deletedAt', 'createdAt'] })
@Filter({
  name: SOFT_DELETE_FILTER,
  cond: { deletedAt: null },
  default: true,
})
export abstract class BaseEntity {
  @PrimaryKey({ type: 'string' })
  id: Opt<string> = randomUUID();

  @Index()
  @Property({ type: 'timestamptz' })
  createdAt: Opt<Date> = new Date();

  @Property({ type: 'timestamptz', onUpdate: () => new Date() })
  updatedAt: Opt<Date> = new Date();

  @Property({ type: 'timestamptz', nullable: true, default: null })
  deletedAt: Opt<Date> | null = null;
}
