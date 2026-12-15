import { IsString, MaxLength, MinLength } from 'class-validator';
import { PickDto } from '@/infra/dto/dto-mapper';
import { User } from '../entities/user.entity';

export class CreateUserDto extends PickDto(User, [
  'email',
  'firstName',
  'lastName',
  'avatar',
] as const) {
  @IsString()
  @MinLength(8)
  @MaxLength(100)
  password!: string;
}
