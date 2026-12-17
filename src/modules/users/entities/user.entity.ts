import { BaseEntity } from '@/common/entity/base.entity';
import { Role } from '@/common/constants';
import { EntityMeta, Field } from '@/infra/dto/field.decorator';
import { AuthProvider } from '@/modules/auth/auth.types';

@EntityMeta({ table: 'users', softDelete: true })
export class User extends BaseEntity {
  @Field({ type: 'email', length: 150, unique: true })
  email!: string;

  @Field({ length: 150 })
  firstName!: string;

  @Field({ length: 150 })
  lastName!: string;

  @Field({ nullable: true, hidden: true })
  password?: string;

  @Field({ nullable: true, length: 500 })
  avatar?: string | null;

  @Field({ type: 'enum', items: () => Role, default: Role.USER })
  role: Role = Role.USER;

  @Field({
    type: 'enum',
    items: () => AuthProvider,
    default: AuthProvider.LOCAL,
  })
  provider: AuthProvider = AuthProvider.LOCAL;

  @Field({ type: 'boolean', default: true })
  isActive = true;

  @Field({ type: 'integer', default: 0 })
  failedLoginAttempts = 0;

  @Field({ type: 'timestamptz', nullable: true, default: null })
  lockedUntil?: Date | null = null;
}
