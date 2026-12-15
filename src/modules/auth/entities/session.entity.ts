import { Entity, Index, ManyToOne, Property, type Opt } from '@mikro-orm/core';
import { Exclude } from 'class-transformer';
import { BaseEntity } from '@/common/entity/base.entity';
import { User } from '@/modules/users/entities/user.entity';

@Entity({ tableName: 'sessions' })
@Index({ properties: ['user', 'isRevoked'] })
@Index({ properties: ['refreshTokenHash'] })
export class SessionEntity extends BaseEntity {
  @ManyToOne(() => User, { deleteRule: 'cascade' })
  user!: User;

  @Exclude()
  @Property({ length: 128, hidden: true })
  refreshTokenHash!: string;

  @Property({ default: false })
  isRevoked: Opt<boolean> = false;

  @Property({ nullable: true })
  revokedAt?: Date;

  @Property()
  expiresAt!: Date;

  @Property({ nullable: true })
  ipAddress?: string;

  @Property({ nullable: true })
  userAgent?: string;
}
