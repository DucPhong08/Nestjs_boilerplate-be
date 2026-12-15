import { Entity, Property } from '@mikro-orm/core';
import { BaseEntity } from '@/common/entity/base.entity';

@Entity({ tableName: 'settings' })
export class Setting extends BaseEntity {
  @Property({ unique: true })
  key!: string;

  @Property({ type: 'json' })
  value!: Record<string, unknown>;
}
