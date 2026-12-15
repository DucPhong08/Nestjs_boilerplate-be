import { OmitConditionDto } from '@/infra/dto/dto-mapper';
import { User } from '../entities/user.entity';

export class UserConditionDto extends OmitConditionDto(User, [
  'password',
  'sessions',
  'deletedAt',
  'failedLoginAttempts',
  'lockedUntil',
] as const) {}
