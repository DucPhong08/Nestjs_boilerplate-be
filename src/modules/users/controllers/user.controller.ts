import { Body, Controller, Get, Patch } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Role } from '@/common/constants';
import { Authorize, ReqUser } from '@/common/decorators';
import { BaseController } from '@/infra/controllers/base.controller';
import {
  CreateUserDto,
  ImportUserDto,
  UpdateProfileDto,
  UpdateUserDto,
  UserConditionDto,
} from '../dto/user.dto';
import { User } from '../entities/user.entity';
import { UserService } from '../services/user.service';

@Controller('users')
@ApiTags('users')
export class UserController extends BaseController({
  entity: User,
  softDelete: true,
  query: {
    searchable: ['firstName', 'lastName', 'email'],
    searchWords: true,
    maxFilterValues: 500,
  },
  dto: {
    create: CreateUserDto,
    update: UpdateUserDto,
    condition: UserConditionDto,
    import: ImportUserDto,
  },
  import: {
    beforeSave: (rows) => UserService.hashImportRows(rows),
  },
  export: {
    fileName: 'danh-sach-nguoi-dung.xlsx',
  },
}) {
  constructor(private readonly userService: UserService) {
    super(userService);
  }

  @Get('summary')
  @Authorize(Role.ADMIN)
  summary() {
    return this.userService.summary();
  }

  @Patch('profile')
  @Authorize(Role.USER, Role.ADMIN)
  updateProfile(
    @ReqUser('id') userId: string,
    @Body() dto: UpdateProfileDto,
  ): Promise<User> {
    return this.userService.updateProfile(userId, dto);
  }
}
