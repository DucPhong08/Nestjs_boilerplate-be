import { PartialDto, PickDto } from '@/infra/dto/dto-mapper';
import { User } from '../entities/user.entity';
import { CreateUserDto } from './create-user.dto';

export class UpdateUserDto extends PartialDto(CreateUserDto) {}

export class UpdateProfileDto extends PartialDto(
  PickDto(User, ['firstName', 'lastName', 'avatar'] as const),
) {}
