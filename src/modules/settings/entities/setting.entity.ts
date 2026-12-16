import { BaseEntity } from '@/common/entity/base.entity';
import { EntityMeta, Field } from '@/infra/dto/field.decorator';

@EntityMeta({ table: 'settings', softDelete: true })
export class Setting extends BaseEntity {
  @Field({ unique: true })
  key!: string;

  @Field({ type: 'json' })
  value!: Record<string, unknown>;
}
