import type { BaseRepository } from '@/infra/repositories/common/base-repository.interface';
import type { User } from '../entities/user.entity';

export interface UserRepository extends BaseRepository<User> {
  recordFailedLogin(
    userId: string,
    maxAttempts: number,
    lockUntil: Date,
  ): Promise<void>;
  resetLoginAttempts(userId: string): Promise<User>;
}
