import { Body, Controller, Patch } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Role } from '@/common/constants/role.constant';
import { Authorize } from '@/common/decorators/authorize.decorator';
import { ReqUser } from '@/common/decorators/request-user.decorator';
import { BaseController } from '@/infra/controllers/base.controller';
import { CreateUserDto } from '../dto/create-user.dto';
import { ImportUserDto } from '../dto/import-user.dto';
import { UpdateProfileDto, UpdateUserDto } from '../dto/update-user.dto';
import { UserConditionDto } from '../dto/user-condition.dto';
import { User } from '../entities/user.entity';
import { UserService } from '../services/user.service';

@Controller('users')
@ApiTags('users')
export class UserController extends BaseController({
  entity: User,
  softDelete: true,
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

  @Patch('profile')
  @Authorize(Role.USER, Role.ADMIN)
  updateProfile(
    @ReqUser('id') userId: string,
    @Body() dto: UpdateProfileDto,
  ): Promise<User> {
    return this.userService.updateProfile(userId, dto);
  }
}
