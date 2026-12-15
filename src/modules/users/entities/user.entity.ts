import {
  BeforeCreate,
  BeforeUpdate,
  Collection,
  Entity,
  Enum,
  OneToMany,
  Property,
  type Opt,
} from '@mikro-orm/core';
import { Exclude } from 'class-transformer';
import { BaseEntity } from '@/common/entity/base.entity';
import { Role } from '@/common/constants/role.constant';
import { AuthProvider } from '@/modules/auth/auth.types';
import type { SessionEntity } from '@/modules/auth/entities/session.entity';

@Entity({ tableName: 'users' })
export class User extends BaseEntity {
  @Property({ unique: true, length: 150 })
  email!: string;

  @Property({ length: 150 })
  firstName!: string;

  @Property({ length: 150 })
  lastName!: string;

  @Exclude({ toPlainOnly: true })
  @Property({ nullable: true, hidden: true })
  password?: string;

  @Property({ nullable: true, length: 500 })
  avatar?: string;

  @Enum({ items: () => Role, default: Role.USER })
  role: Opt<Role> = Role.USER;

  @Enum({ items: () => AuthProvider, default: AuthProvider.LOCAL })
  provider: Opt<AuthProvider> = AuthProvider.LOCAL;

  @Property({ default: true })
  isActive: Opt<boolean> = true;

  @Property({ default: 0 })
  failedLoginAttempts: Opt<number> = 0;

  @Property({ type: 'timestamptz', nullable: true, default: null })
  lockedUntil?: Opt<Date> | null = null;

  @Exclude()
  @OneToMany('SessionEntity', (session: SessionEntity) => session.user)
  sessions = new Collection<SessionEntity>(this);

  @BeforeCreate()
  @BeforeUpdate()
  normalizeEmail(): void {
    if (this.email) {
      this.email = this.email.trim().toLowerCase();
    }
  }
}
