import { Module } from '@nestjs/common';
import { RepositoryProvider } from '@/infra/repositories/common/repository';
import { UserController } from './controllers/user.controller';
import { User } from './entities/user.entity';
import { UserMikroRepository } from './repositories/user-mikro.repository';
import { UserService } from './services/user.service';

const userRepo = RepositoryProvider(User, UserMikroRepository);

@Module({
  controllers: [UserController],
  providers: [userRepo, UserService],
  exports: [userRepo, UserService],
})
export class UsersModule {}
