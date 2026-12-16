import { Module } from '@nestjs/common';
import {
  RepositoryProvider,
  repoToken,
} from '@/infra/repositories/common/repository';
import { UserController } from './controllers/user.controller';
import { User } from './entities/user.entity';
import { UserRepository } from './repositories/user.repository';
import { UserService } from './services/user.service';

@Module({
  controllers: [UserController],
  providers: [...RepositoryProvider(User, UserRepository), UserService],
  exports: [UserRepository, repoToken(User), UserService],
})
export class UsersModule {}
