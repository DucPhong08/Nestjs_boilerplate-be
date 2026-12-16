import { BaseEntity } from '@/common/entity/base.entity';
import { EntityMeta, Field } from '@/infra/dto/field.decorator';
import { User } from '@/modules/users/entities/user.entity';

@EntityMeta({ table: 'sessions', softDelete: true })
export class SessionEntity extends BaseEntity {
  @Field({
    type: 'fk',
    target: () => User,
    onDelete: 'cascade',
    onUpdate: 'cascade',
  })
  userId!: string;

  @Field({ length: 128, hidden: true, index: true })
  refreshTokenHash!: string;

  @Field({ type: 'boolean', default: false })
  isRevoked = false;

  @Field({ type: 'timestamptz', nullable: true })
  revokedAt?: Date;

  @Field({ type: 'timestamptz' })
  expiresAt!: Date;

  @Field({ nullable: true })
  ipAddress?: string;

  @Field({ nullable: true })
  userAgent?: string;
}
